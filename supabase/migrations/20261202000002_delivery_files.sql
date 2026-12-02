-- 2 Dec (Zafir): carriers send a bulk eSIM line as one file (a PDF, several eSIMs a page:
-- ICCID, number, LPA and QR). The bulk QR tool takes one image per SIM, so the file was cut
-- into page images and each page was saved as one SIM's QR (MS-10051: 5 pages on SIMs 1 to 5,
-- 15 SIMs with nothing). A line can now carry the carrier's file itself, delivered as one
-- download to the dealer or customer. It can be added after delivery, like a late QR code.

create table public.order_delivery_files (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  path text not null unique,
  file_name text not null check (length(file_name) between 1 and 200),
  content_type text not null,
  size_bytes integer not null check (size_bytes > 0),
  uploaded_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index order_delivery_files_order_idx on public.order_delivery_files (order_id, created_at);

alter table public.order_delivery_files enable row level security;

-- Written by the server after it checks the agent's claim; read by staff and the dealer.
create policy "order_delivery_files: staff read" on public.order_delivery_files
  for select to authenticated using (public.is_staff());
create policy "order_delivery_files: dealer read own" on public.order_delivery_files
  for select to authenticated using (
    exists (select 1 from public.orders o where o.id = order_delivery_files.order_id and o.dealer_id = auth.uid())
  );

-- Anyone holding the file can install those eSIMs: private, signed links only.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('delivery-files', 'delivery-files', false, 26214400, array['application/pdf', 'image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;


-- What each SIM's QR image says (its LPA activation code), read in the browser when it is
-- uploaded. The same code twice on one order is refused: one eSIM cannot go to two SIMs.
alter table public.order_items add column if not exists qr_text text check (qr_text is null or length(qr_text) <= 500);
create unique index if not exists order_items_qr_text_once on public.order_items (order_id, qr_text) where qr_text is not null;

-- MS-10052 (20 eSIMs, T-Mobile) was delivered with no QR code, number or file on any SIM.
create or replace function public.complete_order(p_order_id uuid)
returns public.orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_missing integer;
  v_new_item uuid;
  v_due boolean;
  v_today date := public.us_today();
  v_replaced_end date;
  v_item record;
  v_dates record;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if v_order.id is null
     or v_order.status not in ('claimed', 'needs_attention')
     or not public.is_staff()
     or not (v_order.claimed_by = auth.uid() or public.is_admin()) then
    raise exception 'claim the order first' using errcode = 'P0001';
  end if;

  if v_order.replaces_item_id is not null then
    select plan_ends_on into v_replaced_end from public.order_items where id = v_order.replaces_item_id;
  end if;

  if v_order.kind = 'refill' then
    -- Dates the agent did not set: the proposal, as of now.
    for v_item in select id from public.order_items where order_id = p_order_id and status = 'pending' and plan_ends_on is null loop
      select * into v_dates from public.refill_proposed_dates(v_item.id);
      update public.order_items set plan_starts_on = v_dates.starts_on, plan_ends_on = v_dates.ends_on where id = v_item.id;
    end loop;
    update public.order_items
       set status = 'fulfilled', fulfilled_at = now(), fulfilled_by = auth.uid()
     where order_id = p_order_id and status = 'pending';
    update public.orders
       set status = 'fulfilled', fulfilled_at = now(), attention_reason = null
     where id = p_order_id
    returning * into v_order;
    return v_order;
  end if;

  if v_order.kind = 'service' then
    select count(*) into v_missing
      from public.order_items i
     where i.order_id = p_order_id and i.status = 'pending' and not public.service_item_ready(v_order.service_code, i);
    if v_missing > 0 then
      raise exception 'missing details on % item(s)', v_missing using errcode = 'P0001';
    end if;
    for v_item in select id from public.order_items where order_id = p_order_id and status = 'pending' loop
      perform public.service_item_done(v_order.service_code, v_item.id);
    end loop;
    update public.order_items
       set status = 'fulfilled', fulfilled_at = now(), fulfilled_by = auth.uid()
     where order_id = p_order_id and status = 'pending';
    update public.orders
       set status = 'fulfilled', fulfilled_at = now(), attention_reason = null
     where id = p_order_id
    returning * into v_order;
    return v_order;
  end if;

  if v_order.kind = 'activation' then
    select count(*) into v_missing
      from public.order_items
     where order_id = p_order_id and status = 'pending' and (phone_number is null or iccid is null);
    if v_missing > 0 then
      raise exception 'missing details on % item(s)', v_missing using errcode = 'P0001';
    end if;
    update public.order_items
       set status = 'fulfilled', fulfilled_at = now(), fulfilled_by = auth.uid(),
           plan_starts_on = coalesce(plan_starts_on, v_today),
           plan_ends_on = coalesce(plan_ends_on, coalesce(plan_starts_on, v_today) + greatest(v_order.days - 1, 0))
     where order_id = p_order_id and status = 'pending';
    update public.orders
       set status = 'fulfilled', fulfilled_at = now(), attention_reason = null
     where id = p_order_id
    returning * into v_order;
    return v_order;
  end if;

  if v_order.product_type = 'physical' and v_order.phase = 'fulfil' then
    select count(*) into v_missing
      from public.order_items
     where order_id = p_order_id and status = 'pending' and (tracking_number is null or iccid is null);
    if v_missing > 0 then
      raise exception 'missing details on % item(s)', v_missing using errcode = 'P0001';
    end if;

    update public.order_items
       set status = 'fulfilled', fulfilled_at = now(), fulfilled_by = auth.uid()
     where order_id = p_order_id and status = 'pending';

    if v_order.kind = 'card_only' then
      update public.orders
         set status = 'fulfilled', shipped_at = now(), fulfilled_at = now(), attention_reason = null
       where id = p_order_id
      returning * into v_order;
    else
      v_due := v_order.plan_start = 'on_date' and v_order.activate_on <= v_today;
      update public.orders
         set phase = 'activate',
             shipped_at = now(),
             status = case when v_due then 'queued'::public.order_status else 'shipped'::public.order_status end,
             activation_requested_at = case when v_due then now() else null end,
             claimed_by = null, claimed_at = null, attention_reason = null, staff_note = null
       where id = p_order_id
      returning * into v_order;
      return v_order;
    end if;
  else
    -- A SIM card's line needs its number; an eSIM's QR may follow after delivery.
    if v_order.product_type = 'physical' then
      select count(*) into v_missing
        from public.order_items
       where order_id = p_order_id and status = 'fulfilled' and phone_number is null;
    elsif not exists (select 1 from public.order_delivery_files f where f.order_id = p_order_id) then
      -- An eSIM's QR may follow after delivery, but never nothing at all: each one needs its
      -- QR code or its number, unless the carrier's file with every QR code is on the line.
      select count(*) into v_missing
        from public.order_items
       where order_id = p_order_id and status = 'pending' and qr_path is null and phone_number is null;
    else
      v_missing := 0;
    end if;
    if v_missing > 0 then
      raise exception 'missing details on % item(s)', v_missing using errcode = 'P0001';
    end if;

    -- The plan starts now: eSIMs delivered today, SIM cards whose line starts today.
    update public.order_items
       set plan_starts_on = coalesce(plan_starts_on, v_today),
           plan_ends_on = coalesce(plan_ends_on, v_replaced_end, v_today + greatest(coalesce(v_order.days, 1) - 1, 0))
     where order_id = p_order_id
       and v_order.days is not null
       and (status = 'pending' or (v_order.phase = 'activate' and status = 'fulfilled'));

    update public.order_items
       set status = 'fulfilled', fulfilled_at = now(), fulfilled_by = auth.uid()
     where order_id = p_order_id and status = 'pending';

    if v_order.product_type = 'physical' and v_order.phase = 'activate' then
      update public.order_items
         set activated_at = coalesce(activated_at, now())
       where order_id = p_order_id and status = 'fulfilled';
    end if;

    update public.orders
       set status = 'fulfilled', fulfilled_at = now(), attention_reason = null
     where id = p_order_id
    returning * into v_order;
  end if;

  if v_order.replaces_item_id is not null then
    select id into v_new_item from public.order_items where order_id = p_order_id order by seq limit 1;
    update public.order_items
       set status = 'replaced', replaced_at = now(), replaced_by_item = v_new_item
     where id = v_order.replaces_item_id and status = 'fulfilled';
  end if;

  return v_order;
end;
$$;
