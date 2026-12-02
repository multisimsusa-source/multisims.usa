import "server-only"

import { formatPlanDate, usToday as usTodayIso } from "@/lib/plan-dates"
import { formatDays, formatPrice, productTypeLabel, orderTitle } from "@/lib/format"
import { orderLabel, planStartLabel } from "@/lib/orders"
import { orderLines } from "@/lib/pricing"
import { site } from "@/lib/site"
import type { Order, OrderItem, Ticket } from "@/lib/types"

/**
 * Email content. Plain, table-based HTML with inline styles (email clients ignore
 * stylesheets), always paired with a text version. Customer wording never suggests a
 * person fills orders: statuses are only Processing, Delivered and Shipped.
 */

const plum = "#3a1039"
const copper = "#a3753f"
const ink = "#2b2230"
const muted = "#6b6170"
const line = "#e6e2ea"

type Rendered = { subject: string; text: string; html: string }

function esc(value: string | number | null | undefined) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function layout({ preheader, heading, body, cta }: { preheader: string; heading: string; body: string; cta?: { label: string; url: string } }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:#f6f5f8;color:${ink};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f5f8;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid ${line};border-radius:12px;">
<tr><td style="padding:22px 28px;border-bottom:1px solid ${line};">
<span style="font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:700;color:${plum};letter-spacing:1px;">MSU</span>
<span style="font-size:11px;font-weight:600;letter-spacing:2px;color:${copper};padding-left:8px;">MULTISIMS.USA</span>
</td></tr>
<tr><td style="padding:28px;">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:${ink};">${esc(heading)}</h1>
${body}
${cta ? `<p style="margin:28px 0 4px;"><a href="${esc(cta.url)}" style="display:inline-block;background:${plum};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:8px;">${esc(cta.label)}</a></p>` : ""}
</td></tr>
<tr><td style="padding:18px 28px;border-top:1px solid ${line};font-size:12px;line-height:1.6;color:${muted};">
${esc(site.name)} &middot; <a href="${esc(site.url)}" style="color:${muted};">${esc(site.domain)}</a>
</td></tr>
</table></td></tr></table></body></html>`
}

function p(text: string) {
  return `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;">${text}</p>`
}

