import "server-only"

import type { SupabaseClient } from "@supabase/supabase-js"

import { customerOrderStatus, type CustomerStatus } from "@/lib/orders"
import { createServiceClient } from "@/lib/supabase/service"
import type { Order, OrderItem, ProductType } from "@/lib/types"

/** What a dealer can order, at their own prices (from dealer_catalog). */
export type DealerCatalogRow = {
  day_package_id: string
  plan_id: string
  carrier_id: string
  carrier_name: string
  plan_name: string
  plan_slug: string
  product_type: ProductType
  days: number
  price_cents: number
  retail_price_cents: number
  plan_type: "daily" | "monthly"
  sells_esim: boolean
  sells_sim: boolean
}

/** A plan length a dealer can refill, at their refill price. */
export type DealerRefillRow = Pick<DealerCatalogRow, "day_package_id" | "plan_id" | "carrier_id" | "carrier_name" | "plan_name" | "days" | "price_cents">

/**
 * What this dealer can refill: refill plans priced for them, at their refill price (their
 * own refill price, else what they pay for a new line). The same price place_dealer_refill
 * charges.
 */
export async function getDealerRefillCatalog(db: SupabaseClient): Promise<DealerRefillRow[]> {
  const { data } = await db.rpc("dealer_refill_catalog")
  return (data ?? []) as DealerRefillRow[]
}

/** Prices that apply to a whole order rather than one package. */
export type OrderingTerms = {
  shipping_fee_cents: number
  sim_card_price_cents: number
  /**
   * International calling per carrier, as this dealer pays it per SIM (8 Dec: each carrier
   * has its own price). A carrier missing here: calling is not offered to them on it.
   */
  calling_prices: Record<string, number>
}

/** A carrier's SIM card a dealer can order on its own, at their price. */
export type DealerSimCard = { carrier_id: string; carrier_name: string; price_cents: number }

export async function getDealerSimCards(db: SupabaseClient): Promise<DealerSimCard[]> {
  const { data } = await db.rpc("dealer_sim_cards")
  return (data ?? []) as DealerSimCard[]
}

export async function getDealerCatalog(db: SupabaseClient): Promise<DealerCatalogRow[]> {
  const { data } = await db.rpc("dealer_catalog")
  return (data ?? []) as DealerCatalogRow[]
}

/**
 * Settings and add-ons are not readable by dealers, so these few numbers are read with the
 * service role, for the signed-in dealer only. place_dealer_batch re-reads them anyway.
 */
export async function getOrderingTerms(dealerId: string): Promise<OrderingTerms> {
  const db = createServiceClient()
  const [{ data: settings }, { data: dealer }, { data: carriers }] = await Promise.all([
    db.from("settings").select("shipping_fee_cents, dealer_sim_card_price_cents").eq("id", true).maybeSingle(),
    db.from("dealers").select("sim_card_price_cents").eq("profile_id", dealerId).maybeSingle(),
    db.from("carriers").select("id").eq("active", true),
  ])
  // This dealer's calling price on each carrier, the same function place_dealer_batch charges.
  const calling_prices: Record<string, number> = {}
  await Promise.all(
    (carriers ?? []).map(async (c) => {
      const { data } = await db.rpc("dealer_addon_price", { p_dealer_id: dealerId, p_code: "intl_calling", p_carrier_id: c.id })
      if (typeof data === "number") calling_prices[c.id as string] = data
    })
  )
  return {
    shipping_fee_cents: settings?.shipping_fee_cents ?? 0,
    sim_card_price_cents: dealer?.sim_card_price_cents ?? settings?.dealer_sim_card_price_cents ?? 0,
    calling_prices,
  }
}

export type BatchOrder = Pick<
  Order,
  | "id"
  | "service_code"
  | "zip_code"
  | "area_code"
  | "plan_id"
  | "kind"
  | "number"
  | "status"
  | "phase"
  | "product_type"
  | "carrier_name"
  | "plan_name"
  | "days"
  | "addon_name"
  | "quantity"
  | "unit_price_cents"
  | "addon_price_cents"
  | "sim_card_price_cents"
  | "shipping_cents"
  | "total_cents"
  | "replacement_of"
  | "replaces_item_id"
  | "activation_requested_at"
  | "created_at"
> & {
  /** Bulk lines delivered in part: SIMs already live, and SIMs the owner cancelled. */
  done_items?: number
  cancelled_items?: number
}

export type Batch = {
  id: string
  number: number
  reference: string | null
  shipping_address: Order["shipping_address"]
  total_cents: number
  created_at: string
  orders: BatchOrder[]
}

/** delivered/total count SIMs with a plan; cards/cardsShipped count SIM cards with none. */
export type BatchProgress = { delivered: number; total: number; cards: number; cardsShipped: number; status: CustomerStatus }

const orderColumns =
  "id, kind, service_code, number, status, phase, product_type, carrier_name, plan_name, days, addon_name, quantity, unit_price_cents, addon_price_cents, sim_card_price_cents, shipping_cents, total_cents, replacement_of, replaces_item_id, activation_requested_at, created_at, zip_code, area_code, plan_id"

