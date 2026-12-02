import "server-only"

import { sendEmail, type EmailAttachment } from "@/lib/email"
import {
  orderConfirmationEmail,
  orderDeliveredEmail,
  partialDeliveryEmail,
  deliveryFileEmail,
  paymentPendingEmail,
  staffCustomerMessageEmail,
  dealerFundsAddedEmail,
  dealerLineEmail,
  dealerQrReadyEmail,
  qrReadyEmail,
  staffNewBatchEmail,
  staffNewOrderEmail,
  staffNewTicketEmail,
  staffPaymentIssueEmail,
  staffTopupIssueEmail,
  staffTopupReceivedEmail,
  ticketAnsweredEmail,
  type BatchEmailLine,
  type DeliveredItem,
  type PaymentIssue,
} from "@/lib/emails"
import { formatPrice } from "@/lib/format"
import type { PaymentEvent } from "@/lib/payments/provider"
import { absoluteUrl } from "@/lib/site"
import { createServiceClient } from "@/lib/supabase/service"
import type { Order, OrderItem, Payment, Ticket } from "@/lib/types"

/**
 * Who hears about what. Every function is safe to call twice: a row in order_alerts
 * marks a one-time email as sent, so retries and duplicate webhooks never double-send.
 * Email failures are logged and never break the order flow.
 */

export function orderPageUrl(order: Pick<Order, "public_token">) {
  return absoluteUrl(`/order/${order.public_token}`)
}

/** The owner's alert addresses (Settings, or CONTACT_TO_EMAIL as a fallback). */
export async function ownerRecipients() {
  return staffRecipients({ agents: false })
}

/** Owner (settings, or CONTACT_TO_EMAIL as a fallback) plus every active agent. */
export async function staffRecipients({ agents = true } = {}) {
  const db = createServiceClient()
  const [{ data: settings }, { data: staff }] = await Promise.all([
    db.from("settings").select("owner_email").maybeSingle(),
    agents
      ? db.from("profiles").select("email").eq("role", "agent").eq("active", true)
      : Promise.resolve({ data: [] as { email: string }[] }),
  ])
  const owner = settings?.owner_email || process.env.CONTACT_TO_EMAIL || ""
  const list = [...owner.split(","), ...(staff ?? []).map((s) => s.email)].map((e) => e.trim().toLowerCase()).filter(Boolean)
  return [...new Set(list)]
}

/** Records a one-time alert. Returns false when it was already sent. */
async function once(orderId: string, kind: string) {
  const db = createServiceClient()
  const { error } = await db.from("order_alerts").insert({ order_id: orderId, kind })
  return !error
}

async function loadOrder(orderId: string) {
  const db = createServiceClient()
  const { data } = await db.from("orders").select("*").eq("id", orderId).single()
  return data as Order | null
}

/** Order placed and in the queue: customer confirmation, plus the new-order alert to every agent. */
export async function notifyOrderPaid(orderId: string) {
  const order = await loadOrder(orderId)
  if (!order || !(await once(orderId, "paid"))) return
  const confirmation = orderConfirmationEmail(order, orderPageUrl(order))
  await Promise.all([
    sendEmail({ sender: "orders", to: order.customer_email, ...confirmation, idempotencyKey: `paid-${order.id}` }),
    notifyNewOrderToStaff(order),
  ])
}

/** Order placed, payment not confirmed yet: the order page link, in case the buyer closes the payment page. */
export async function notifyAwaitingPayment(orderId: string) {
  const order = await loadOrder(orderId)
  if (!order || !(await once(orderId, "placed"))) return
  const mail = paymentPendingEmail(order, orderPageUrl(order))
  await sendEmail({ sender: "orders", to: order.customer_email, ...mail, idempotencyKey: `placed-${order.id}` })
}

/** Underpaid, overpaid, or paid after cancelling: the owner decides. Once per order and kind. */
export async function notifyPaymentIssue(orderId: string, issue: PaymentIssue, event: PaymentEvent) {
  const order = await loadOrder(orderId)
  if (!order || !(await once(orderId, `payment-${issue}`))) return
  const to = await staffRecipients({ agents: false })
  if (!to.length) return
  const coin = event.payCurrency?.toUpperCase() ?? ""
  const detail: [string, string][] = [
    ["Expected", event.payAmount !== null ? `${event.payAmount} ${coin}` : "Unknown"],
    ["Received", event.actuallyPaid !== null ? `${event.actuallyPaid} ${coin}` : "Unknown"],
    ["Reached your wallet", event.receivedCents !== null ? formatPrice(event.receivedCents) : "Check NOWPayments"],
    ["Payment reference", event.providerPaymentId ?? "Unknown"],
  ]
  const mail = staffPaymentIssueEmail(order, issue, detail, absoluteUrl(`/admin/orders/${order.id}`))
  await Promise.all(to.map((address) => sendEmail({ sender: "orders", to: address, ...mail, idempotencyKey: `payment-${issue}-${order.id}-${address}` })))
}