function rows(pairs: [string, string][]) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 16px;border:1px solid ${line};border-radius:8px;">${pairs
    .map(
      ([k, v], i) =>
        `<tr><td style="padding:10px 14px;font-size:13px;color:${muted};${i ? `border-top:1px solid ${line};` : ""}">${esc(k)}</td><td align="right" style="padding:10px 14px;font-size:14px;${i ? `border-top:1px solid ${line};` : ""}">${esc(v)}</td></tr>`
    )
    .join("")}</table>`
}

function orderRows(order: Order): [string, string][] {
  const out: [string, string][] = [
    ["Order", orderLabel(order)],
    [order.kind === "service" ? "Service" : "Plan", `${orderTitle(order)}`],
    [
      "Product",
      order.kind === "service"
        ? "For a line you have"
        : order.kind === "refill"
          ? "Refill"
          : order.kind === "activation"
            ? "SIM card activation"
            : productTypeLabel[order.product_type],
    ],
    ["Quantity", String(order.quantity)],
  ]
  if (order.days !== null) out.splice(3, 0, ["Days", formatDays(order.days)])
  if (order.product_type === "physical" && order.plan_start) out.push(["Plan starts", planStartLabel(order)])
  if (order.total_cents > 0) {
    for (const l of orderLines(order)) out.push([l.label, formatPrice(l.cents)])
    out.push(["Total", formatPrice(order.total_cents)])
  } else if (order.addon_name) out.push([order.addon_name, "Included"])
  return out
}

function textRows(pairs: [string, string][]) {
  return pairs.map(([k, v]) => `${k}: ${v}`).join("\n")
}

// Customer ----------------------------------------------------------------------------

export function orderConfirmationEmail(order: Order, orderUrl: string): Rendered {
  const pairs = orderRows(order)
  const eta =
    order.kind === "service"
      ? order.service_code === "esim_qr"
        ? "Your QR code will appear on your order page and arrive by email as soon as it is ready."
        : "We email you your new number as soon as it is ready. Your plan and its days stay the same."
      : order.kind === "refill"
      ? "We email you as soon as the days are on your number, with the new dates. If your plan is still running, they start the day after it ends."
      : order.kind === "activation"
        ? "We email you your phone number and plan dates as soon as the line is active."
        : order.kind === "card_only"
          ? "We will email you the tracking number as soon as your SIM cards ship. They come without a plan."
          : order.product_type === "esim"
            ? "Your eSIM QR code will appear on your order page and arrive by email as soon as it is ready."
            : "We will email you the tracking number as soon as your SIM card ships."
  return {
    subject: `Order ${orderLabel(order)} confirmed`,
    text: `Hi ${order.customer_name},\n\nThanks, we have your order and it is processing.\n\n${textRows(pairs)}\n\n${eta}\n\nYour private order page: ${orderUrl}\n\nKeep this link to yourself: anyone with it can see your order.`,
    html: layout({
      preheader: `Order ${orderLabel(order)} is processing.`,
      heading: "Order confirmed",
      body:
        p(`Hi ${esc(order.customer_name)}, thanks for your order. It is processing now.`) +
        rows(pairs) +
        p(esc(eta)) +
        p(`<span style="color:${muted};font-size:13px;">Keep your order link to yourself: anyone with it can see your order.</span>`),
      cta: { label: "View your order", url: orderUrl },
    }),
  }
}

/** Sent when an order is placed but not yet paid, so the buyer can always get back to it. */
export function paymentPendingEmail(order: Order, orderUrl: string): Rendered {
  const pairs = orderRows(order)
  return {
    subject: `Order ${orderLabel(order)}: finish your payment`,
    text: `Hi ${order.customer_name},\n\nWe have your order. It starts as soon as your crypto payment is confirmed.\n\nSend the exact amount the payment page shows. It includes the network fee for your coin, so it is more than your order total.\n\n${textRows(pairs)}\n\nIf you closed the payment page, open your order page to pay: ${orderUrl}\n\nKeep this link to yourself: anyone with it can see your order.`,
    html: layout({
      preheader: `Order ${orderLabel(order)} starts once your payment is confirmed.`,
      heading: "Finish your payment",
      body:
        p(`Hi ${esc(order.customer_name)}, we have your order. It starts as soon as your crypto payment is confirmed.`) +
        rows(pairs) +
        p("Send the exact amount the payment page shows. It includes the network fee for your coin, so it is more than your order total.") +
        p("If you closed the payment page, open your order page to pay. If you have already paid, there is nothing more to do: we email you once the payment is confirmed.") +
        p(`<span style="color:${muted};font-size:13px;">Keep your order link to yourself: anyone with it can see your order.</span>`),
      cta: { label: "Open your order page", url: orderUrl },
    }),
  }
}

export type DeliveredItem = Pick<OrderItem, "seq" | "phone_number" | "iccid" | "tracking_number" | "plan_starts_on" | "plan_ends_on"> & { qrCid?: string }

export function orderDeliveredEmail(order: Order, items: DeliveredItem[], orderUrl: string, opts: { replacement?: boolean } = {}): Rendered {
  // A refill or a card's activation adds days to a line: no QR, nothing posted.
  const refill = order.kind === "refill"
  const activation = order.kind === "activation"
  const esim = order.product_type === "esim" && !refill && !activation
  // A service on a line they have: a QR code (an eSIM, as above), or a new number.
  const qrService = order.kind === "service" && order.service_code === "esim_qr"
  const numberChange = order.kind === "service" && order.service_code === "number_change"
  // Physical SIMs get two emails: shipped (tracking), then active (phone number).
  const active = !esim && order.status === "fulfilled" && (order.phase === "activate" || refill || activation || numberChange)
  const heading = qrService
    ? items.length > 1
      ? "Your eSIM QR codes are ready"
      : "Your eSIM QR code is ready"
    : numberChange
    ? items.length > 1
      ? "Your new numbers are ready"
      : "Your new number is ready"
    : refill
    ? "Your refill is on"
    : activation
      ? "Your SIM card is active"
      : active
    ? opts.replacement
      ? "Your replacement SIM card is active"
      : items.length > 1
        ? "Your SIM cards are active"
        : "Your SIM card is active"
    : opts.replacement
      ? esim
        ? "Your replacement eSIM is ready"
        : "Your replacement SIM card has shipped"
      : esim
        ? items.length > 1
          ? "Your eSIMs are ready"
          : "Your eSIM is ready"
        : "Your SIM card has shipped"
  // Only a delivered website order (not a posted card, not a replacement) is rated.
  const rateable = order.status === "fulfilled" && order.channel === "website" && !opts.replacement
  const shippedNext = order.kind === "card_only"
    ? "It comes without a plan, so no days are running. Choose a plan and activate it whenever you need the line."
    : order.plan_start === "on_date" && order.activate_on
      ? `Your line starts ${planStartLabel(order).replace(/^On /, "on ")}, and we email you its phone number then.`
      : "When it arrives, open your order page and press \"My SIM has arrived, activate it\". Your plan days start from then."

  const itemBlocks = items.map((item) => {
    const pairs: [string, string][] = []
    if (item.phone_number) pairs.push(["Phone number", item.phone_number])
    if (item.iccid) pairs.push(["ICCID", item.iccid])
    if (item.tracking_number && !active) pairs.push(["Tracking number", item.tracking_number])
    if (item.plan_starts_on && item.plan_starts_on > usTodayIso()) pairs.push(["Plan starts", formatPlanDate(item.plan_starts_on)])
    if (item.plan_ends_on) pairs.push(["Active until", formatPlanDate(item.plan_ends_on)])
    const title = items.length > 1 ? `${esim ? "eSIM" : "SIM"} ${item.seq}` : ""
    return { title, pairs, qrCid: item.qrCid }
  })

  // An eSIM's QR code can follow after delivery: it is then emailed on its own.
  const anyQr = itemBlocks.some((b) => b.qrCid)
  const qrToCome = esim && itemBlocks.some((b) => !b.qrCid)
  const install = numberChange
    ? "Restart your phone so it picks up the new number. Your plan and its days stay the same."
    : refill
    ? "Nothing to do on your phone: the days are added to the same SIM and number. If your plan was still running, the new days start the day after it ends."
    : esim
    ? anyQr
      ? `${ESIM_INSTALL}${qrToCome ? " QR codes still to come are emailed to you as soon as they are ready." : ""}`
      : "Your line is set up. Your QR code is on its way: we email it to you as soon as it is ready, and it shows on your order page."
    : active
      ? "Insert the SIM, restart your phone, and turn on the line. Your plan days count from today."
      : `Tracking can take a few hours to show movement after the label is created. ${shippedNext}`

  const html = layout({
    preheader: esim ? (anyQr ? "Scan the QR code to install your line." : "Your QR code follows by email.") : active ? "Your phone number is inside." : "Your tracking number is inside.",
    heading,
    body:
      p(`Hi ${esc(order.customer_name)}, order ${esc(orderLabel(order))} is ${refill || numberChange ? "done" : esim ? "delivered" : active ? "active" : "on its way"}.`) +
      itemBlocks
        .map(
          (b) =>
            `${b.title ? `<p style="margin:18px 0 6px;font-size:13px;font-weight:600;color:${muted};text-transform:uppercase;letter-spacing:1px;">${esc(b.title)}</p>` : ""}` +
            (b.qrCid
              ? qrImage(b.qrCid, b.title)
              : esim
                ? `<p style="margin:8px 0;color:${muted};font-size:14px;">QR code on its way. We email it as soon as it is ready.</p>`
                : "") +
            (b.pairs.length ? rows(b.pairs) : "")
        )
        .join("") +
      p(esc(install)) +
      (rateable ? p(`How was it? <a href="${esc(`${orderUrl}#rate`)}" style="color:${plum};">Rate your order</a>, it takes a few seconds.`) : "") +
      p(`<span style="color:${muted};font-size:13px;">Something not working? Open your order page and use the support form. Never share your QR code: anyone who scans it can install your line.</span>`),
    cta: { label: "Open your order page", url: orderUrl },
  })

  const text = [
    `Hi ${order.customer_name},`,
    "",
    `${heading}. Order ${orderLabel(order)}.`,
    "",
    ...itemBlocks.flatMap((b) => [b.title, textRows(b.pairs), esim ? (b.qrCid ? "QR code: attached, and on your order page." : "QR code: on its way, we email it as soon as it is ready.") : "", ""].filter(Boolean)),
    install,
    "",
    ...(rateable ? [`How was it? Rate your order: ${orderUrl}#rate`, ""] : []),
    `Your order page: ${orderUrl}`,
  ].join("\n")

  return { subject: `${heading} (${orderLabel(order)})`, text, html }
}

