import "server-only"

import { ordersWithDeliveryFile } from "@/lib/delivery-files"
import { createClient } from "@/lib/supabase/server"
import type { Order, OrderItem, OrderStatus, Payment, Ticket, TicketStatus } from "@/lib/types"

/** Reads for the agent and admin order screens. All run as the signed-in user (RLS: staff). */

export type Person = { id: string; full_name: string; email: string }
export type QueueOrder = Pick<
  Order,
  | "id" | "kind" | "number" | "status" | "carrier_name" | "plan_name" | "product_type" | "days" | "quantity"
  | "area_code" | "zip_code" | "addon_name" | "paid_at" | "claimed_by" | "claimed_at" | "attention_reason"
  | "replacement_of" | "staff_note" | "created_at"
  | "phase" | "plan_start" | "activate_on" | "activation_requested_at" | "shipped_at" | "service_code"
> & { claimer: Person | null }

const QUEUE_SELECT = `
  id, kind, number, status, carrier_name, plan_name, product_type, days, quantity, area_code, zip_code,
  addon_name, paid_at, claimed_by, claimed_at, attention_reason, replacement_of, staff_note, created_at,
  phase, plan_start, activate_on, activation_requested_at, shipped_at, service_code,
  claimer:profiles!orders_claimed_by_fkey ( id, full_name, email )
`

/**
 * Everything open: waiting, being worked on, flagged, or held for approval, plus posted
 * SIM cards with a start date still to come (shown as scheduled).
 */
export async function listOpenOrders(): Promise<QueueOrder[]> {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from("orders")
    .select(QUEUE_SELECT)
    .or("status.in.(queued,claimed,needs_attention,awaiting_approval),and(status.eq.shipped,plan_start.eq.on_date)")
    .order("paid_at", { ascending: true, nullsFirst: false })
    .limit(500)
  if (error) throw error
  return data as unknown as QueueOrder[]
}

/** How many SIMs of each order came with the buyer's phone details. */
export async function deviceDetailCounts(orderIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!orderIds.length) return out
  const supabase = await createClient()
  const { data } = await supabase
    .from("order_items")
    .select("order_id")
    .in("order_id", orderIds)
    .or("imei.not.is.null,eid.not.is.null,buyer_iccid.not.is.null")
    .limit(20000)
  for (const r of data ?? []) out.set(r.order_id as string, (out.get(r.order_id as string) ?? 0) + 1)
  return out
}

/**
 * Bulk lines delivered in part: how many SIMs are already out (shipped, or live for a SIM
 * card at its activation step), per order.
 */
