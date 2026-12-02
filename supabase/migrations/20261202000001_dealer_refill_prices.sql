-- 2 Dec (Zafir): a dealer's refill can cost something other than a new line. Until now one
-- price per dealer and day package (dealer_prices, else the package's wholesale) paid for
-- both, so a dealer's refill cost could not be set on its own. dealer_refill_prices holds a
-- dealer's refill price per day package; with none, a refill costs what it did before.

create table public.dealer_refill_prices (
  dealer_id uuid not null references public.dealers (profile_id) on delete cascade,
  day_package_id uuid not null references public.day_packages (id) on delete cascade,
  price_cents integer not null check (price_cents >= 0),
  primary key (dealer_id, day_package_id)
);

alter table public.dealer_refill_prices enable row level security;
create policy "dealer_refill_prices: admin all" on public.dealer_refill_prices
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "dealer_refill_prices: read own" on public.dealer_refill_prices
  for select to authenticated using (dealer_id = auth.uid());

-- What a dealer pays to refill one number on a day package, or null when not offered to them:
-- their refill price, else what they pay for a new line on it.
create or replace function public.dealer_refill_price(p_dealer_id uuid, p_day_package_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select price_cents from public.dealer_refill_prices where dealer_id = p_dealer_id and day_package_id = p_day_package_id),
    public.dealer_package_price(p_dealer_id, p_day_package_id)
  );
$$;

revoke all on function public.dealer_refill_price(uuid, uuid) from public, anon, authenticated;