const ESIM_INSTALL =
  "To install: on your phone open Settings, then Cellular (iPhone) or Connections (Android), choose Add eSIM, and scan the QR code. Install it while you have Wi-Fi, and keep the line switched off until you land in the US if your plan starts on first use."

function qrImage(cid: string, title: string) {
  return `<p style="margin:8px 0;"><img src="cid:${esc(cid)}" alt="eSIM QR code${title ? ` for ${esc(title)}` : ""}" width="220" height="220" style="display:block;width:220px;height:220px;border:1px solid ${line};border-radius:8px;"></p>`
}

/** An eSIM delivered before its QR code: the QR, once it is ready. */
export function qrReadyEmail(order: Order, item: DeliveredItem, orderUrl: string): Rendered {
  const title = order.quantity > 1 ? `eSIM ${item.seq}` : ""
  const heading = title ? `Your QR code for ${title} is ready` : "Your eSIM QR code is ready"
  const pairs: [string, string][] = []
  if (item.phone_number) pairs.push(["Phone number", item.phone_number])
  if (item.iccid) pairs.push(["ICCID", item.iccid])
  if (item.plan_ends_on) pairs.push(["Active until", formatPlanDate(item.plan_ends_on)])
  const html = layout({
    preheader: "Scan the QR code to install your line.",
    heading,
    body:
      p(`Hi ${esc(order.customer_name)}, here is the QR code for order ${esc(orderLabel(order))}.`) +
      (item.qrCid ? qrImage(item.qrCid, title) : "") +
      (pairs.length ? rows(pairs) : "") +
      p(esc(ESIM_INSTALL)) +
      p(`<span style="color:${muted};font-size:13px;">Never share your QR code: anyone who scans it can install your line.</span>`),
    cta: { label: "Open your order page", url: orderUrl },
  })
  const text = [
    `Hi ${order.customer_name},`,
    "",
    `${heading}. Order ${orderLabel(order)}.`,
    "",
    textRows(pairs),
    "QR code: attached, and on your order page.",
    "",
    ESIM_INSTALL,
    "",
    `Your order page: ${orderUrl}`,
  ].join("\n")
  return { subject: `${heading} (${orderLabel(order)})`, text, html }
}

