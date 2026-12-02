import Link from "next/link"
import { notFound } from "next/navigation"
import {
  ArrowsClockwiseIcon,
  ChatCircleTextIcon,
  EnvelopeSimpleIcon,
  PhoneIcon,
} from "@phosphor-icons/react/ssr"

import { ProductBadge } from "@/components/site/product-mark"
import { Tag } from "@/components/patterns/tag"
import { Stars } from "@/components/patterns/star-rating"
import {
  OrderStatusTag,
  TicketStatusTag,
} from "@/components/patterns/status-tag"
import { KeyValue, Panel } from "@/components/patterns/panel"
import { Notice } from "@/components/patterns/notice"
import { Age } from "@/components/staff/age"
import { BulkTools } from "@/components/staff/bulk-tools"
import { DeliveryFilePanel } from "@/components/staff/delivery-file"
import { listDeliveryFiles } from "@/lib/delivery-files"
import { ItemForm } from "@/components/staff/item-form"
import { itemReady, type ItemNeed } from "@/lib/staff/item-need"
import {
  AdminOrderControls,
  CancelRestButton,
  ReplaceButton,
  TrackingForm,
  WorkControls,
} from "@/components/staff/work-controls"
import type { Profile } from "@/lib/types"
import { coinName, formatDays, formatPrice, productTypeLabel, orderTitle } from "@/lib/format"
import {
  formatDateTime,
  orderLabel,
  paymentStatusLabel,
  paymentStatusTone,
  planStartLabel,
  severityLabel,
} from "@/lib/orders"
import { getBatchContext, getWorkOrder, listStaff } from "@/lib/staff/queries"
import { cn } from "@/lib/utils"
import { createClient } from "@/lib/supabase/server"
import { getLineTimers } from "@/lib/line-timers"
import { PlanTimer } from "@/components/patterns/plan-timer"
import { RefillDates } from "@/components/staff/refill-dates"
import { CopyButton } from "@/components/patterns/copy-button"
import { PhotoUpload } from "@/components/patterns/photo-upload"
import { deviceShortLabel, tidyDevice, type DeviceField } from "@/lib/device"
import { listOrderPhotos, MAX_ORDER_PHOTOS } from "@/lib/order-photos"
import type { OrderItem } from "@/lib/types"

/**
 * The fulfilment screen. Agents fill SIMs here; the owner sees the same screen with
 * reassign, cancel and refund controls. Who may edit is decided again in Postgres.
 */