/** A job entered the queue (paid order, or approved replacement). */
export async function notifyNewOrderToStaff(order: Order, { activation = false } = {}) {
  const to = await staffRecipients()
  if (!to.length) return
  const mail = staffNewOrderEmail(order, absoluteUrl("/agent"), { activation })
  const key = activation ? "activate" : "queued"
  // Separate sends so agents never see each other's addresses.
  await Promise.all(to.map((address) => sendEmail({ sender: "orders", to: address, ...mail, idempotencyKey: `${key}-${order.id}-${address}` })))
}

/** The customer says their SIM arrived: the same alert as a new order, once. */
export async function notifyActivationRequested(order: Order) {
  if (!(await once(order.id, "activation"))) return
  await notifyNewOrderToStaff(order, { activation: true })
}

/**
 * Delivered (eSIM QR codes inline), shipped (tracking), or a physical SIM's line now
 * active (phone number). Replacements email too.
 */
export async function notifyOrderDelivered(orderId: string) {
  const order = await loadOrder(orderId)
  const kind = order?.product_type === "physical" && order.status === "fulfilled" && order.phase === "activate" ? "activated" : "delivered"
  if (!order || !(await once(orderId, kind))) return
  const db = createServiceClient()
  const { data: rows } = await db.from("order_items").select("*").eq("order_id", orderId).order("seq")
  const items = (rows ?? []) as OrderItem[]
  // QR codes going out now are never sent again by notifyQrReady.
  if (order.product_type === "esim") {
    await Promise.all(items.filter((i) => i.qr_path).map((i) => once(orderId, `qr-${i.seq}`)))
  }
  if (order.channel === "dealer") return notifyDealerLine(order, kind)

  // A replacement is shown on the original order's page.
  let pageOrder: Pick<Order, "public_token"> = order
  if (order.replacement_of) {
    const original = await loadOrder(order.replacement_of)
    if (original) pageOrder = original
  }

  const attachments: EmailAttachment[] = []
  const delivered: DeliveredItem[] = []
  for (const item of items) {
    let qrCid: string | undefined
    if (order.product_type === "esim" && item.qr_path) {
      const { data: file } = await db.storage.from("esim-qr").download(item.qr_path)
      if (file) {
        qrCid = `qr-${item.seq}`
        attachments.push({
          filename: `esim-${order.number}-${item.seq}.${extension(file.type)}`,
          content: Buffer.from(await file.arrayBuffer()).toString("base64"),
          contentType: file.type || "image/png",
          contentId: qrCid,
        })
      }
    }
    delivered.push({
      seq: item.seq,
      phone_number: item.phone_number,
      iccid: item.iccid,
      tracking_number: item.tracking_number,
      plan_starts_on: item.plan_starts_on,
      plan_ends_on: item.plan_ends_on,
      qrCid,
    })
  }

  const mail = orderDeliveredEmail(order, delivered, orderPageUrl(pageOrder), { replacement: Boolean(order.replacement_of) })
  await sendEmail({ sender: "orders", to: order.customer_email, ...mail, attachments, idempotencyKey: `${kind}-${order.id}` })
}

/**
 * An eSIM delivered without its QR code got one later: the customer gets it by email (the
 * dealer gets a short note pointing to the portal). Once per SIM.
 */
export async function notifyQrReady(itemId: string) {
  const db = createServiceClient()
  const { data: row } = await db.from("order_items").select("*").eq("id", itemId).maybeSingle()
  const item = row as OrderItem | null
  if (!item?.qr_path || item.status !== "fulfilled") return
  const order = await loadOrder(item.order_id)
  if (!order || order.product_type !== "esim" || !(await once(order.id, `qr-${item.seq}`))) return

  if (order.channel === "dealer") {
    if (!order.batch_id) return
    const { data: batch } = await db.from("order_batches").select("id, number").eq("id", order.batch_id).single()
    if (!batch) return
    const mail = dealerQrReadyEmail(order, batch.number, item.seq, absoluteUrl(`/dealer/orders/${batch.id}`))
    await sendEmail({ sender: "orders", to: order.customer_email, ...mail, idempotencyKey: `qr-${item.id}` })
    return
  }

  const { data: file } = await db.storage.from("esim-qr").download(item.qr_path)
  if (!file) return
  let pageOrder: Pick<Order, "public_token"> = order
  if (order.replacement_of) {
    const original = await loadOrder(order.replacement_of)
    if (original) pageOrder = original
  }
  const qrCid = `qr-${item.seq}`
  const mail = qrReadyEmail(
    order,
    { seq: item.seq, phone_number: item.phone_number, iccid: item.iccid, tracking_number: null, plan_starts_on: item.plan_starts_on, plan_ends_on: item.plan_ends_on, qrCid },
    orderPageUrl(pageOrder)
  )
  await sendEmail({
    sender: "orders",
    to: order.customer_email,
    ...mail,
    attachments: [
      {
        filename: `esim-${order.number}-${item.seq}.${extension(file.type)}`,
        content: Buffer.from(await file.arrayBuffer()).toString("base64"),
        contentType: file.type || "image/png",
        contentId: qrCid,
      },
    ],
    idempotencyKey: `qr-${item.id}`,
  })
}