/** A dealer's eSIM delivered before its QR code: the QR is now on the order page. */
export function dealerQrReadyEmail(order: Order, batchNumber: number, seq: number, portalUrl: string): Rendered {
  const lead = `The QR code for SIM ${seq} of ${order.quantity} x ${orderTitle(order)} is ready on your order page.`
  return {
    subject: `B-${batchNumber}: QR code ready (${orderLabel(order)}, SIM ${seq})`,
    text: `${lead}\n\nOpen your order: ${portalUrl}`,
    html: layout({ preheader: lead, heading: "QR code ready", body: p(esc(lead)), cta: { label: "Open your order", url: portalUrl } }),
  }
}

export function ticketAnsweredEmail(order: Order, ticket: Ticket, orderUrl: string): Rendered {
  const status = ticket.status === "resolved" ? "Resolved" : ticket.status === "in_progress" ? "In progress" : "Open"
  return {
    subject: `Update on your support request #${ticket.number}`,
    text: `Hi ${order.customer_name},\n\nThere is an update on your support request #${ticket.number} for order ${orderLabel(order)}.\n\nStatus: ${status}\n\n${ticket.answer ?? ""}\n\nYour order page: ${orderUrl}`,
    html: layout({
      preheader: `Support request #${ticket.number}: ${status}`,
      heading: "Update on your support request",
      body:
        rows([
          ["Request", `#${ticket.number}`],
          ["Order", orderLabel(order)],
          ["Status", status],
        ]) + (ticket.answer ? p(esc(ticket.answer).replace(/\n/g, "<br>")) : ""),
      cta: { label: "Open your order page", url: orderUrl },
    }),
  }
}

