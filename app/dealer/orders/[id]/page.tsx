import { DeviceDetails } from "@/components/patterns/device-details"
import { PhotoUpload } from "@/components/patterns/photo-upload"
import { deviceFields, deviceShortLabel, type PlanType } from "@/lib/device"
import { listOrderPhotos, MAX_ORDER_PHOTOS, type OrderPhoto } from "@/lib/order-photos"
import { listDeliveryFiles, type DeliveryFile } from "@/lib/delivery-files"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { Suspense } from "react"
import {
  ArrowLeftIcon,
  ArrowSquareOutIcon,
  DownloadSimpleIcon,
} from "@phosphor-icons/react/ssr"
import { z } from "zod"

import { buttonVariants } from "@/components/ui/button"
import { AdminPageHeader } from "@/components/admin/page-header"
import { FormSkeleton } from "@/components/admin/skeletons"
import { CopyButton } from "@/components/patterns/copy-button"
import { KeyValue, Panel } from "@/components/patterns/panel"
import { Tag } from "@/components/patterns/tag"
import { CustomerStatusTag } from "@/components/patterns/status-tag"
import { requireRole } from "@/lib/auth"
import {
  batchProgress,
  getBatch,
  listBatchItems,
  type BatchItem,
  type BatchOrder,
} from "@/lib/dealer-orders"
import { batchLabel, type LedgerEntry } from "@/lib/dealers"
import { formatDays, formatPrice, productTypeLabel, orderTitle } from "@/lib/format"
import {
  customerItemStatus,
  customerOrderStatus,
  formatDateTime,
  orderLabel,
} from "@/lib/orders"
import { createClient } from "@/lib/supabase/server"
import { createServiceClient } from "@/lib/supabase/service"
import { cn } from "@/lib/utils"
import { LineSupport } from "@/components/dealer/line-support"
import { createDealerTicket } from "../../tickets/actions"
import { RatingDialog } from "@/components/patterns/rating-form"
import {
  DEALER_CONSENT,
  itemRateable,
  orderRateable,
  type GivenReview,
} from "@/lib/review-rules"
import { addDealerPhoto, saveDealerDevice, saveDealerReview } from "../actions"
import { ActivateCardsButton } from "./activate-button"
import { PlanTimer } from "@/components/patterns/plan-timer"
import { getLineTimers } from "@/lib/line-timers"
import type { LineTimer } from "@/lib/plan-dates"

export const metadata: Metadata = { title: "Order" }

const QR_URL_SECONDS = 60 * 60

export default function DealerBatchPage({
  params,
}: PageProps<"/dealer/orders/[id]">) {
  return (
    <>
      <Link
        href="/dealer/orders"
        className="mb-4 inline-flex min-h-10 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden />
        Orders
      </Link>
      <Suspense fallback={<FormSkeleton sections={2} />}>
        <BatchDetail params={params} />
      </Suspense>
    </>
  )
}