export async function deliveredSoFar(orders: Pick<QueueOrder, "id" | "quantity" | "phase" | "product_type" | "kind">[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const bulk = orders.filter((o) => o.quantity > 1)
  if (!bulk.length) return out
  const byId = new Map(bulk.map((o) => [o.id, o]))
  const supabase = await createClient()
  const { data } = await supabase
    .from("order_items")
    .select("order_id, activated_at")
    .in("order_id", bulk.map((o) => o.id))
    .eq("status", "fulfilled")
    .limit(20000)
  for (const r of data ?? []) {
    const o = byId.get(r.order_id as string)
    if (!o) continue
    const activating = o.product_type === "physical" && o.phase === "activate" && o.kind !== "activation"
    if (activating && !r.activated_at) continue
    out.set(o.id, (out.get(o.id) ?? 0) + 1)
  }
  return out
}

export type QrToAdd = { order: QueueOrder; missing: number; deliveredAt: string }

/** Delivered eSIM orders with SIMs whose QR code has not been added yet, oldest first. */
export async function listQrToAdd(): Promise<QrToAdd[]> {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from("order_items")
    .select(`fulfilled_at, order:orders!order_items_order_id_fkey!inner(${QUEUE_SELECT})`)
    .eq("status", "fulfilled")
    .is("qr_path", null)
    .eq("order.product_type", "esim")
    .eq("order.status", "fulfilled")
    .not("order.kind", "in", "(refill,activation)")
    .order("fulfilled_at", { ascending: true })
    .limit(1000)
  if (error) throw error
  const byOrder = new Map<string, QrToAdd>()
  for (const row of (data ?? []) as unknown as { fulfilled_at: string; order: QueueOrder }[]) {
    const found = byOrder.get(row.order.id)
    if (found) found.missing += 1
    else byOrder.set(row.order.id, { order: row.order, missing: 1, deliveredAt: row.fulfilled_at })
  }
  // A line whose QR codes went out as one file has nothing left to add.
  const withFile = await ordersWithDeliveryFile([...byOrder.keys()])
  return [...byOrder.values()].filter((q) => !withFile.has(q.order.id))
}

export type OrderFilters = {
  status?: OrderStatus | "open" | "all"
  q?: string
  type?: "esim" | "physical"
  agent?: string
  channel?: "website" | "dealer"
  dealer?: string
  page?: number
}

export const ORDERS_PAGE_SIZE = 50

export async function listOrders(filters: OrderFilters) {
  const supabase = await createClient()
  let query = supabase
    .from("orders")
    .select(`${QUEUE_SELECT}, customer_name, customer_email, total_cents, refunded_at, fulfilled_at, public_token, channel`, { count: "exact" })
    .order("created_at", { ascending: false })

  const status = filters.status ?? "all"
  if (status === "open") query = query.in("status", ["queued", "claimed", "needs_attention", "awaiting_approval"])
  else if (status !== "all") query = query.eq("status", status)
  if (filters.type) query = query.eq("product_type", filters.type)
  if (filters.agent) query = query.eq("claimed_by", filters.agent)
  if (filters.channel) query = query.eq("channel", filters.channel)
  if (filters.dealer) query = query.eq("dealer_id", filters.dealer)

  const none = "00000000-0000-0000-0000-000000000000"
  const q = filters.q?.trim()
  if (q) {
    const number = q.match(/^(?:ms[-\s]?)?(\d{4,9})$/i)?.[1]
    const batch = q.match(/^b[-\s]?(\d{4,7})$/i)?.[1]
    // A phone number or ICCID typed any way: digits, spaces, dashes, brackets, a leading +.
    const digits = /^[\d\s()+.-]+$/.test(q) ? q.replace(/\D/g, "") : ""
    const safe = q.replace(/[%,()*\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
    if (number) query = query.eq("number", Number(number))
    else if (batch) {
      const { data: b } = await supabase.from("order_batches").select("id").eq("number", Number(batch)).maybeSingle()
      query = query.eq("batch_id", b?.id ?? none)
    } else if (digits.length >= 7) {
      // The lines' own numbers and ICCIDs, plus the customer's contact number as typed.
      const key = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits
      const { data: items } = await supabase
        .from("order_items")
        .select("order_id")
        .or(`phone_key.like.%${key}%,iccid.like.%${digits}%`)
        .limit(200)
      const ids = [...new Set((items ?? []).map((i) => i.order_id as string))]
      query = query.or(
        [`customer_phone.ilike.%${safe}%`, ids.length ? `id.in.(${ids.join(",")})` : null].filter(Boolean).join(",")
      )
    } else if (safe) {
      query = query.or(`customer_email.ilike.%${safe}%,customer_name.ilike.%${safe}%,customer_phone.ilike.%${safe}%`)
    } else {
      // Only symbols: nothing to look for.
      query = query.eq("id", none)
    }
  }

  const page = Math.max(1, filters.page ?? 1)
  const from = (page - 1) * ORDERS_PAGE_SIZE
  const { data, count, error } = await query.range(from, from + ORDERS_PAGE_SIZE - 1)
  // A page past the end (an old link, a typed URL): an empty page, not an error.
  if (error?.code === "PGRST103") return { rows: [], total: 0, page }
  if (error) throw error
  type Row = QueueOrder & Pick<Order, "customer_name" | "customer_email" | "total_cents" | "refunded_at" | "fulfilled_at" | "public_token" | "channel">
  return { rows: data as unknown as Row[], total: count ?? 0, page }
}

export type WorkItem = OrderItem & { qr_url: string | null }
export type WorkTicket = Pick<Ticket, "id" | "number" | "type_name" | "severity" | "status" | "created_at" | "order_item_id">

export type WorkOrder = {
  order: Order & { claimer: Person | null }
  items: WorkItem[]
  /** For a replacement: the original order and the SIM being replaced. */
  original: (Pick<Order, "id" | "number"> & { item: Pick<OrderItem, "seq" | "phone_number" | "iccid"> | null }) | null
  replacements: Pick<Order, "id" | "number" | "status" | "replaces_item_id" | "created_at">[]
  tickets: WorkTicket[]
  messages: { id: string; message: string; created_at: string }[]
  payments: Payment[]
  allowance: ReplacementAllowance
  /** Ratings of this order and its SIMs. Only the owner can read them (RLS); empty for agents. */
  reviews: WorkReview[]
}

export type WorkReview = { id: string; order_item_id: string | null; rating: number; comment: string; featured: boolean; hidden: boolean; created_at: string; updated_at: string | null }

/** Replacements already issued on an order (not counting cancelled ones) against the limit in Settings. */
export type ReplacementAllowance = { used: number; limit: number }

async function getReplacementAllowance(supabase: Awaited<ReturnType<typeof createClient>>, rootId: string): Promise<ReplacementAllowance> {
  const [{ data: settings }, { count }] = await Promise.all([
    supabase.from("settings").select("max_replacements_per_order").maybeSingle(),
    supabase.from("orders").select("id", { count: "exact", head: true }).eq("replacement_of", rootId).neq("status", "cancelled"),
  ])
  return { used: count ?? 0, limit: settings?.max_replacements_per_order ?? 2 }
}

export async function getWorkOrder(id: string): Promise<WorkOrder | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const supabase = await createClient()
  const { data: order } = await supabase
    .from("orders")
    .select("*, claimer:profiles!orders_claimed_by_fkey ( id, full_name, email )")
    .eq("id", id)
    .maybeSingle()
  if (!order) return null

  const rootId = (order.replacement_of as string | null) ?? order.id
  const [{ data: items }, { data: replacements }, { data: tickets }, { data: messages }, { data: payments }, original, allowance] = await Promise.all([
    supabase.from("order_items").select("*").eq("order_id", id).order("seq"),
    supabase
      .from("orders")
      .select("id, number, status, replaces_item_id, created_at")
      .eq("replacement_of", order.id)
      .order("created_at"),
    supabase
      .from("tickets")
      .select("id, number, type_name, severity, status, created_at, order_item_id")
      .eq("order_id", rootId)
      .order("created_at", { ascending: false }),
    supabase.from("order_messages").select("id, message, created_at").eq("order_id", rootId).order("created_at"),
    supabase.from("payments").select("*").eq("order_id", id).order("created_at"),
    order.replacement_of
      ? Promise.all([
          supabase.from("orders").select("id, number").eq("id", order.replacement_of).maybeSingle(),
          order.replaces_item_id
            ? supabase.from("order_items").select("seq, phone_number, iccid").eq("id", order.replaces_item_id).maybeSingle()
            : Promise.resolve({ data: null }),
        ]).then(([o, i]) => (o.data ? { ...o.data, item: i.data } : null))
      : Promise.resolve(null),
    getReplacementAllowance(supabase, rootId),
  ])
  const { data: reviews } = await supabase
    .from("reviews")
    .select("id, order_item_id, rating, comment, featured, hidden, created_at, updated_at")
    .eq("order_id", id)
    .order("created_at")

  const rows = (items ?? []) as OrderItem[]
  const paths = rows.map((i) => i.qr_path).filter((p): p is string => Boolean(p))
  const signed = new Map<string, string>()
  if (paths.length) {
    const { data } = await supabase.storage.from("esim-qr").createSignedUrls(paths, 60 * 30)
    for (const s of data ?? []) if (s.path && s.signedUrl) signed.set(s.path, s.signedUrl)
  }

  return {
    order: order as WorkOrder["order"],
    items: rows.map((i) => ({ ...i, qr_url: i.qr_path ? (signed.get(i.qr_path) ?? null) : null })),
    original,
    replacements: replacements ?? [],
    tickets: (tickets ?? []) as WorkTicket[],
    messages: messages ?? [],
    payments: (payments ?? []) as Payment[],
    allowance,
    reviews: (reviews ?? []) as WorkReview[],
  }
}

export type TicketRow = Ticket & {
  order: Pick<Order, "id" | "number" | "customer_name" | "customer_email" | "carrier_name" | "plan_name" | "product_type" | "public_token" | "kind">
}

export async function listTickets(status: TicketStatus | "all" | "active" = "active") {
  const supabase = await createClient()
  let query = supabase
    .from("tickets")
    .select("*, order:orders!tickets_order_id_fkey ( id, number, customer_name, customer_email, carrier_name, plan_name, product_type, public_token, kind )")
    .order("created_at", { ascending: false })
    .limit(300)
  if (status === "active") query = query.in("status", ["open", "in_progress"])
  else if (status !== "all") query = query.eq("status", status)
  const { data, error } = await query
  if (error) throw error
  return data as unknown as TicketRow[]
}

export async function getTicket(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const supabase = await createClient()
  const { data: ticket } = await supabase
    .from("tickets")
    .select("*, order:orders!tickets_order_id_fkey ( id, number, customer_name, customer_email, carrier_name, plan_name, product_type, public_token, kind )")
    .eq("id", id)
    .maybeSingle()
  if (!ticket) return null
  const t = ticket as unknown as TicketRow

  const [{ data: items }, { data: replacements }, screenshot, answeredBy, allowance] = await Promise.all([
    supabase.from("order_items").select("id, seq, status, phone_number, iccid").eq("order_id", t.order_id).order("seq"),
    supabase.from("orders").select("id, number, status, replaces_item_id").eq("replacement_of", t.order_id).order("created_at"),
    t.screenshot_path
      ? supabase.storage.from("ticket-screenshots").createSignedUrl(t.screenshot_path, 60 * 30)
      : Promise.resolve({ data: null }),
    t.answered_by ? supabase.from("profiles").select("full_name, email").eq("id", t.answered_by).maybeSingle() : Promise.resolve({ data: null }),
    getReplacementAllowance(supabase, t.order_id),
  ])

  // Delivered SIMs of the replacement orders can be replaced again too.
  const repIds = (replacements ?? []).map((r) => r.id)
  const { data: repItems } = repIds.length
    ? await supabase.from("order_items").select("id, seq, status, phone_number, iccid, order_id").in("order_id", repIds)
    : { data: [] as { id: string; seq: number; status: string; phone_number: string | null; iccid: string | null; order_id: string }[] }

  return {
    ticket: t,
    items: items ?? [],
    replacements: (replacements ?? []) as Pick<Order, "id" | "number" | "status" | "replaces_item_id">[],
    replacementItems: repItems ?? [],
    screenshotUrl: (screenshot.data as { signedUrl?: string } | null)?.signedUrl ?? null,
    answeredBy: answeredBy.data as { full_name: string; email: string } | null,
    allowance,
  }
}

export async function listStaff(): Promise<(Person & { role: "admin" | "agent"; active: boolean })[]> {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, email, role, active")
    .in("role", ["admin", "agent"])
    .order("role")
    .order("full_name")
  if (error) throw error
  return data as (Person & { role: "admin" | "agent"; active: boolean })[]
}

export async function getSettings() {
  const supabase = await createClient()
  const { data } = await supabase
    .from("settings")
    .select("owner_email, unclaimed_alert_minutes, shipping_fee_cents, replacement_needs_approval, max_replacements_per_order, sim_card_price_cents, network_fee_cents, min_order_cents, dealer_sim_card_price_cents")
    .maybeSingle()
  return data ?? { owner_email: null, unclaimed_alert_minutes: 5, shipping_fee_cents: 100, replacement_needs_approval: false, max_replacements_per_order: 2, sim_card_price_cents: 500, network_fee_cents: 300, min_order_cents: 1500, dealer_sim_card_price_cents: 400 }
}

/** Where a dealer line sits in its bulk order, for the fulfilment screen. */
export async function getBatchContext(batchId: string, orderId: string) {
  const supabase = await createClient()
  const [{ data: batch }, { data: siblings }] = await Promise.all([
    supabase.from("order_batches").select("number, dealer:dealers ( company )").eq("id", batchId).maybeSingle(),
    supabase.from("orders").select("id, number, status, product_type, replacement_of").eq("batch_id", batchId).is("replacement_of", null).order("number"),
  ])
  if (!batch) return null
  const lines = siblings ?? []
  const physicalIds = lines.filter((o) => o.product_type === "physical" && o.id !== orderId).map((o) => o.id)
  const { data: tracked } = physicalIds.length
    ? await supabase.from("order_items").select("tracking_number").in("order_id", physicalIds).not("tracking_number", "is", null).limit(1)
    : { data: [] as { tracking_number: string }[] }
  return {
    label: `B-${batch.number}`,
    company: (batch.dealer as unknown as { company: string } | null)?.company ?? "a dealer",
    line: lines.findIndex((o) => o.id === orderId) + 1,
    lines: lines.length,
    otherOpen: lines.filter((o) => o.id !== orderId && o.status !== "fulfilled" && o.status !== "cancelled" && o.status !== "shipped").length,
    tracking: (tracked?.[0]?.tracking_number as string | undefined) ?? null,
  }
}

/** Dealers for the owner's order filters. */
export async function listDealerNames() {
  const supabase = await createClient()
  const { data } = await supabase.from("dealers").select("profile_id, company").order("company")
  return (data ?? []) as { profile_id: string; company: string }[]
}