// Staff ---------------------------------------------------------------------------------

export function staffNewOrderEmail(order: Order, workUrl: string, { activation = false } = {}): Rendered {
  const pairs = orderRows(order)
  if (order.area_code) pairs.push(["Area code", order.area_code])
  if (order.zip_code) pairs.push(["ZIP", order.zip_code])
  const what = activation
    ? "Activate"
    : order.kind === "refill"
      ? "Refill"
      : order.kind === "activation"
        ? "Activate SIM"
        : order.replacement_of
          ? "Replacement"
          : "New order"
  const heading = activation ? "SIM arrived, ready to activate" : `${what} waiting`
  const lead = activation ? "The customer has their SIM. Start the line and add its phone number." : `${what} waiting in the queue.`
  return {
    subject: `${what} ${orderLabel(order)}: ${order.quantity} x ${orderTitle(order)}`,
    text: `${lead}\n\n${textRows(pairs)}\n\nClaim it: ${workUrl}`,
    html: layout({
      preheader: `${order.quantity} x ${orderTitle(order)}${order.days !== null ? `, ${formatDays(order.days)}` : ""}`,
      heading,
      body: (activation ? p(esc(lead)) : "") + rows(pairs),
      cta: { label: "Open the queue", url: workUrl },
    }),
  }
}

export function staffCustomerMessageEmail(order: Order, message: string, adminUrl: string): Rendered {
  return {
    subject: `Customer waiting on ${orderLabel(order)}`,
    text: `${order.customer_name} <${order.customer_email}> sent a message from the order page.\n\nOrder status: ${order.status}\n\n${message}\n\nOpen the order: ${adminUrl}`,
    html: layout({
      preheader: message.slice(0, 120),
      heading: `Customer waiting on ${orderLabel(order)}`,
      body:
        rows([
          ["Customer", `${order.customer_name} (${order.customer_email})`],
          ["Phone", order.customer_phone],
          ["Status", order.status.replace("_", " ")],
        ]) + p(esc(message).replace(/\n/g, "<br>")),
      cta: { label: "Open the order", url: adminUrl },
    }),
  }
}

export function staffNewTicketEmail(order: Order, ticket: Ticket, url: string): Rendered {
  return {
    subject: `Ticket #${ticket.number} (${ticket.severity}): ${ticket.type_name}, ${orderLabel(order)}`,
    text: `New support ticket.\n\nType: ${ticket.type_name}\nSeverity: ${ticket.severity}\nOrder: ${orderLabel(order)}\nCustomer: ${order.customer_name} <${order.customer_email}>\n\n${ticket.description}\n\nOpen it: ${url}`,
    html: layout({
      preheader: ticket.description.slice(0, 120),
      heading: `New ticket #${ticket.number}`,
      body:
        rows([
          ["Type", ticket.type_name],
          ["Severity", ticket.severity],
          ["Order", orderLabel(order)],
          ["Customer", `${order.customer_name} (${order.customer_email})`],
        ]) + p(esc(ticket.description).replace(/\n/g, "<br>")),
      cta: { label: "Open the ticket", url },
    }),
  }
}

export type PaymentIssue = "underpaid" | "overpaid" | "paid_after_cancel"

const issueText: Record<PaymentIssue, { heading: string; body: string }> = {
  underpaid: {
    heading: "Underpaid",
    body: "The customer sent less than the order total, so the order is not in the queue. Contact the customer about the difference, then use Mark as paid on the order, or cancel it and refund what arrived.",
  },
  overpaid: {
    heading: "Overpaid",
    body: "The customer sent more than the order total. The order is in the queue as normal. Refund the difference from your wallet if the customer asks.",
  },
  paid_after_cancel: {
    heading: "Paid after cancelling",
    body: "A payment completed on an order that was already cancelled. The money is in your wallet but the order is not in the queue. Refund it, or contact the customer.",
  },
}