export async function OrderWorkspace({
  id,
  viewer,
}: {
  id: string
  viewer: Profile
}) {
  const isAdmin = viewer.role === "admin"
  const [data, staff] = await Promise.all([
    getWorkOrder(id),
    isAdmin ? listStaff() : Promise.resolve([]),
  ])
  if (!data) notFound()
  const {
    order,
    items,
    original,
    replacements,
    tickets,
    messages,
    payments,
    allowance,
    reviews,
  } = data
  const batch = order.batch_id
    ? await getBatchContext(order.batch_id, order.id)
    : null

  const refill = order.kind === "refill"
  // A service on a line the customer has: a QR code for it, or a new number.
  const service = order.kind === "service" ? (order.service_code ?? null) : null
  // A refill, a card's activation or a service works on a line: nothing to post.
  const refillLike = refill || order.kind === "activation" || Boolean(service)
  const esim = order.product_type === "esim" && !refillLike
  const holder = order.claimed_by === viewer.id || isAdmin
  const canWork =
    holder && (order.status === "claimed" || order.status === "needs_attention")
  const canClaim = order.status === "queued"
  const activation = order.phase === "activate"
  const need: ItemNeed = service
    ? service === "esim_qr"
      ? "service_qr"
      : "service_number"
    : refill
      ? "refill"
      : order.kind === "activation"
        ? "activate"
        : esim
          ? "qr"
          : activation
            ? "activate"
            : "ship"
  const working = items.filter((i) =>
    activation ? i.status === "fulfilled" && !i.activated_at : i.status === "pending"
  )
  const missing = working.filter((i) => !itemReady(i, need)).length
  // A bulk line can go out in parts: the SIMs with their details now, the rest later. An
  // eSIM counts as ready for that once it has a QR code or a number.
  const partReady = (i: (typeof items)[number]) => (need === "qr" ? Boolean(i.qr_path || i.phone_number) : itemReady(i, need))
  const readyNow = working.filter(partReady).length
  const partial =
    canWork && !refill && !order.replaces_item_id && readyNow > 0 && readyNow < working.length
      ? { ready: readyNow, left: working.length - readyNow }
      : null
  const unit = service ? "Number" : esim ? "eSIM" : "SIM"
  // A line delivered in part: say so at the top, with the SIMs still to do, so nobody reads
  // the disabled main button as "nothing went out". Open lines list the SIMs to do first.
  const open = order.status === "claimed" || order.status === "needs_attention" || order.status === "queued"
  const isDone = (i: (typeof items)[number]) => (activation ? Boolean(i.activated_at) : i.status === "fulfilled")
  const outSoFar = items.filter(isDone)
  const todo = working.filter((i) => !isDone(i))
  const lastOut = outSoFar.map((i) => i.fulfilled_at).filter(Boolean).sort().at(-1) ?? null
  const partNote =
    open && outSoFar.length > 0 && todo.length > 0
      ? {
          title: `${outSoFar.length} of ${outSoFar.length + todo.length} ${unit}s delivered${lastOut ? ` on ${formatDateTime(lastOut)}` : ""}. ${todo.length} still to do.`,
          body: `${todo.length === 1 ? "This one is" : "These are"} still to do: ${todo
            .slice(0, 20)
            .map((i) => `${unit} ${i.seq}`)
            .join(", ")}${todo.length > 20 ? ` and ${todo.length - 20} more` : ""}. ${
            todo.some((i) => !partReady(i))
              ? `Add ${todo.length === 1 ? "its" : "their"} ${need === "ship" ? "ICCID and tracking" : need === "service_qr" ? "QR code" : need === "service_number" ? "new number" : need === "qr" ? "QR code or phone number" : "phone number"} below, then deliver.`
              : "They are ready: deliver them below."
          }${isAdmin ? " If they cannot be done, cancel them: the dealer gets their share back." : " If they cannot be done, use Needs attention so the owner can cancel them."}`,
        }
      : null
  // What is already out on an open order, for the owner's "cancel the rest".
  const doneSoFar = items.filter((i) => i.status === "fulfilled").length
  const notYet = items.filter((i) => i.status === "pending").length
  const delivered =
    !activation && doneSoFar > 0 && notYet > 0 ? { done: doneSoFar, left: notYet, dealer: order.channel === "dealer" } : null
  // eSIMs may go out before their QR code; the agent is told, not stopped.
  const noQr = esim ? working.filter((i) => !i.qr_path).length : 0
  const base = isAdmin ? "/admin" : "/agent"
  const tracking = items.find((i) => i.tracking_number)?.tracking_number ?? null
  const canReplace = allowance.used < allowance.limit
  const supabase = await createClient()
  // A refill's proposed dates, and every delivered line's timer.
  // A bulk eSIM line can carry the carrier's file with every QR code.
  const takesFile = esim && order.kind === "line" && order.status !== "cancelled"
  const [refillDates, timers, photoMap, fileMap] = await Promise.all([
    refill && order.status !== "fulfilled" && order.status !== "cancelled"
      ? supabase.rpc("refill_dates_for_order", { p_order_id: order.id }).then(({ data }) =>
          new Map(((data ?? []) as { item_id: string; current_ends_on: string | null; starts_on: string; ends_on: string }[]).map((r) => [r.item_id, r]))
        )
      : Promise.resolve(new Map<string, { item_id: string; current_ends_on: string | null; starts_on: string; ends_on: string }>()),
    getLineTimers(supabase, items.filter((i) => i.status === "fulfilled")),
    // Photos the buyer added; a replacement shows the original order's.
    listOrderPhotos([order.replacement_of ?? order.id]),
    takesFile ? listDeliveryFiles([order.id]) : Promise.resolve(new Map()),
  ])
  const deliveryFiles = fileMap.get(order.id) ?? []
  // An eSIM's QR may follow after delivery, but an eSIM with neither its QR nor its number is
  // never delivered, unless the carrier's file is on the line (complete_order checks the same).
  const blocking = need === "qr" ? (deliveryFiles.length ? 0 : working.filter((i) => !i.qr_path && !i.phone_number).length) : missing
  const photos = photoMap.get(order.replacement_of ?? order.id) ?? []
  const asksDevice = order.kind === "line" || order.kind === "activation"

  // A short crypto payment: the order waits for the owner, who accepts it or cancels and refunds.
  const shortPayment = isAdmin ? [...payments].reverse().find((p) => p.status === "partially_paid") ?? null : null
  const shortText = shortPayment
    ? `The customer sent ${shortPayment.actually_paid ?? "less"} ${coinName(shortPayment.pay_currency)} of ${shortPayment.pay_amount ?? "the"} asked` +
      (shortPayment.received_cents !== null ? `, and ${formatPrice(shortPayment.received_cents)} reached your wallet after the payment partner's fees.` : ".")
    : ""

  return (
    <div className={cn("flex flex-col gap-6", canWork && "max-sm:pb-28")}>
      <header className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="tabular font-mono text-2xl font-semibold sm:text-3xl">
            {orderLabel(order)}
          </h1>
          <OrderStatusTag status={order.status} />
          {order.replacement_of ? (
            <Tag tone="warning">
              <ArrowsClockwiseIcon className="mr-1 size-3" />
              Replacement
            </Tag>
          ) : null}
          {refill ? <Tag tone="brand">Refill</Tag> : null}
          {order.kind === "activation" ? <Tag tone="brand">Activate SIM</Tag> : null}
          {service ? <Tag tone="brand">{service === "esim_qr" ? "QR code" : "Number change"}</Tag> : null}
          {order.kind === "card_only" ? <Tag tone="neutral">SIM cards only</Tag> : null}
          {order.refunded_at ? <Tag tone="neutral">Refunded</Tag> : null}
          {order.paid_at &&
          order.status !== "fulfilled" &&
          order.status !== "shipped" &&
          order.status !== "cancelled" ? (
            <span className="text-sm">
              {/* As in the queue: from the activation request when the SIM is back for its number. */}
              <Age since={order.activation_requested_at ?? order.paid_at} className="text-sm" />{" "}
              <span className="text-muted-foreground">waiting</span>
            </span>
          ) : null}
        </div>
        <p className="flex flex-wrap items-center gap-2 text-lg font-medium">
          {orderTitle(order)}
          {service ? null : <ProductBadge type={order.product_type} />}
        </p>
        <WorkControls
          orderId={order.id}
          status={order.status}
          need={need}
          canClaim={canClaim}
          canWork={canWork}
          missing={blocking}
          noQr={deliveryFiles.length ? 0 : noQr}
          cardOnly={order.kind === "card_only"}
          partial={partial}
          unit={unit}
        />
        {order.claimed_by && !holder && order.status === "claimed" ? (
          <p className="text-sm text-muted-foreground">
            Claimed by {order.claimer?.full_name || order.claimer?.email}{" "}
            <Age
              since={order.claimed_at ?? order.created_at}
              className="text-sm"
            />{" "}
            ago.
          </p>
        ) : null}
      </header>

      {shortPayment && order.status === "awaiting_payment" ? (
        <Notice tone="warning" title={`Paid short of the ${formatPrice(order.total_cents)} total`}>
          {shortText} The order is not in the queue. Contact the customer, then use Mark as paid if you
          accept it or they send you the rest, or cancel the order and refund what arrived.
        </Notice>
      ) : null}
      {shortPayment && order.status === "cancelled" && !order.refunded_at ? (
        <Notice tone="warning" title="Refund the short payment">
          {shortText} Send it back from your own wallet, then use Record refund.
        </Notice>
      ) : null}
      {order.status === "needs_attention" && order.attention_reason ? (
        <Notice tone="danger" title="Needs attention">
          {order.attention_reason}
        </Notice>
      ) : null}
      {order.staff_note && order.status !== "fulfilled" ? (
        <Notice tone="info" title="From the owner">
          {order.staff_note}
        </Notice>
      ) : null}
      {activation && order.status === "shipped" ? (
        <Notice
          tone="info"
          title={
            order.plan_start === "on_date"
              ? `Activation scheduled: ${planStartLabel(order).replace(/^On /, "")}`
              : "Posted, waiting for the customer"
          }
        >
          {order.plan_start === "on_date"
            ? "It comes into the queue on that date. Start the line then, so the plan days do not run while the card is in the post."
            : "It comes into the queue when the customer says the SIM has arrived. Do not start the line before then."}
        </Notice>
      ) : null}
      {activation &&
      order.status !== "shipped" &&
      order.status !== "fulfilled" &&
      order.status !== "cancelled" ? (
        <Notice tone="warning" title="Activate the line">
          {order.plan_start === "on_date"
            ? "The start date has come. "
            : "The customer has the SIM. "}
          Start each line by its ICCID, add the phone number, then mark it
          active. The customer gets the number by email and on their order page.
        </Notice>
      ) : null}
      {original ? (
        <Notice
          tone="warning"
          title={`Replaces ${unit} ${original.item?.seq ?? ""} of ${orderLabel(original)}`}
        >
          {original.item?.phone_number
            ? `Old number ${original.item.phone_number}. `
            : ""}
          {original.item?.iccid ? `Old ICCID ${original.item.iccid}. ` : ""}
          Same plan and customer; no payment.{" "}
          <Link
            href={`${base}/orders/${original.id}`}
            className="font-medium underline underline-offset-4"
          >
            Open the original
          </Link>
        </Notice>
      ) : null}

      {partNote ? (
        <Notice tone="warning" title={partNote.title}>
          <span className="block">{partNote.body}</span>
          {isAdmin && delivered ? (
            <span className="mt-3 block">
              <CancelRestButton orderId={order.id} delivered={delivered} />
            </span>
          ) : null}
        </Notice>
      ) : null}

      {batch ? (
        <Notice
          tone="info"
          title={`Dealer order, ${batch.label} from ${batch.company}`}
        >
          Line {batch.line} of {batch.lines} in this bulk order.
          {batch.otherOpen
            ? ` ${batch.otherOpen} other ${batch.otherOpen === 1 ? "line is" : "lines are"} still being filled.`
            : ""}
          {!esim && !activation && !refillLike
            ? " All SIM cards in the batch go in one parcel with one tracking number."
            : ""}
        </Notice>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <section
          aria-label={`${unit}s`}
          className="flex min-w-0 flex-col gap-4"
        >
          {!esim && !refillLike ? (
            <TrackingForm
              orderId={order.id}
              current={tracking}
              editable={canWork && !activation}
              suggested={tracking ? null : (batch?.tracking ?? null)}
            />
          ) : null}
          {takesFile && (canWork || order.status === "fulfilled") ? (
            <DeliveryFilePanel
              orderId={order.id}
              files={deliveryFiles.map((f: { id: string; file_name: string; url: string }) => ({ id: f.id, file_name: f.file_name, url: f.url }))}
              delivered={order.status === "fulfilled"}
              quantity={order.quantity}
            />
          ) : null}
          {canWork && working.length >= 2 && !refill ? (
            <BulkTools
              orderId={order.id}
              qr={esim || service === "esim_qr"}
              cardOnly={order.kind === "card_only"}
              items={working.map((i) => ({
                id: i.id,
                seq: i.seq,
                hasQr: Boolean(i.qr_path),
              }))}
            />
          ) : null}
          {(open ? [...items].sort((a, b) => Number(isDone(a)) - Number(isDone(b)) || a.seq - b.seq) : items).map((item) =>
            // A cancelled order's undelivered SIM has nothing to fill in: say so instead of empty boxes.
            (order.status === "cancelled" && item.status === "pending") || item.status === "cancelled" ? (
              <p key={item.id} className="rounded-xl border bg-background px-4 py-3 text-sm text-muted-foreground sm:px-5">
                {items.length > 1 ? `${unit} ${item.seq} of ${items.length}` : unit}: not delivered,{" "}
                {order.status === "cancelled" ? "the order was cancelled." : "cancelled by the owner."}
              </p>
            ) : (
              <div key={item.id}>
                <ItemForm
                  // Remount with fresh defaults after each save.
                  key={`${item.status}-${item.qr_path}-${item.phone_number}-${item.iccid}`}
                  item={item}
                  productType={service === "esim_qr" ? "esim" : refillLike ? "physical" : order.product_type}
                  need={need}
                  service={service}
                  activating={activation}
                  cardOnly={order.kind === "card_only"}
                  done={order.status === "fulfilled" || order.status === "cancelled"}
                  addQr={esim && order.status !== "cancelled" && item.status === "fulfilled" && !item.qr_path}
                  editable={
                    canWork &&
                    (activation
                      ? item.status === "fulfilled" && !item.activated_at
                      : item.status === "pending")
                  }
                  title={
                    items.length > 1
                      ? `${unit} ${item.seq} of ${items.length}`
                      : unit
                  }
                />
                {asksDevice ? <BuyerDevice item={item} open={order.status !== "fulfilled" && order.status !== "cancelled"} /> : null}
                {refill && item.status === "pending" && refillDates.get(item.id) ? (
                  <div className="mt-2">
                    <RefillDates
                      key={`${item.plan_starts_on}-${item.plan_ends_on}`}
                      itemId={item.id}
                      currentEndsOn={refillDates.get(item.id)!.current_ends_on}
                      startsOn={item.plan_starts_on ?? refillDates.get(item.id)!.starts_on}
                      endsOn={item.plan_ends_on ?? refillDates.get(item.id)!.ends_on}
                      saved={Boolean(item.plan_ends_on)}
                      days={order.days ?? 1}
                      editable={canWork}
                    />
                  </div>
                ) : null}
                {item.status !== "pending" && timers.get(item.id) ? (
                  <PlanTimer timer={timers.get(item.id)!} className="mt-2 rounded-xl border bg-background px-4 py-3" />
                ) : null}
                {/* A refill sends no SIM, so there is nothing to replace. */}
                {item.status === "fulfilled" && !refill && !service ? (
                  <div className="mt-2 flex justify-end">
                    {canReplace ? (
                      <ReplaceButton itemId={item.id} />
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        Replacement limit reached ({allowance.used} of{" "}
                        {allowance.limit})
                      </p>
                    )}
                  </div>
                ) : null}
              </div>
            )
          )}
        </section>

        <aside className="flex flex-col gap-4">
          {isAdmin ? (
            <AdminOrderControls
              orderId={order.id}
              status={order.status}
              claimedBy={order.claimed_by}
              meId={viewer.id}
              agents={staff
                .filter((s) => s.active)
                .map((s) => ({ id: s.id, name: s.full_name || s.email }))}
              paid={Boolean(order.paid_at || shortPayment)}
              refunded={Boolean(order.refunded_at)}
              delivered={delivered}
            />
          ) : null}

          <Panel title="Line to get">
            <KeyValue
              label="Carrier and plan"
              value={`${orderTitle(order)}`}
            />
            {service ? (
              <KeyValue
                label="Order"
                value={service === "esim_qr" ? "A QR code for this line, to install it as an eSIM" : "A new phone number on this line"}
                strong
              />
            ) : (
              <>
                <KeyValue
                  label="Product"
                  value={productTypeLabel[order.product_type]}
                />
                <KeyValue
                  label="Days"
                  value={order.days !== null ? formatDays(order.days) : "No plan, SIM card only"}
                />
              </>
            )}
            {refillLike && !service ? (
              <KeyValue label="Order" value={refill ? "Refill: add days to the number" : "Activate this SIM card"} strong />
            ) : null}
            <KeyValue label="Quantity" value={String(order.quantity)} mono />
            {/* A new line needs a ZIP and maybe an area code; cards without a plan and refills do not. */}
            {order.kind !== "card_only" && !refill && service !== "esim_qr" ? (
              <>
                <KeyValue
                  label="ZIP code"
                  value={order.zip_code ?? "Not given"}
                  mono={Boolean(order.zip_code)}
                />
                <KeyValue
                  label="Area code"
                  value={order.area_code ?? "Any"}
                  mono={Boolean(order.area_code)}
                  strong={Boolean(order.area_code)}
                />
              </>
            ) : null}
            {!esim && order.plan_start ? (
              <KeyValue
                label="Plan start"
                value={planStartLabel(order)}
                strong
              />
            ) : null}
            {order.area_code ? (
              <KeyValue
                label="If not available"
                value="Deliver the nearest area code"
              />
            ) : null}
            {order.addon_name ? (
              <KeyValue
                label="Add-on"
                value={`${order.addon_name}: switch it on`}
                strong
              />
            ) : null}
          </Panel>

          <Panel title={order.channel === "dealer" ? "Dealer" : "Customer"}>
            <p className="font-medium">{order.customer_name}</p>
            <a
              href={`mailto:${order.customer_email}`}
              className="flex min-h-9 items-center gap-2 text-sm break-all text-brand hover:underline"
            >
              <EnvelopeSimpleIcon className="size-4 shrink-0" />
              {order.customer_email}
            </a>
            {/\d/.test(order.customer_phone) ? (
              <a
                href={`tel:${order.customer_phone.replace(/[^+\d]/g, "")}`}
                className="flex min-h-9 items-center gap-2 text-sm text-brand hover:underline"
              >
                <PhoneIcon className="size-4 shrink-0" />
                {order.customer_phone}
              </a>
            ) : null}
            {order.shipping_address ? (
              <address className="mt-2 text-sm not-italic select-all">
                {order.customer_name}
                <br />
                {order.shipping_address.line1}
                {order.shipping_address.line2 ? (
                  <>
                    <br />
                    {order.shipping_address.line2}
                  </>
                ) : null}
                <br />
                {order.shipping_address.city}, {order.shipping_address.state}{" "}
                {order.shipping_address.zip}
              </address>
            ) : null}
          </Panel>

          {messages.length ? (
            <Panel title="Messages from the customer">
              <ul className="flex flex-col gap-3">
                {messages.map((m) => (
                  <li key={m.id} className="text-sm">
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <ChatCircleTextIcon className="size-3.5" />{" "}
                      {formatDateTime(m.created_at)}
                    </p>
                    <p className="mt-1 whitespace-pre-line">{m.message}</p>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}

          {tickets.length ? (
            <Panel title="Tickets">
              <ul className="flex flex-col gap-2">
                {tickets.map((t) => (
                  <li key={t.id}>
                    <Link
                      href={`${base}/tickets/${t.id}`}
                      className="flex items-center justify-between gap-2 rounded-md py-1 text-sm hover:underline"
                    >
                      <span>
                        <span className="tabular font-mono text-muted-foreground">
                          #{t.number}
                        </span>{" "}
                        {t.type_name}
                        <span className="text-muted-foreground">
                          , {severityLabel[t.severity].toLowerCase()}
                        </span>
                      </span>
                      <TicketStatusTag status={t.status} />
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}

          {replacements.length ? (
            <Panel
              title={`Replacements (${allowance.used} of ${allowance.limit})`}
            >
              <ul className="flex flex-col gap-2">
                {replacements.map((r) => (
                  <li key={r.id}>
                    <Link
                      href={`${base}/orders/${r.id}`}
                      className="flex items-center justify-between gap-2 py-1 text-sm hover:underline"
                    >
                      <span className="tabular font-mono">{orderLabel(r)}</span>
                      <OrderStatusTag status={r.status} />
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}

          {isAdmin && payments.length ? (
            <Panel title="Payments">
              <ul className="flex flex-col divide-y">
                {payments.map((p) => (
                  <li
                    key={p.id}
                    className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm">
                        {formatDateTime(p.created_at)}
                      </span>
                      <span className="flex gap-1.5">
                        {p.overpaid ? <Tag tone="warning">Overpaid</Tag> : null}
                        <Tag tone={paymentStatusTone[p.status]}>
                          {paymentStatusLabel[p.status]}
                        </Tag>
                      </span>
                    </div>
                    {p.pay_currency ? (
                      <KeyValue
                        label="Coin"
                        value={p.pay_currency.toUpperCase()}
                        mono
                      />
                    ) : null}
                    {p.pay_amount ? (
                      <KeyValue label="Expected" value={p.pay_amount} mono />
                    ) : null}
                    {p.actually_paid ? (
                      <KeyValue
                        label="Received"
                        value={p.actually_paid}
                        mono
                        strong
                      />
                    ) : null}
                    {p.received_cents !== null ? (
                      <KeyValue
                        label="Reached your wallet"
                        value={formatPrice(p.received_cents)}
                        mono
                      />
                    ) : null}
                    {p.provider_payment_id ? (
                      <KeyValue
                        label="Reference"
                        value={p.provider_payment_id}
                        mono
                      />
                    ) : null}
                    {p.status === "awaiting" && p.invoice_url ? (
                      <a
                        href={p.invoice_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-9 items-center text-sm font-medium text-brand hover:underline"
                      >
                        Payment page
                      </a>
                    ) : null}
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}

          {isAdmin && reviews.length ? (
            <Panel
              title="Ratings"
              action={
                <Link
                  href="/admin/reviews"
                  className="inline-flex min-h-9 items-center text-sm font-medium text-brand hover:underline"
                >
                  All reviews
                </Link>
              }
            >
              <ul className="flex flex-col divide-y">
                {reviews.map((r) => {
                  const item = r.order_item_id
                    ? items.find((i) => i.id === r.order_item_id)
                    : null
                  return (
                    <li key={r.id} className="py-2 text-sm first:pt-0 last:pb-0">
                      <p className="flex flex-wrap items-center gap-2">
                        <Stars rating={r.rating} />
                        <span className="text-muted-foreground">
                          {item
                            ? `${unit} ${item.seq}`
                            : order.channel === "dealer"
                              ? "Whole line"
                              : "Whole order"}
                        </span>
                        {r.featured ? <Tag tone="success">On website</Tag> : null}
                        {r.hidden ? <Tag tone="neutral">Hidden</Tag> : null}
                      </p>
                      {r.comment ? (
                        <p className="mt-1 whitespace-pre-line">{r.comment}</p>
                      ) : null}
                      <p className="mt-1 text-xs text-muted-foreground">
                        {formatDateTime(r.created_at)}
                        {r.updated_at
                          ? `, changed ${formatDateTime(r.updated_at)}`
                          : ""}
                      </p>
                    </li>
                  )
                })}
              </ul>
            </Panel>
          ) : null}

          {photos.length ? (
            <Panel title="Buyer's photos">
              <PhotoUpload photos={photos} max={MAX_ORDER_PHOTOS} canAdd={false} />
            </Panel>
          ) : null}

          <Panel title="Record">
            {/* In time order: a SIM card is claimed again for activation after it ships. */}
            {[
              { label: "Placed", at: order.created_at, text: formatDateTime(order.created_at) },
              order.claimed_at && {
                label: "Claimed",
                at: order.claimed_at,
                text: `${formatDateTime(order.claimed_at)}${order.claimer ? `, ${order.claimer.full_name || order.claimer.email}` : ""}`,
              },
              order.shipped_at && !esim && !refillLike && { label: "Shipped", at: order.shipped_at, text: formatDateTime(order.shipped_at) },
              // Card-only orders are done once shipped; the rest record when the line went live.
              order.fulfilled_at &&
                order.kind !== "card_only" && {
                  label: esim ? "Delivered" : refill ? "Refilled" : "Activated",
                  at: order.fulfilled_at,
                  text: formatDateTime(order.fulfilled_at),
                },
              order.cancelled_at && {
                label: "Cancelled",
                at: order.cancelled_at,
                text: `${formatDateTime(order.cancelled_at)}${order.cancel_reason ? `: ${order.cancel_reason}` : ""}`,
              },
              order.refunded_at && {
                label: "Refunded",
                at: order.refunded_at,
                text: `${formatDateTime(order.refunded_at)}${order.refund_note ? `: ${order.refund_note}` : ""}`,
              },
            ]
              .filter((r): r is { label: string; at: string; text: string } => Boolean(r))
              .sort((a, b) => a.at.localeCompare(b.at))
              .map((r) => (
                <KeyValue key={r.label} label={r.label} value={r.text} />
              ))}
            {isAdmin ? (
              <KeyValue
                label="Total"
                value={formatPrice(order.total_cents)}
                mono
              />
            ) : null}
            {/* Website orders only: a dealer's line lives on their portal, not a retail page. */}
            {isAdmin && !order.replacement_of && order.channel === "website" ? (
              <a
                href={`/order/${order.public_token}`}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-1 inline-flex min-h-9 items-center text-sm font-medium text-brand hover:underline"
              >
                Customer&apos;s order page
              </a>
            ) : null}
          </Panel>
        </aside>
      </div>
    </div>
  )
}

/** The buyer's phone details for one SIM, to copy into the carrier portal. */
function BuyerDevice({ item, open }: { item: Pick<OrderItem, "imei" | "eid" | "buyer_iccid" | "iccid">; open: boolean }) {
  const given = (["imei", "eid", "buyer_iccid"] as DeviceField[]).filter((f) => item[f])
  const mismatch = Boolean(item.buyer_iccid && item.iccid && tidyDevice(item.buyer_iccid).toLowerCase() !== tidyDevice(item.iccid).toLowerCase())
  if (!given.length) {
    return open ? <p className="mt-2 px-1 text-sm text-muted-foreground">Buyer&apos;s phone details: not given.</p> : null
  }
  return (
    <div className="mt-2 rounded-xl border bg-background px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">Buyer&apos;s phone</p>
        {mismatch ? <Tag tone="warning">ICCID differs from the buyer&apos;s</Tag> : null}
      </div>
      <dl className="mt-1 grid gap-x-4 gap-y-1 sm:grid-cols-2">
        {given.map((f) => (
          <div key={f} className="flex min-w-0 items-center gap-1">
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">{f === "buyer_iccid" ? "Buyer's ICCID" : deviceShortLabel[f]}</dt>
              <dd className="tabular font-mono text-sm break-all">{item[f]}</dd>
            </div>
            <CopyButton value={item[f]!} label={`${deviceShortLabel[f]} ${item[f]}`} />
          </div>
        ))}
      </dl>
    </div>
  )
}