-- The plans a dealer can refill, at their refill prices. Their own, or any dealer's for the owner.
create or replace function public.dealer_refill_catalog(p_dealer_id uuid default null)
returns table (
  day_package_id uuid,
  plan_id uuid,
  carrier_name text,
  plan_name text,
  days integer,
  price_cents integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_dealer uuid := coalesce(p_dealer_id, auth.uid());
begin
  if not ((v_dealer = auth.uid() and public.is_dealer()) or public.is_admin() or auth.role() = 'service_role') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
  select dp.id, p.id, c.name, p.name, dp.days, public.dealer_refill_price(v_dealer, dp.id)
    from public.day_packages dp
    join public.plans p on p.id = dp.plan_id
    join public.carriers c on c.id = p.carrier_id
   where dp.active and p.published and p.refillable and c.active
     and public.dealer_refill_price(v_dealer, dp.id) is not null
   order by c.display_order, c.name, p.display_order, p.name, dp.days;
end;
$$;

revoke all on function public.dealer_refill_catalog(uuid) from public, anon;
grant execute on function public.dealer_refill_catalog(uuid) to authenticated;

-- A dealer refill charges the dealer's refill price (checked and held here, as before).
create or replace function public.place_dealer_refill(p_lines jsonb, p_reference text default null)
returns public.order_batches
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dealer public.dealers;
  v_profile public.profiles;
  v_addon public.addons;
  v_batch public.order_batches;
  v_order public.orders;
  v_line jsonb;
  v_number jsonb;
  v_pkg record;
  v_qty integer;
  v_unit integer;
  v_addon_price integer;
  v_line_total integer;
  v_total bigint := 0;
  v_count integer := 0;
  v_sims integer := 0;
  v_seq integer;
  v_available bigint;
begin
  if not public.is_dealer() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_dealer from public.dealers where profile_id = auth.uid() for update;
  select * into v_profile from public.profiles where id = auth.uid();
  if v_dealer.profile_id is null then
    raise exception 'dealer account not set up' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'add at least one line' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_lines) > 30 then
    raise exception 'at most 30 lines per refill' using errcode = 'P0001';
  end if;
  select * into v_addon from public.addons where code = 'intl_calling' and active;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_qty := coalesce(jsonb_array_length(v_line -> 'numbers'), 0);
    if v_qty < 1 or v_qty > 500 then
      raise exception 'each line takes 1 to 500 numbers' using errcode = 'P0001';
    end if;
    for v_number in select * from jsonb_array_elements(v_line -> 'numbers') loop
      if public.phone_key(v_number ->> 'phone') is null or length(public.phone_key(v_number ->> 'phone')) not between 10 and 15 then
        raise exception 'a phone number in this refill is not valid' using errcode = 'P0001';
      end if;
    end loop;
    select dp.id, p.refillable into v_pkg
      from public.day_packages dp
      join public.plans p on p.id = dp.plan_id
      join public.carriers c on c.id = p.carrier_id
     where dp.id = (v_line ->> 'day_package_id')::uuid and dp.active and p.published and c.active;
    if v_pkg.id is null or not v_pkg.refillable then
      raise exception 'a plan in this refill is not offered for refills' using errcode = 'P0001';
    end if;
    v_unit := public.dealer_refill_price(v_dealer.profile_id, v_pkg.id);
    if v_unit is null then
      raise exception 'a plan in this refill has no dealer price' using errcode = 'P0001';
    end if;
    if coalesce((v_line ->> 'intl_calling')::boolean, false) then
      if v_addon.id is null or v_addon.wholesale_price_cents is null then
        raise exception 'international calling is not available to dealers' using errcode = 'P0001';
      end if;
      v_addon_price := v_addon.wholesale_price_cents;
    else
      v_addon_price := 0;
    end if;
    v_total := v_total + (v_unit + v_addon_price)::bigint * v_qty;
    v_sims := v_sims + v_qty;
  end loop;

  if v_sims > 1000 then
    raise exception 'at most 1000 numbers per refill' using errcode = 'P0001';
  end if;
  select available_cents into v_available from public.dealer_wallet(v_dealer.profile_id);
  if v_total > v_available then
    raise exception 'not enough funds: this order is % and % is available', v_total, v_available using errcode = 'P0001';
  end if;

  insert into public.order_batches (dealer_id, reference, shipping_address, total_cents, created_by)
  values (v_dealer.profile_id, nullif(left(trim(coalesce(p_reference, '')), 80), ''), null, v_total, auth.uid())
  returning * into v_batch;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_count := v_count + 1;
    v_qty := jsonb_array_length(v_line -> 'numbers');
    select dp.id, dp.days, p.id as plan_id, p.name as plan_name, p.product_type, c.id as carrier_id, c.name as carrier_name
      into v_pkg
      from public.day_packages dp
      join public.plans p on p.id = dp.plan_id
      join public.carriers c on c.id = p.carrier_id
     where dp.id = (v_line ->> 'day_package_id')::uuid;
    v_unit := public.dealer_refill_price(v_dealer.profile_id, v_pkg.id);
    v_addon_price := case when coalesce((v_line ->> 'intl_calling')::boolean, false) then v_addon.wholesale_price_cents else 0 end;
    v_line_total := (v_unit + v_addon_price) * v_qty;

    insert into public.orders (
      channel, status, payment_status, customer_name, customer_email, customer_phone,
      carrier_id, plan_id, day_package_id, addon_id, carrier_name, plan_name, product_type, days,
      addon_name, quantity, unit_price_cents, addon_price_cents, shipping_cents, sim_card_price_cents,
      network_fee_cents, total_cents, paid_at, batch_id, dealer_id, kind
    ) values (
      'dealer', 'queued', 'paid', v_dealer.company, v_profile.email, coalesce(nullif(v_dealer.phone, ''), '-'),
      v_pkg.carrier_id, v_pkg.plan_id, v_pkg.id,
      case when v_addon_price > 0 then v_addon.id else null end,
      v_pkg.carrier_name, v_pkg.plan_name, v_pkg.product_type, v_pkg.days,
      case when v_addon_price > 0 then v_addon.name else null end,
      v_qty, v_unit, v_addon_price, 0, 0, 0, v_line_total, now(), v_batch.id, v_dealer.profile_id, 'refill'
    ) returning * into v_order;

    v_seq := 0;
    for v_number in select * from jsonb_array_elements(v_line -> 'numbers') loop
      v_seq := v_seq + 1;
      insert into public.order_items (order_id, seq, phone_number, iccid, refill_of_item)
      values (
        v_order.id, v_seq,
        nullif(left(trim(v_number ->> 'phone'), 30), ''),
        nullif(left(regexp_replace(coalesce(v_number ->> 'iccid', ''), '\s', '', 'g'), 30), ''),
        public.match_line(v_number ->> 'phone', v_number ->> 'iccid', v_pkg.carrier_id)
      );
    end loop;

    if v_line_total > 0 then
      insert into public.wallet_ledger (dealer_id, kind, amount_cents, order_id, batch_id, created_by, note)
      values (v_dealer.profile_id, 'reserve', v_line_total, v_order.id, v_batch.id, auth.uid(),
              'Refill B-' || v_batch.number || ', line ' || v_count);
    end if;
  end loop;

  return v_batch;
end;
$$;
revoke all on function public.place_dealer_refill(jsonb, text) from public, anon;