export function staffPaymentIssueEmail(order: Order, issue: PaymentIssue, detail: [string, string][], adminUrl: string): Rendered {
  const { heading, body } = issueText[issue]
  const pairs: [string, string][] = [
    ["Order", orderLabel(order)],
    ["Customer", `${order.customer_name} (${order.customer_email})`],
    ["Order total", formatPrice(order.total_cents)],
    ...detail,
  ]
  return {
    subject: `${heading}: ${orderLabel(order)}`,
    text: `${heading}: ${orderLabel(order)}\n\n${body}\n\n${textRows(pairs)}\n\nOpen the order: ${adminUrl}`,
    html: layout({
      preheader: body.slice(0, 120),
      heading: `${heading}: ${orderLabel(order)}`,
      body: p(esc(body)) + rows(pairs),
      cta: { label: "Open the order", url: adminUrl },
    }),
  }
}

export function agentWelcomeEmail(name: string, loginUrl: string): Rendered {
  return {
    subject: "Your MultiSims USA agent login",
    text: `Hi ${name},\n\nAn agent login was created for you. Sign in at ${loginUrl} with this email address and the password the owner gave you.\n\nAt the start of each shift, switch on "Enable sound" in the portal so new orders ring.`,
    html: layout({
      preheader: "Sign in to the agent portal.",
      heading: "Your agent login is ready",
      body:
        p(`Hi ${esc(name)}, an agent login was created for you. Sign in with this email address and the password the owner gave you.`) +
        p(`At the start of each shift, switch on <strong>Enable sound</strong> in the portal so new orders ring.`),
      cta: { label: "Sign in", url: loginUrl },
    }),
  }
}

export function dealerWelcomeEmail(name: string, company: string, loginUrl: string): Rendered {
  return {
    subject: "Your MultiSims USA dealer login",
    text: `Hi ${name},\n\nA dealer account was opened for ${company}. Sign in at ${loginUrl} with this email address and the password the MultiSims USA team gave you.\n\nIn the dealer portal you can order eSIMs and SIM cards in bulk at your prices, top up your balance and see every line you have bought.`,
    html: layout({
      preheader: "Sign in to the dealer portal.",
      heading: "Your dealer account is ready",
      body:
        p(`Hi ${esc(name)}, a dealer account was opened for <strong>${esc(company)}</strong>. Sign in with this email address and the password the MultiSims USA team gave you.`) +
        p(`In the dealer portal you can order eSIMs and SIM cards in bulk at your prices, top up your balance and see every line you have bought.`),
      cta: { label: "Sign in", url: loginUrl },
    }),
  }
}

// Dealers --------------------------------------------------------------------------------

export type BatchEmailLine = Pick<Order, "number" | "kind" | "carrier_name" | "plan_name" | "product_type" | "days" | "quantity" | "addon_name">

function batchRows(lines: BatchEmailLine[]): [string, string][] {
  return lines.map((l) => [
    `${orderLabel(l)} ${orderTitle(l)}`,
    l.kind === "service"
      ? `${l.quantity} ${l.quantity === 1 ? "number" : "numbers"}`
      : `${l.quantity} x ${productTypeLabel[l.product_type]}${l.days !== null ? `, ${formatDays(l.days)}` : ""}${l.addon_name ? `, ${l.addon_name}` : ""}`,
  ])
}

/** A dealer placed a bulk order: one alert for the whole batch, however many lines. */
export function staffNewBatchEmail(batch: { number: number; company: string }, lines: BatchEmailLine[], workUrl: string): Rendered {
  const sims = lines.reduce((n, l) => n + l.quantity, 0)
  const pairs = batchRows(lines)
  // A dealer refill adds days to numbers they already have.
  const refill = lines.length > 0 && lines.every((l) => l.kind === "refill")
  // A service request: a QR code or a new number on numbers they already have.
  const service = lines.length > 0 && lines.every((l) => l.kind === "service")
  const unit = refill || service ? "numbers" : "SIMs"
  const lead = service
    ? `${batch.company} asked for ${lines.map((l) => `${l.carrier_name} ${l.plan_name}`).join(", ")} on ${sims} ${sims === 1 ? "number" : "numbers"}. It is in the queue.`
    : refill
    ? `${batch.company} placed a refill: ${sims} ${unit} on ${lines.length} ${lines.length === 1 ? "line" : "lines"}. Each line is its own order in the queue.`
    : `${batch.company} placed a bulk order: ${sims} SIMs on ${lines.length} ${lines.length === 1 ? "line" : "lines"}. Each line is its own order in the queue.`
  return {
    subject: `Dealer ${service ? "service request" : refill ? "refill" : "order"} B-${batch.number}: ${sims} ${unit} from ${batch.company}`,
    text: `${lead}\n\n${textRows(pairs)}\n\nOpen the queue: ${workUrl}`,
    html: layout({
      preheader: `${sims} ${unit} from ${batch.company}`,
      heading: service ? "Dealer service request waiting" : refill ? "Dealer refill waiting" : "Dealer order waiting",
      body: p(esc(lead)) + rows(pairs),
      cta: { label: "Open the queue", url: workUrl },
    }),
  }
}