/** The contact button on a slow order page. Owner and every agent. */
export async function notifyCustomerMessage(order: Order, message: string) {
  const to = await staffRecipients()
  const mail = staffCustomerMessageEmail(order, message, absoluteUrl(`/admin/orders/${order.id}`))
  await Promise.all(to.map((address) => sendEmail({ sender: "orders", to: address, replyTo: order.customer_email, ...mail })))
}

export async function notifyNewTicket(order: Order, ticket: Ticket) {
  const to = await staffRecipients()
  const mail = staffNewTicketEmail(order, ticket, absoluteUrl(`/agent/tickets/${ticket.id}`))
  await Promise.all(to.map((address) => sendEmail({ sender: "orders", to: address, replyTo: order.customer_email, ...mail })))
}

export async function notifyTicketAnswered(ticket: Ticket) {
  const order = await loadOrder(ticket.order_id)
  if (!order) return
  // Dealers read answers in their portal, not on the customer order page.
  const url = order.channel === "dealer" ? absoluteUrl(`/dealer/tickets#t-${ticket.number}`) : orderPageUrl(order)
  const mail = ticketAnsweredEmail(order, ticket, url)
  await sendEmail({ sender: "orders", to: order.customer_email, ...mail })
}

function extension(type: string) {
  if (type === "image/jpeg") return "jpg"
  if (type === "image/webp") return "webp"
  return "png"
}

/** A dealer placed a batch: one email to the owner and each agent for the whole batch. */
export async function notifyNewBatchToStaff(batchId: string) {
  const db = createServiceClient()
  const { data: batch } = await db
    .from("order_batches")
    .select("id, number, dealer:dealers!inner(company), orders(number, kind, carrier_name, plan_name, product_type, days, quantity, addon_name)")
    .eq("id", batchId)
    .single()
  if (!batch) return
  const to = await staffRecipients()
  if (!to.length) return
  const dealer = batch.dealer as unknown as { company: string }
  const lines = (batch.orders as BatchEmailLine[]).sort((a, b) => a.number - b.number)
  const mail = staffNewBatchEmail({ number: batch.number, company: dealer.company }, lines, absoluteUrl("/agent"))
  await Promise.all(to.map((address) => sendEmail({ sender: "orders", to: address, ...mail, idempotencyKey: `batch-${batch.id}-${address}` })))
}

/**
 * A file with a line's QR codes was added after the line was delivered: the buyer is told
 * once per file. Before delivery, the delivered email covers it.
 */
export async function notifyDeliveryFile(orderId: string) {
  const order = await loadOrder(orderId)
  if (!order || order.status !== "fulfilled") return
  const db = createServiceClient()
  const { count } = await db.from("order_delivery_files").select("id", { count: "exact", head: true }).eq("order_id", orderId)
  if (!count || !(await once(orderId, `file-${count}`))) return
  if (order.channel === "dealer") {
    if (!order.batch_id) return
    const { data: batch } = await db.from("order_batches").select("id, number").eq("id", order.batch_id).single()
    if (!batch) return
    const mail = deliveryFileEmail(order, absoluteUrl(`/dealer/orders/${batch.id}`), batch.number)
    await sendEmail({ sender: "orders", to: order.customer_email, ...mail, idempotencyKey: `file-${count}-${order.id}` })
    return
  }
  const mail = deliveryFileEmail(order, orderPageUrl(order))
  await sendEmail({ sender: "orders", to: order.customer_email, ...mail, idempotencyKey: `file-${count}-${order.id}` })
}