/**
 * Per-SIM counts for lines delivered in part: SIMs already live on open lines, and SIMs the
 * owner cancelled. Only those rows are read, so a long history stays cheap.
 */
async function withItemCounts(db: SupabaseClient, batches: Batch[]): Promise<Batch[]> {
  const orders = batches.flatMap((b) => b.orders).filter((o) => o.quantity > 1 && o.kind !== "card_only" && o.status !== "cancelled")
  if (!orders.length) return batches
  const open = orders.filter((o) => o.status !== "fulfilled").map((o) => o.id)
  const [{ data: done }, { data: cancelled }] = await Promise.all([
    open.length
      ? db.from("order_items").select("order_id, activated_at").in("order_id", open).eq("status", "fulfilled").limit(20000)
      : Promise.resolve({ data: [] as { order_id: string; activated_at: string | null }[] }),
    db.from("order_items").select("order_id").in("order_id", orders.map((o) => o.id)).eq("status", "cancelled").limit(20000),
  ])
  const byId = new Map(orders.map((o) => [o.id, o]))
  for (const r of done ?? []) {
    const o = byId.get(r.order_id)
    if (!o) continue
    // A posted SIM card's line counts once it is active, not when it shipped.
    const activating = o.product_type === "physical" && o.phase === "activate" && o.kind !== "activation"
    if (activating && !r.activated_at) continue
    o.done_items = (o.done_items ?? 0) + 1
  }
  for (const r of cancelled ?? []) {
    const o = byId.get(r.order_id)
    if (o) o.cancelled_items = (o.cancelled_items ?? 0) + 1
  }
  return batches
}

/** The dealer's batches, newest first, with their orders. RLS keeps it to their own. */
export async function listBatches(db: SupabaseClient, dealerId: string, limit = 50): Promise<Batch[]> {
  const { data } = await db
    .from("order_batches")
    .select(`id, number, reference, shipping_address, total_cents, created_at, orders(${orderColumns})`)
    .eq("dealer_id", dealerId)
    .order("created_at", { ascending: false })
    .limit(limit)
  const batches = ((data ?? []) as Batch[]).map((b) => ({ ...b, orders: b.orders.filter((o) => !o.replacement_of).sort((x, y) => x.number - y.number) }))
  return withItemCounts(db, batches)
}

export async function getBatch(db: SupabaseClient, batchId: string): Promise<Batch | null> {
  const { data } = await db
    .from("order_batches")
    .select(`id, number, reference, shipping_address, total_cents, created_at, orders(${orderColumns})`)
    .eq("id", batchId)
    .maybeSingle()
  if (!data) return null
  const batch = data as Batch
  const [counted] = await withItemCounts(db, [{ ...batch, orders: batch.orders.sort((x, y) => x.number - y.number) }])
  return counted
}

export type BatchItem = Pick<OrderItem, "id" | "order_id" | "seq" | "status" | "phone_number" | "iccid" | "qr_path" | "tracking_number" | "fulfilled_at" | "plan_starts_on" | "plan_ends_on" | "imei" | "eid" | "buyer_iccid" | "activated_at" | "old_phone_number">

export async function listBatchItems(db: SupabaseClient, orderIds: string[]): Promise<BatchItem[]> {
  if (!orderIds.length) return []
  const { data } = await db
    .from("order_items")
    .select("id, order_id, seq, status, phone_number, iccid, qr_path, tracking_number, fulfilled_at, plan_starts_on, plan_ends_on, imei, eid, buyer_iccid, activated_at, old_phone_number")
    .in("order_id", orderIds)
    .order("seq")
    .limit(5000)
  return (data ?? []) as BatchItem[]
}

/**
 * How far a batch has come, in the customer's words. SIMs count as delivered once the
 * line is live (eSIM QR sent, SIM card activated); cancelled lines do not count.
 */
export function batchProgress(orders: BatchOrder[]): BatchProgress {
  const live = orders.filter((o) => o.status !== "cancelled" && !o.replacement_of)
  if (!live.length) return { delivered: 0, total: 0, cards: 0, cardsShipped: 0, status: "Cancelled" }
  const statuses = live.map((o) => customerOrderStatus(o))
  // SIM cards with no plan are done once shipped; they never count as live lines.
  const lines = live.filter((o) => o.kind !== "card_only")
  const total = lines.reduce((n, o) => n + o.quantity - (o.cancelled_items ?? 0), 0)
  // A line delivered in part counts its SIMs already live.
  const delivered = lines.reduce(
    (n, o) => n + (customerOrderStatus(o) === "Delivered" ? o.quantity - (o.cancelled_items ?? 0) : (o.done_items ?? 0)),
    0
  )
  const cardLines = live.filter((o) => o.kind === "card_only")
  const cards = cardLines.reduce((n, o) => n + o.quantity, 0)
  const cardsShipped = cardLines.reduce((n, o) => n + (o.status === "fulfilled" ? o.quantity : 0), 0)
  const status: CustomerStatus = statuses.some((s) => s === "Processing")
    ? "Processing"
    : lines.length && lines.every((o) => customerOrderStatus(o) === "Delivered")
      ? "Delivered"
      : "Shipped"
  return { delivered, total, cards, cardsShipped, status }
}