/** One line of a dealer's bulk order is ready (eSIMs, activated SIM cards) or posted. */
export function dealerLineEmail(order: Order, batchNumber: number, event: "delivered" | "shipped", portalUrl: string): Rendered {
  const what = `${order.quantity} x ${orderTitle(order)}${order.days !== null ? `, ${formatDays(order.days)}` : ""}`
  const refill = order.kind === "refill"
  const qr = order.kind === "service" && order.service_code === "esim_qr"
  const numberChange = order.kind === "service" && order.service_code === "number_change"
  const heading = qr
    ? "QR codes ready"
    : numberChange
    ? "New numbers ready"
    : refill
    ? "Numbers refilled"
    : event === "shipped"
      ? "SIM cards shipped"
      : order.product_type === "esim"
        ? "eSIMs ready"
        : "Lines active"
  const lead = qr
    ? `The QR codes for ${what} are ready. They are on your order page; your customers scan them to install the line as an eSIM.`
    : numberChange
    ? `The number change for ${what} is done. Each line's new number is on your order page.`
    : refill
    ? `The refill of ${what} is done. The new dates for each number are on your order page.`
    : event === "shipped"
      ? order.kind === "card_only"
        ? `The SIM cards for ${what} are in the post. The tracking number is on your order page. They come without a plan.`
        : `The SIM cards for ${what} are in the post. The tracking number is on your order page. Press "The cards arrived" there once you have them, and the lines start.`
      : order.product_type === "esim"
        ? `The eSIMs for ${what} are ready. Their QR codes are on your order page; any still to come are emailed to you as soon as they are ready.`
        : `The lines for ${what} are active. Their phone numbers are on your order page.`
  return {
    subject: `B-${batchNumber}: ${heading} (${orderLabel(order)})`,
    text: `${lead}\n\nOpen your order: ${portalUrl}`,
    html: layout({
      preheader: what,
      heading,
      body: p(esc(lead)),
      cta: { label: "Open your order", url: portalUrl },
    }),
  }
}

/**
 * Part of a bulk line is ready; the rest follow on the same order. For a dealer (portal link)
 * or a website customer (their order page).
 */
export function partialDeliveryEmail(
  order: Order,
  done: number,
  opts: { url: string; batchNumber?: number; shipped: boolean }
): Rendered {
  const total = order.quantity
  const unit = order.product_type === "esim" && order.kind !== "activation" ? "eSIM" : "SIM"
  const what = `${orderTitle(order)}${order.days !== null ? `, ${formatDays(order.days)}` : ""}`
  const heading = opts.shipped ? `${done} of ${total} SIM cards shipped` : `${done} of ${total} ${unit}s ready`
  const lead = opts.shipped
    ? `${done} of the ${total} SIM cards for ${what} are in the post. The tracking number is on your order page. The rest follow on the same order.`
    : `${done} of the ${total} ${unit}s for ${what} are ready. Their details are on your order page. The rest follow on the same order, and we email you again when they are ready.`
  const label = opts.batchNumber ? `B-${opts.batchNumber}: ` : ""
  return {
    subject: `${label}${heading} (${orderLabel(order)})`,
    text: `${lead}\n\nOpen your order: ${opts.url}`,
    html: layout({
      preheader: what,
      heading,
      body: p(esc(lead)),
      cta: { label: "Open your order", url: opts.url },
    }),
  }
}