async function BatchDetail({
  params,
}: Pick<PageProps<"/dealer/orders/[id]">, "params">) {
  const [{ id }] = await Promise.all([params, requireRole("dealer")])
  if (!z.uuid().safeParse(id).success) notFound()

  // The session client only returns the dealer's own batch (RLS), so a found batch is theirs.
  const supabase = await createClient()
  const batch = await getBatch(supabase, id)
  if (!batch) notFound()

  const [items, { data: ledgerRows }, { data: ticketTypes }, { data: reviewRows }] =
    await Promise.all([
      listBatchItems(
        supabase,
        batch.orders.map((o) => o.id)
      ),
      supabase
        .from("wallet_ledger")
        .select("kind, amount_cents")
        .eq("batch_id", id),
      supabase
        .from("ticket_types")
        .select("id, name")
        .eq("active", true)
        .order("display_order"),
      supabase
        .from("reviews")
        .select("order_id, order_item_id, rating, comment, updated_at")
        .in(
          "order_id",
          batch.orders.map((o) => o.id)
        ),
    ])
  // Device details: which fields each plan asks for, and the lines' photos.
  const planIds = [...new Set(batch.orders.map((o) => o.plan_id).filter((x): x is string => Boolean(x)))]
  const [{ data: planRows }, photosByOrder, filesByOrder] = await Promise.all([
    planIds.length ? createServiceClient().from("plans").select("id, plan_type").in("id", planIds) : Promise.resolve({ data: [] as { id: string; plan_type: string }[] }),
    listOrderPhotos(batch.orders.map((o) => o.id)),
    // The carrier's file with all of a line's QR codes, when the team sent one.
    listDeliveryFiles(batch.orders.filter((o) => o.product_type === "esim" && o.kind === "line").map((o) => o.id)),
  ])
  const planTypes = new Map((planRows ?? []).map((p) => [p.id, p.plan_type as PlanType]))
  const reviews = new Map<string, GivenReview>()
  for (const r of reviewRows ?? [])
    reviews.set(r.order_item_id ?? `line:${r.order_id}`, r)

  // QR codes are private; signed for an hour, read with the service role once ownership is known.
  const qrPaths = items
    .filter((i) => i.qr_path && (i.status === "fulfilled" || i.status === "replaced"))
    .map((i) => i.qr_path!)
  const qrUrl = new Map<string, string>()
  if (qrPaths.length) {
    const { data } = await createServiceClient()
      .storage.from("esim-qr")
      .createSignedUrls(qrPaths, QR_URL_SECONDS)
    for (const row of data ?? [])
      if (row.path && row.signedUrl) qrUrl.set(row.path, row.signedUrl)
  }

  const progress = batchProgress(batch.orders)
  // Each live SIM's plan dates, refills of the same number included.
  const timers = await getLineTimers(supabase, items.filter((i) => i.status === "fulfilled"))
  const lines = batch.orders.filter((o) => !o.replacement_of)
  const replacements = batch.orders.filter((o) => o.replacement_of)
  const itemsByOrder = new Map<string, BatchItem[]>()
  for (const item of items)
    itemsByOrder.set(item.order_id, [
      ...(itemsByOrder.get(item.order_id) ?? []),
      item,
    ])

  const sum = (kind: LedgerEntry["kind"]) =>
    (ledgerRows ?? [])
      .filter((r) => r.kind === kind)
      .reduce((n, r) => n + r.amount_cents, 0)
  const held = sum("reserve") - sum("capture") - sum("release")
  const waitingForCards = lines.filter(
    (o) =>
      o.product_type === "physical" &&
      o.status === "shipped" &&
      o.phase === "activate" &&
      !o.activation_requested_at
  )
  const tracking = [
    ...new Set(
      items.filter((i) => i.tracking_number).map((i) => i.tracking_number!)
    ),
  ]

  return (
    <>
      <AdminPageHeader
        title={batchLabel(batch.number)}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <CustomerStatusTag status={progress.status} />
            <span className="tabular">
              Placed {formatDateTime(batch.created_at)}
            </span>
            {batch.reference ? <span>&middot; {batch.reference}</span> : null}
          </span>
        }
        actions={
          <a
            href={`/dealer/orders/${batch.id}/sims.csv`}
            className={buttonVariants({ variant: "outline", size: "lg" })}
            download
          >
            <DownloadSimpleIcon data-icon="inline-start" />
            Download CSV
          </a>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem] lg:items-start">
        <div className="flex min-w-0 flex-col gap-6">
          {waitingForCards.length ? (
            <ActivateCardsButton batchId={batch.id} />
          ) : null}

          {lines.map((order) => (
            <LineCard
              key={order.id}
              order={order}
              items={itemsByOrder.get(order.id) ?? []}
              qrUrl={qrUrl}
              ticketTypes={ticketTypes ?? []}
              reviews={reviews}
              timers={timers}
              planType={order.plan_id ? (planTypes.get(order.plan_id) ?? "daily") : null}
              photos={photosByOrder.get(order.id) ?? []}
              files={filesByOrder.get(order.id) ?? []}
            />
          ))}

          {replacements.length ? (
            <section
              aria-labelledby="replacements-title"
              className="flex flex-col gap-4"
            >
              <h2 id="replacements-title" className="type-section-title">
                Replacements
              </h2>
              {replacements.map((order) => (
                <LineCard
                  key={order.id}
                  order={order}
                  items={itemsByOrder.get(order.id) ?? []}
                  qrUrl={qrUrl}
                  replacement
                  reviews={reviews}
                  timers={timers}
                />
              ))}
            </section>
          ) : null}
        </div>

        <aside className="flex flex-col gap-4 lg:sticky lg:top-20">
          <Panel title="Progress">
            {progress.total ? (
              <KeyValue
                label={batch.orders.every((o) => o.kind === "service") ? "Numbers done" : batch.orders.every((o) => o.kind === "refill") ? "Numbers refilled" : "SIMs live"}
                value={`${progress.delivered} of ${progress.total}`}
                mono
              />
            ) : null}
            {progress.cards ? (
              <KeyValue
                label="SIM cards shipped"
                value={`${progress.cardsShipped} of ${progress.cards}`}
                mono
              />
            ) : null}
            <KeyValue label="Lines" value={lines.length} mono />
          </Panel>
          <Panel title="Payment">
            <KeyValue
              label="Order total"
              value={formatPrice(batch.total_cents)}
              mono
              strong
            />
            <KeyValue
              label="Taken so far"
              value={formatPrice(sum("capture"))}
              mono
            />
            <KeyValue
              label="Still held"
              value={formatPrice(Math.max(0, held))}
              mono
            />
            {sum("release") ? (
              <KeyValue
                label="Returned"
                value={formatPrice(sum("release"))}
                mono
              />
            ) : null}
            {sum("refund") ? (
              <KeyValue
                label="Refunded"
                value={formatPrice(sum("refund"))}
                mono
              />
            ) : null}
          </Panel>
          {batch.shipping_address ? (
            <Panel title="Delivery">
              <p className="text-sm">
                {batch.shipping_address.line1}
                {batch.shipping_address.line2
                  ? `, ${batch.shipping_address.line2}`
                  : ""}
                <br />
                {batch.shipping_address.city}, {batch.shipping_address.state}{" "}
                <span className="tabular">{batch.shipping_address.zip}</span>
              </p>
              {tracking.map((t) => (
                <a
                  key={t}
                  href={`https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(t)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-2 inline-flex min-h-10 items-center gap-1.5 text-sm font-medium text-brand hover:underline"
                >
                  Track <span className="tabular font-mono">{t}</span>
                  <ArrowSquareOutIcon className="size-4" />
                </a>
              ))}
            </Panel>
          ) : null}
        </aside>
      </div>
    </>
  )
}

function LineCard({
  order,
  items,
  qrUrl,
  replacement,
  ticketTypes = [],
  reviews,
  timers,
  planType = null,
  photos = [],
  files = [],
}: {
  order: BatchOrder
  items: BatchItem[]
  qrUrl: Map<string, string>
  replacement?: boolean
  ticketTypes?: { id: string; name: string }[]
  /** The dealer's ratings, by SIM id, and by "line:<order id>" for whole lines. */
  reviews: Map<string, GivenReview>
  timers: Map<string, LineTimer>
  /** The plan's type, for which device details to ask; null for SIM cards on their own. */
  planType?: PlanType | null
  photos?: OrderPhoto[]
  /** The carrier's file with every QR code of this line. */
  files?: DeliveryFile[]
}) {
  // Device details and photos while the line's SIMs are still to be delivered.
  const fields = planType && order.kind === "line" ? deviceFields(planType, order.product_type) : []
  const pendingSims = order.status === "cancelled" ? [] : items.filter((i) => i.status === "pending")
  const open = order.status !== "fulfilled" && order.status !== "cancelled"
  const delivered = items.filter(
    (i) => i.status === "fulfilled" || i.status === "replaced"
  )
  const status = customerOrderStatus(order)
  const esim = order.product_type === "esim"
  // A SIM card with no plan is done once shipped: count shipped cards, not live lines.
  const cardOnly = order.kind === "card_only"
  const live = items.filter((i) =>
    cardOnly ? i.status === "fulfilled" : customerItemStatus(order, i) === "Delivered"
  ).length
  return (
    <section className="overflow-hidden rounded-xl border bg-background">
      <header className="flex flex-col gap-2 border-b p-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <div className="min-w-0">
          <h2 className="type-card-title">
            {orderTitle(order)}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {/* A refill adds days to a number: it is neither an eSIM nor a SIM card. */}
            {order.kind === "service"
              ? order.service_code === "esim_qr"
                ? "A QR code for each number"
                : "A new number for each line"
              : order.kind === "refill"
                ? "Refill"
                : order.kind === "activation"
                  ? "Your SIM cards, activated"
                  : productTypeLabel[order.product_type]}
            {order.kind === "service" ? "" : order.days !== null ? ` · ${formatDays(order.days)}` : " only"}
            {order.addon_name ? ` · ${order.addon_name}` : ""} &middot;{" "}
            <span className="tabular font-mono">{orderLabel(order)}</span>
          </p>
          {order.zip_code || order.area_code ? (
            <p className="mt-0.5 text-sm text-muted-foreground">
              {order.zip_code ? <>ZIP <span className="tabular font-mono">{order.zip_code}</span></> : null}
              {order.zip_code && order.area_code ? " · " : null}
              {order.area_code ? <>Area code <span className="tabular font-mono">{order.area_code}</span></> : null}
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-3">
          {replacement ? null : (
            <span className="text-sm text-muted-foreground">
              <span className="tabular font-mono text-foreground">{live}</span>{" "}
              of <span className="tabular font-mono">{items.filter((i) => i.status !== "cancelled").length}</span>{" "}
              {cardOnly ? "shipped" : order.kind === "refill" ? "refilled" : order.kind === "service" ? "done" : "live"}
            </span>
          )}
          <CustomerStatusTag status={status} />
        </div>
      </header>
      {files.length && order.status !== "cancelled" ? (
          <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3 sm:px-5">
            {files.map((f) => (
              <a
                key={f.id}
                href={f.url}
                className={cn(buttonVariants({ variant: "outline", size: "sm" }), "min-h-10")}
              >
                <DownloadSimpleIcon data-icon="inline-start" />
                {files.length > 1 ? f.file_name : "Download all QR codes"}
                <span className="sr-only"> for {orderLabel(order)}</span>
              </a>
            ))}
          </div>
        ) : null}
      <ul className="divide-y">
        {items.map((item) => {
          const itemStatus = customerItemStatus(order, item)
          const url = item.qr_path ? qrUrl.get(item.qr_path) : undefined
          const replaced = item.status === "replaced"
          return (
            <li
              key={item.id}
              className={cn(
                "flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4 sm:px-5",
                replaced && "text-muted-foreground"
              )}
            >
              <p className="w-20 shrink-0 text-sm font-medium">
                SIM {item.seq}
              </p>
              <dl className="grid min-w-0 flex-1 grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                {/* A card with no plan gets no number here; a refill's ICCID is only what the dealer gave. */}
                {cardOnly ? null : (
                  <Value
                    label={order.service_code === "number_change" && item.status === "fulfilled" ? "New number" : "Phone"}
                    value={item.phone_number}
                    copy={!replaced}
                  />
                )}
                {order.service_code === "number_change" && item.status === "fulfilled" && item.old_phone_number ? (
                  <Value label="Was" value={item.old_phone_number} copy={false} />
                ) : null}
                {order.kind === "refill" && !item.iccid ? null : (
                  <Value label="ICCID" value={item.iccid} copy={!replaced} />
                )}
                {item.imei ? <Value label="IMEI" value={item.imei} copy={!replaced} /> : null}
                {item.eid ? <Value label="EID" value={item.eid} copy={!replaced} /> : null}
                {item.buyer_iccid ? <Value label="Your ICCID" value={item.buyer_iccid} copy={!replaced} /> : null}
                {!replaced && timers.get(item.id) ? (
                  <PlanTimer timer={timers.get(item.id)!} className="sm:col-span-full" />
                ) : null}
              </dl>
              <div className="flex shrink-0 items-center gap-2">
                {/* The line carries the status; a SIM only says so when it differs. */}
                {replaced ? (
                  <Tag tone="neutral">Replaced</Tag>
                ) : itemStatus !== status ? (
                  <CustomerStatusTag status={itemStatus} />
                ) : null}
                {items.length > 1 && itemRateable(order, item) ? (
                  <RatingDialog
                    action={saveDealerReview.bind(null, order.id, item.id)}
                    given={reviews.get(item.id) ?? null}
                    subject={`SIM ${item.seq} of ${orderLabel(order)}`}
                    description="How is this SIM working?"
                    consent={DEALER_CONSENT}
                  />
                ) : null}
                {esim && url && !replaced ? (
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(
                      buttonVariants({ variant: "outline", size: "sm" }),
                      "min-h-10"
                    )}
                    aria-label={`QR code for SIM ${item.seq}, opens in a new tab`}
                  >
                    QR code
                    <ArrowSquareOutIcon data-icon="inline-end" />
                  </a>
                ) : esim && item.status === "fulfilled" && !replaced ? (
                  <span className="text-sm text-muted-foreground">{files.length ? "In the QR code file" : "QR code on its way"}</span>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>
      {fields.length && (pendingSims.length || photos.length) ? (
        <div className="flex flex-col gap-4 border-t p-4 sm:px-5">
          {pendingSims.length ? (
            <details className="group">
              <summary className="flex min-h-10 cursor-pointer items-center text-sm font-medium">
                Device details for {pendingSims.length} {pendingSims.length === 1 ? "SIM" : "SIMs"} not delivered yet
              </summary>
              <p className="mt-1 mb-4 text-sm text-muted-foreground">
                {fields.map((f) => deviceShortLabel[f]).join(" and ")} for each SIM. Optional; change them until the SIM is delivered.
              </p>
              <DeviceDetails
                sims={pendingSims.map((i) => ({
                  id: i.id,
                  title: `SIM ${i.seq}`,
                  values: { imei: i.imei ?? undefined, eid: i.eid ?? undefined, buyer_iccid: i.buyer_iccid ?? undefined },
                }))}
                fields={fields}
                save={saveDealerDevice}
              />
            </details>
          ) : null}
          <div>
            <p className="mb-2 text-sm font-medium">Photos</p>
            <PhotoUpload
              photos={photos}
              max={MAX_ORDER_PHOTOS}
              canAdd={open}
              upload={addDealerPhoto.bind(null, order.id)}
            />
          </div>
        </div>
      ) : null}
      {orderRateable(order) ? (
        <div className="flex items-center justify-between gap-3 border-t px-4 py-2 sm:px-5">
          <p className="text-sm text-muted-foreground">
            How was this line?
          </p>
          <RatingDialog
            action={saveDealerReview.bind(null, order.id, null)}
            given={reviews.get(`line:${order.id}`) ?? null}
            subject={`line ${orderLabel(order)}`}
            description={`${orderTitle(order)}, ${order.quantity} ${order.quantity === 1 ? "SIM" : "SIMs"}. Rate it from 1 to 5 stars.`}
            consent={DEALER_CONSENT}
          />
        </div>
      ) : null}
      {!replacement && delivered.length && ticketTypes.length ? (
        <LineSupport
          submit={createDealerTicket.bind(null, order.id)}
          orderLabel={orderLabel(order)}
          types={ticketTypes}
          items={delivered.map((i) => ({
            id: i.id,
            label: `SIM ${i.seq}${i.phone_number ? `, ${i.phone_number}` : i.iccid ? `, ICCID ${i.iccid}` : ""}`,
          }))}
        />
      ) : null}
    </section>
  )
}

function Value({
  label,
  value,
  copy = true,
}: {
  label: string
  value: string | null
  copy?: boolean
}) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <div className="min-w-0">
        <dt className="text-xs text-muted-foreground">{label}</dt>
        <dd className="tabular font-mono text-sm break-all">
          {value ?? (
            <span className="font-sans text-muted-foreground">Not yet</span>
          )}
        </dd>
      </div>
      {value && copy ? (
        <CopyButton
          value={value}
          label={`${label} ${value}`}
        />
      ) : null}
    </div>
  )
}