/** Part of a bulk line went out: one short email per step, keyed by how many are done. */
export async function notifyPartialDelivery(orderId: string) {
  const order = await loadOrder(orderId)
  if (!order) return
  const db = createServiceClient()
  const { data: rows } = await db.from("order_items").select("status, activated_at").eq("order_id", orderId)
  const items = (rows ?? []) as Pick<OrderItem, "status" | "activated_at">[]
  const activating = order.product_type === "physical" && order.phase === "activate" && order.kind !== "activation"
  const done = items.filter((i) => (activating ? Boolean(i.activated_at) : i.status === "fulfilled")).length
  if (!done || !(await once(orderId, `partial-${order.phase}-${done}`))) return
  const shipped = order.product_type === "physical" && order.phase === "fulfil" && (order.kind === "line" || order.kind === "card_only")
  if (order.channel === "dealer") {
    if (!order.batch_id) return
    const { data: batch } = await db.from("order_batches").select("id, number").eq("id", order.batch_id).single()
    if (!batch) return
    const mail = partialDeliveryEmail(order, done, { url: absoluteUrl(`/dealer/orders/${batch.id}`), batchNumber: batch.number, shipped })
    await sendEmail({ sender: "orders", to: order.customer_email, ...mail, idempotencyKey: `partial-${order.phase}-${done}-${order.id}` })
    return
  }
  const mail = partialDeliveryEmail(order, done, { url: orderPageUrl(order), shipped })
  await sendEmail({ sender: "orders", to: order.customer_email, ...mail, idempotencyKey: `partial-${order.phase}-${done}-${order.id}` })
}

/**
 * Dealer lines: a short email per line pointing to the order in the portal, never the QR
 * codes themselves (a line can hold 500 SIMs).
 */
async function notifyDealerLine(order: Order, kind: string) {
  if (!order.batch_id) return
  const db = createServiceClient()
  const { data: batch } = await db.from("order_batches").select("id, number").eq("id", order.batch_id).single()
  if (!batch) return
  // A refill is never posted; a SIM card line is posted when it is "delivered" the first time.
  const event = (order.kind === "line" || order.kind === "card_only") && order.product_type === "physical" && kind === "delivered" ? "shipped" : "delivered"
  const mail = dealerLineEmail(order, batch.number, event, absoluteUrl(`/dealer/orders/${batch.id}`))
  await sendEmail({ sender: "orders", to: order.customer_email, ...mail, idempotencyKey: `dealer-${kind}-${order.id}` })
}

/** Tells a dealer their balance went up. */
export async function notifyDealerFunds(dealerId: string, amountCents: number, how: "topup" | "owner", note: string | null, key: string) {
  const db = createServiceClient()
  const { data: profile } = await db.from("profiles").select("email").eq("id", dealerId).maybeSingle()
  if (!profile?.email) return
  const mail = dealerFundsAddedEmail(amountCents, how, note, absoluteUrl("/dealer/wallet"))
  await sendEmail({ sender: "orders", to: profile.email, ...mail, idempotencyKey: key })
}

/** A dealer's crypto top-up is confirmed: the owner hears of every one. */
export async function notifyTopupToOwner(dealerId: string, amountCents: number, key: string) {
  const db = createServiceClient()
  const { data: dealer } = await db.from("dealers").select("company").eq("profile_id", dealerId).maybeSingle()
  const to = await ownerRecipients()
  if (!to.length) return
  const mail = staffTopupReceivedEmail(dealer?.company ?? "A dealer", amountCents, absoluteUrl(`/admin/dealers/${dealerId}`))
  await Promise.all(to.map((address) => sendEmail({ sender: "orders", to: address, ...mail, idempotencyKey: `${key}-${address}` })))
}

/** A top-up arrived short or long: the owner only. */
export async function notifyTopupIssue(
  payment: Pick<Payment, "id" | "dealer_id" | "price_cents">,
  issue: "underpaid" | "overpaid",
  event: PaymentEvent,
  addedCents: number | null
) {
  if (!payment.dealer_id) return
  const db = createServiceClient()
  const { data: dealer } = await db.from("dealers").select("company").eq("profile_id", payment.dealer_id).maybeSingle()
  const to = await staffRecipients({ agents: false })
  if (!to.length) return
  const coin = event.payCurrency?.toUpperCase() ?? ""
  const detail: [string, string][] = [
    ["Expected", event.payAmount !== null ? `${event.payAmount} ${coin}` : "Unknown"],
    ["Received", event.actuallyPaid !== null ? `${event.actuallyPaid} ${coin}` : "Unknown"],
    ["Reached your wallet", event.receivedCents !== null ? formatPrice(event.receivedCents) : "Check NOWPayments"],
    ["Payment reference", event.providerPaymentId ?? "Unknown"],
  ]
  const mail = staffTopupIssueEmail(dealer?.company ?? "A dealer", issue, payment.price_cents, detail, absoluteUrl(`/admin/dealers/${payment.dealer_id}`), addedCents)
  await Promise.all(to.map((address) => sendEmail({ sender: "orders", to: address, ...mail, idempotencyKey: `topup-${issue}-${payment.id}-${address}` })))
}