/**
 * The file with every eSIM's QR code for a line, added after the line was delivered. A link
 * to the order page, where it downloads: never the file itself by email.
 */
export function deliveryFileEmail(order: Order, url: string, batchNumber?: number): Rendered {
  const what = `${order.quantity} x ${orderTitle(order)}${order.days !== null ? `, ${formatDays(order.days)}` : ""}`
  const heading = order.quantity > 1 ? "Your QR codes are ready" : "Your QR code is ready"
  const lead = `The file with the QR ${order.quantity > 1 ? "codes" : "code"} for ${what} is on your order page. Download it there and scan each QR code with the phone it is for. Keep it private: anyone who scans a QR code can install that line.`
  return {
    subject: `${batchNumber ? `B-${batchNumber}: ` : ""}${heading} (${orderLabel(order)})`,
    text: `${lead}\n\nOpen your order: ${url}`,
    html: layout({ preheader: what, heading, body: p(esc(lead)), cta: { label: "Open your order", url } }),
  }
}

/** A dealer's balance went up: their crypto top-up confirmed, or the owner added funds. */
export function dealerFundsAddedEmail(amountCents: number, how: "topup" | "owner", note: string | null, walletUrl: string): Rendered {
  const heading = how === "topup" ? "Top-up received" : "Funds added"
  const lead =
    how === "topup"
      ? note
        ? `${formatPrice(amountCents)} from your crypto top-up is on your balance. ${note.replace(/\.?$/, ".")}${note.startsWith("Short") ? " Next time, send the exact amount shown on the payment page." : ""}`
        : `Your crypto top-up of ${formatPrice(amountCents)} is confirmed and on your balance.`
      : `${formatPrice(amountCents)} was added to your balance.${note ? ` Note: ${note}` : ""}`
  return {
    subject: `${heading}: ${formatPrice(amountCents)}`,
    text: `${lead}\n\nYour wallet: ${walletUrl}`,
    html: layout({ preheader: lead, heading, body: p(esc(lead)), cta: { label: "Open your wallet", url: walletUrl } }),
  }
}

/** A dealer top-up arrived short or long. The owner decides; short ones are not credited. */
/** A dealer's crypto top-up reached their balance: a short note to the owner. */
export function staffTopupReceivedEmail(company: string, amountCents: number, adminUrl: string): Rendered {
  const lead = `${company} topped up ${formatPrice(amountCents)} in crypto. It is on their balance.`
  return {
    subject: `Top-up received: ${company}, ${formatPrice(amountCents)}`,
    text: `${lead}\n\nOpen the dealer: ${adminUrl}`,
    html: layout({ preheader: lead, heading: "Top-up received", body: p(esc(lead)), cta: { label: "Open the dealer", url: adminUrl } }),
  }
}

export function staffTopupIssueEmail(
  company: string,
  issue: "underpaid" | "overpaid",
  invoiceCents: number,
  detail: [string, string][],
  adminUrl: string,
  addedCents: number | null = null
): Rendered {
  const heading = issue === "underpaid" ? "Top-up underpaid" : "Top-up overpaid"
  const body =
    issue === "underpaid"
      ? addedCents
        ? `${company} sent less than their ${formatPrice(invoiceCents)} top-up. ${formatPrice(addedCents)} reached your wallet after the payment partner's fees, and we added that to their balance. Nothing else to do unless you want to add more.`
        : `${company} sent less than their ${formatPrice(invoiceCents)} top-up, so nothing was added to their balance. Check what reached your wallet in NOWPayments (Outcome price) and use Add funds on their page for that amount.`
      : `${company} sent more than their ${formatPrice(invoiceCents)} top-up. ${formatPrice(invoiceCents)} was added to their balance. Add the difference with Add funds if you want to keep it as credit.`
  const pairs: [string, string][] = [["Dealer", company], ["Top-up", formatPrice(invoiceCents)], ...detail]
  return {
    subject: `${heading}: ${company}`,
    text: `${body}\n\n${textRows(pairs)}\n\nOpen the dealer: ${adminUrl}`,
    html: layout({ preheader: body.slice(0, 120), heading, body: p(esc(body)) + rows(pairs), cta: { label: "Open the dealer", url: adminUrl } }),
  }
}
