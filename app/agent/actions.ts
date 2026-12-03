"use server"

import { randomUUID } from "node:crypto"
import { after } from "next/server"
import { refresh } from "next/cache"
import { z } from "zod"

import type { ActionResult } from "@/lib/admin/result"
import { requireStaff } from "@/lib/auth"
import { isPhoneLike, tidyPhone } from "@/lib/format"
import { notifyDeliveryFile, notifyNewOrderToStaff, notifyOrderDelivered, notifyPartialDelivery, notifyQrReady, notifyTicketAnswered } from "@/lib/notify"
import { usToday } from "@/lib/plan-dates"
import { createClient } from "@/lib/supabase/server"
import { createServiceClient } from "@/lib/supabase/service"
import { finishTicketUpload, startTicketUpload, type UploadTicket } from "@/lib/ticket-files"
import { finishDeliveryUpload, startDeliveryUpload } from "@/lib/delivery-files"
import type { Order, Ticket, TicketStatus } from "@/lib/types"

/**
 * Every state change goes through a Postgres function that checks the caller's role
 * and the order's current state atomically; these actions only validate input, map
 * errors to plain words, and send the emails that follow.
 */

const id = z.uuid()

function fail(error: { message?: string } | null, fallback = "That did not work. Refresh and try again."): ActionResult {
  const msg = error?.message ?? ""
  if (/already claimed/.test(msg)) return { ok: false, error: "Another agent claimed this order first." }
  if (/claim the order first/.test(msg)) return { ok: false, error: "Claim the order first. It may have been released or reassigned." }
  if (/missing details on (\d+)/.test(msg)) {
    const n = msg.match(/missing details on (\d+)/)?.[1]
    return { ok: false, error: `${n} SIM${n === "1" ? " is" : "s are"} still missing a tracking number, ICCID or phone number.` }
  }
  if (/not allowed/.test(msg)) return { ok: false, error: "Your account cannot do that." }
  if (msg && !/violates|syntax|relation/.test(msg)) return { ok: false, error: msg.charAt(0).toUpperCase() + msg.slice(1) + "." }
  return { ok: false, error: fallback }
}

export async function claimOrder(orderId: string): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(orderId).success) return { ok: false, error: "Unknown order" }
  const supabase = await createClient()
  const { error } = await supabase.rpc("claim_order", { p_order_id: orderId })
  if (error) return fail(error)
  refresh()
  return { ok: true, message: "Claimed. It is yours." }
}

export async function releaseOrder(orderId: string): Promise<ActionResult> {
  await requireStaff()
  const supabase = await createClient()
  const { error } = await supabase.rpc("release_order", { p_order_id: orderId })
  if (error) return fail(error)
  refresh()
  return { ok: true, message: "Released back to the queue" }
}

export async function flagOrder(orderId: string, reason: string): Promise<ActionResult> {
  await requireStaff()
  const text = reason.trim()
  if (text.length < 5) return { ok: false, error: "Say what the problem is, for example: no lines for this plan right now." }
  const supabase = await createClient()
  const { error } = await supabase.rpc("flag_order", { p_order_id: orderId, p_reason: text.slice(0, 500) })
  if (error) return fail(error)
  refresh()
  return { ok: true, message: "Flagged for the owner" }
}

const QR_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }
const QR_MAX = 2 * 1024 * 1024

const itemSchema = z.object({
  phone_number: z
    .string()
    .trim()
    .max(30, "Too long")
    .refine((v) => v === "" || isPhoneLike(v), "Enter a phone number, for example +1 (212) 555-0100")
    .transform((v) => (v ? tidyPhone(v) : v)),
  iccid: z
    .string()
    .trim()
    .max(30, "Too long")
    .refine((v) => v === "" || /^[0-9A-Fa-f]{18,22}$/.test(v.replace(/\s/g, "")), "An ICCID is 18 to 22 digits"),
  tracking_number: z.string().trim().max(60, "Too long"),
})

/**
 * What the QR image says, as read in the browser (its LPA activation code). The same code on
 * another SIM of the order means the same eSIM twice: refused before anything is uploaded.
 */
async function checkQrText(orderId: string, itemId: string, formData: FormData): Promise<{ text: string | null } | { error: string }> {
  const text = String(formData.get("qr_text") ?? "").trim().slice(0, 500)
  if (!text) return { text: null }
  const { data: same } = await createServiceClient()
    .from("order_items")
    .select("seq")
    .eq("order_id", orderId)
    .eq("qr_text", text)
    .neq("id", itemId)
    .limit(1)
  if (same?.length) return { error: `This QR code is already on SIM ${same[0].seq} of this order. Each SIM needs its own.` }
  return { text }
}

async function recordQrText(itemId: string, text: string | null) {
  await createServiceClient().from("order_items").update({ qr_text: text }).eq("id", itemId)
}

/** Saves one SIM's details, uploading its QR image when one is attached. */
export async function saveItem(itemId: string, formData: FormData): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(itemId).success) return { ok: false, error: "Unknown SIM" }

  const parsed = itemSchema.safeParse({
    phone_number: formData.get("phone_number") ?? "",
    iccid: formData.get("iccid") ?? "",
    tracking_number: formData.get("tracking_number") ?? "",
  })
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {}
    for (const issue of parsed.error.issues) fieldErrors[String(issue.path[0])] ??= issue.message
    return { ok: false, error: "Check the highlighted fields", fieldErrors }
  }

  const supabase = await createClient()
  const { data: item } = await supabase.from("order_items").select("id, order_id").eq("id", itemId).maybeSingle()
  if (!item) return { ok: false, error: "Unknown SIM" }

  let qrPath = ""
  let qrText: string | null = null
  const file = formData.get("qr")
  if (file instanceof File && file.size > 0) {
    const checked = await checkQrText(item.order_id, item.id, formData)
    if ("error" in checked) return { ok: false, error: checked.error, fieldErrors: { qr: checked.error } }
    qrText = checked.text
    const ext = QR_TYPES[file.type]
    if (!ext) return { ok: false, error: "Use a PNG, JPG or WebP image", fieldErrors: { qr: "Use a PNG, JPG or WebP image" } }
    if (file.size > QR_MAX) return { ok: false, error: "The image is over 2 MB", fieldErrors: { qr: "The image is over 2 MB" } }
    qrPath = `${item.order_id}/${item.id}-${randomUUID().slice(0, 8)}.${ext}`
    const { error: uploadError } = await supabase.storage.from("esim-qr").upload(qrPath, file, { contentType: file.type })
    if (uploadError) {
      console.error("[agent] QR upload failed", uploadError)
      return { ok: false, error: "The QR image did not upload. Try again." }
    }
  }

  const { error } = await supabase.rpc("save_order_item", {
    p_item_id: itemId,
    p_phone_number: parsed.data.phone_number,
    p_iccid: parsed.data.iccid.replace(/\s/g, ""),
    p_qr_path: qrPath,
    p_tracking_number: parsed.data.tracking_number,
  })
  if (error) return fail(error)
  if (qrPath) await recordQrText(itemId, qrText)
  refresh()
  return { ok: true, message: qrPath ? "QR code saved" : "Saved" }
}

/**
 * A QR code for an eSIM that was delivered without one. The customer (or dealer) is
 * emailed it once. Agents add a missing QR; only the owner replaces one.
 */
export async function addItemQr(itemId: string, formData: FormData): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(itemId).success) return { ok: false, error: "Unknown SIM" }
  const file = formData.get("qr")
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Choose the QR image", fieldErrors: { qr: "Choose the QR image" } }
  const ext = QR_TYPES[file.type]
  if (!ext) return { ok: false, error: "Use a PNG, JPG or WebP image", fieldErrors: { qr: "Use a PNG, JPG or WebP image" } }
  if (file.size > QR_MAX) return { ok: false, error: "The image is over 2 MB", fieldErrors: { qr: "The image is over 2 MB" } }

  const supabase = await createClient()
  const { data: item } = await supabase.from("order_items").select("id, order_id").eq("id", itemId).maybeSingle()
  if (!item) return { ok: false, error: "Unknown SIM" }
  const checked = await checkQrText(item.order_id, item.id, formData)
  if ("error" in checked) return { ok: false, error: checked.error, fieldErrors: { qr: checked.error } }
  const path = `${item.order_id}/${item.id}-${randomUUID().slice(0, 8)}.${ext}`
  const { error: uploadError } = await supabase.storage.from("esim-qr").upload(path, file, { contentType: file.type })
  if (uploadError) {
    console.error("[agent] QR upload failed", uploadError)
    return { ok: false, error: "The QR image did not upload. Try again." }
  }
  const { error } = await supabase.rpc("add_item_qr", { p_item_id: itemId, p_qr_path: path })
  if (error) {
    await supabase.storage.from("esim-qr").remove([path])
    return fail(error)
  }
  await recordQrText(itemId, checked.text)
  after(() => notifyQrReady(itemId))
  refresh()
  return { ok: true, message: "QR code saved and sent" }
}

/**
 * Bulk QR upload: one image for one SIM, keeping what the SIM already has (phone number,
 * ICCID, tracking). The bulk panel calls this once per file and refreshes at the end.
 */
export async function saveItemQr(itemId: string, formData: FormData): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(itemId).success) return { ok: false, error: "Unknown SIM" }
  const file = formData.get("qr")
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "No image" }
  const ext = QR_TYPES[file.type]
  if (!ext) return { ok: false, error: "Use a PNG, JPG or WebP image" }
  if (file.size > QR_MAX) return { ok: false, error: "The image is over 2 MB" }

  const supabase = await createClient()
  const { data: item } = await supabase.from("order_items").select("id, order_id, phone_number, iccid, tracking_number").eq("id", itemId).maybeSingle()
  if (!item) return { ok: false, error: "Unknown SIM" }
  const checked = await checkQrText(item.order_id, item.id, formData)
  if ("error" in checked) return { ok: false, error: checked.error }

  const qrPath = `${item.order_id}/${item.id}-${randomUUID().slice(0, 8)}.${ext}`
  const { error: uploadError } = await supabase.storage.from("esim-qr").upload(qrPath, file, { contentType: file.type })
  if (uploadError) {
    console.error("[agent] bulk QR upload failed", uploadError)
    return { ok: false, error: "Did not upload. Try again." }
  }
  const { error } = await supabase.rpc("save_order_item", {
    p_item_id: item.id,
    p_phone_number: item.phone_number ?? "",
    p_iccid: item.iccid ?? "",
    p_qr_path: qrPath,
    p_tracking_number: item.tracking_number ?? "",
  })
  if (error) return fail(error)
  await recordQrText(item.id, checked.text)
  return { ok: true }
}

/**
 * One pasted line: a phone number, an ICCID (18 to 22 digits), or both. Fields may be
 * split by a comma, semicolon or tab; with none, an all-digit run of 18+ is the ICCID and
 * the rest is the phone number.
 */
function parseDetailsLine(line: string): { phone: string; iccid: string } | null {
  const parts = /[,;\t]/.test(line) ? line.split(/[,;\t]+/) : line.split(/\s+/)
  let iccid = ""
  const phoneParts: string[] = []
  for (const part of parts.map((p) => p.trim()).filter(Boolean)) {
    const digits = part.replace(/[\s()+.-]/g, "")
    if (/^\d{18,22}[Ff]?$/.test(digits) && !iccid) iccid = digits
    else phoneParts.push(part)
  }
  const phone = phoneParts.join(" ").trim()
  const phoneDigits = phone.replace(/\D/g, "")
  if (phone && (phoneDigits.length < 10 || phoneDigits.length > 15 || /[^\d\s()+.-]/.test(phone))) return null
  if (!phone && !iccid) return null
  return { phone, iccid }
}

/**
 * Paste phone numbers and ICCIDs for many SIMs at once: one line per SIM, in SIM order,
 * each with a phone number, an ICCID, or both (any order, separated by a comma, tab or
 * space). Lines map to the SIMs still being worked on, first line to the first SIM.
 */
export async function saveItemDetailsBulk(orderId: string, text: string): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(orderId).success) return { ok: false, error: "Unknown order" }
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length) return { ok: false, error: "Paste one line per SIM" }

  const parsed: { phone: string; iccid: string }[] = []
  for (const [i, line] of lines.entries()) {
    const row = parseDetailsLine(line)
    if (!row) return { ok: false, error: `Line ${i + 1} is not a phone number and ICCID: ${line.slice(0, 40)}` }
    parsed.push(row)
  }

  const supabase = await createClient()
  const { data: order } = await supabase.from("orders").select("phase, kind").eq("id", orderId).maybeSingle()
  if (!order) return { ok: false, error: "Unknown order" }
  // SIM cards sold without a plan have no number yet: only their ICCIDs belong here.
  if (order.kind === "card_only" && parsed.some((r) => r.phone)) {
    return { ok: false, error: "These SIM cards have no number yet. Paste the ICCIDs only, one per line." }
  }
  const { data: items } = await supabase
    .from("order_items")
    .select("id, seq, phone_number, iccid, tracking_number")
    .eq("order_id", orderId)
    .eq("status", order.phase === "activate" ? "fulfilled" : "pending")
    .order("seq")
  if (!items?.length) return { ok: false, error: "No SIMs are waiting for details" }
  if (parsed.length > items.length) return { ok: false, error: `You pasted ${parsed.length} lines for ${items.length} SIMs. Remove the extra lines.` }

  for (const [i, row] of parsed.entries()) {
    const item = items[i]
    const { error } = await supabase.rpc("save_order_item", {
      p_item_id: item.id,
      p_phone_number: (row.phone && tidyPhone(row.phone)) || item.phone_number || "",
      p_iccid: row.iccid || item.iccid || "",
      p_qr_path: "",
      p_tracking_number: item.tracking_number ?? "",
    })
    if (error) return fail(error)
  }
  refresh()
  return { ok: true, message: `Saved details for ${parsed.length} SIM${parsed.length === 1 ? "" : "s"}` }
}

/** Physical orders: one tracking number for every SIM in the parcel. */
export async function saveTracking(orderId: string, tracking: string): Promise<ActionResult> {
  await requireStaff()
  const value = tracking.trim()
  if (value.length < 8 || value.length > 60) return { ok: false, error: "Enter the full tracking number" }
  const supabase = await createClient()
  const { data: items } = await supabase
    .from("order_items")
    .select("id, phone_number, iccid")
    .eq("order_id", orderId)
    .eq("status", "pending")
  for (const item of items ?? []) {
    const { error } = await supabase.rpc("save_order_item", {
      p_item_id: item.id,
      p_phone_number: item.phone_number ?? "",
      p_iccid: item.iccid ?? "",
      p_qr_path: "",
      p_tracking_number: value,
    })
    if (error) return fail(error)
  }
  refresh()
  return { ok: true, message: "Tracking number saved" }
}

/** Mark complete: the customer gets their QR codes or tracking by email and on their page. */
export async function completeOrder(orderId: string): Promise<ActionResult> {
  await requireStaff()
  const supabase = await createClient()
  const { data, error } = await supabase.rpc("complete_order", { p_order_id: orderId })
  if (error) return fail(error)
  const order = data as Order
  after(() => notifyOrderDelivered(order.id))
  refresh()
  const message =
    order.product_type === "esim"
      ? "Delivered to the customer"
      : order.kind === "card_only" || order.status !== "fulfilled"
        ? "Marked shipped"
        : "Line active. The customer has the number."
  return { ok: true, message }
}

/**
 * A bulk line: delivers the SIMs that are ready now; the rest stay on the order to finish
 * later. The dealer is charged only for these SIMs and gets a short email with the count.
 */
export async function deliverReadyItems(orderId: string): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(orderId).success) return { ok: false, error: "Unknown order" }
  const supabase = await createClient()
  const { data, error } = await supabase.rpc("deliver_ready_items", { p_order_id: orderId })
  if (error) return fail(error)
  const count = Number(data)
  after(() => notifyPartialDelivery(orderId))
  refresh()
  return { ok: true, message: `${count} SIM${count === 1 ? "" : "s"} delivered. The rest stay here.` }
}

const answerSchema = z.object({
  status: z.enum(["open", "in_progress", "resolved"]),
  answer: z.string().trim().max(4000, "Keep it under 4,000 characters"),
})

/** One answer per ticket. The customer is emailed when the answer text changes. */
export async function answerTicket(ticketId: string, formData: FormData): Promise<ActionResult> {
  await requireStaff()
  const parsed = answerSchema.safeParse({ status: formData.get("status"), answer: formData.get("answer") ?? "" })
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message }

  const supabase = await createClient()
  const { data: before } = await supabase.from("tickets").select("answer").eq("id", ticketId).maybeSingle()
  const { data, error } = await supabase.rpc("answer_ticket", {
    p_ticket_id: ticketId,
    p_status: parsed.data.status as TicketStatus,
    p_answer: parsed.data.answer,
  })
  if (error) return fail(error)
  const ticket = data as Ticket
  const changed = Boolean(ticket.answer) && ticket.answer !== (before?.answer ?? null)
  if (changed) after(() => notifyTicketAnswered(ticket))
  refresh()
  return { ok: true, message: changed ? "Saved and emailed to the customer" : "Saved" }
}

/** Free replacement for one delivered SIM, straight into the queue (or held for approval). */
export async function issueReplacement(itemId: string, ticketId: string | null): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(itemId).success) return { ok: false, error: "Unknown SIM" }
  const supabase = await createClient()
  const { data, error } = await supabase.rpc("issue_replacement", { p_item_id: itemId, p_ticket_id: ticketId })
  if (error) return fail(error)
  const order = data as Order
  if (order.status === "queued") after(() => notifyNewOrderToStaff(order))
  refresh()
  return {
    ok: true,
    id: order.id,
    message: order.status === "queued" ? `Replacement MS-${order.number} is in the queue` : `Replacement MS-${order.number} is waiting for the owner's approval`,
  }
}

const planDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date")

/** The dates a refill gives, after the agent checks the carrier portal. */
export async function saveRefillDates(itemId: string, startsOn: string, endsOn: string): Promise<ActionResult> {
  await requireStaff()
  if (!id.safeParse(itemId).success) return { ok: false, error: "Unknown SIM" }
  if (!planDate.safeParse(startsOn).success || !planDate.safeParse(endsOn).success) return { ok: false, error: "Choose both dates" }
  if (endsOn < startsOn) return { ok: false, error: "The end date must be on or after the start date" }
  if (endsOn < usToday()) return { ok: false, error: "The end date is in the past. Choose dates from today on." }
  const supabase = await createClient()
  const { error } = await supabase.rpc("save_plan_dates", { p_item_id: itemId, p_starts_on: startsOn, p_ends_on: endsOn })
  if (error) return fail(error)
  refresh()
  return { ok: true, message: "Dates saved" }
}

/** Staff add a photo or video to a ticket while solving it. Step one: a signed upload link. */
export async function startStaffTicketFile(ticketId: string, file: { type: string; size: number }): Promise<UploadTicket> {
  await requireStaff()
  if (!id.safeParse(ticketId).success) return { ok: false, error: "Unknown ticket" }
  const supabase = await createClient()
  const { data: ticket } = await supabase.from("tickets").select("id").eq("id", ticketId).maybeSingle()
  if (!ticket) return { ok: false, error: "Unknown ticket" }
  return startTicketUpload(ticket.id, { type: String(file?.type ?? ""), size: Number(file?.size ?? 0) })
}

/** Step two: the file is in storage; check it and add it to the ticket. */
export async function finishStaffTicketFile(ticketId: string, path: string): Promise<ActionResult> {
  const me = await requireStaff()
  if (!id.safeParse(ticketId).success) return { ok: false, error: "Unknown ticket" }
  const done = await finishTicketUpload(ticketId, String(path ?? ""), { addedBy: "staff", uploadedBy: me.id })
  if (!done.ok) return done
  refresh()
  return { ok: true }
}

/**
 * The carrier's file with every eSIM's QR code for a line, uploaded once. Step one: a signed
 * upload link. Any staff member may add it, also after delivery (like a late QR code).
 */
export async function startDeliveryFile(orderId: string, file: { name: string; size: number }): Promise<UploadTicket> {
  await requireStaff()
  if (!id.safeParse(orderId).success) return { ok: false, error: "Unknown order" }
  return startDeliveryUpload(orderId, { name: String(file?.name ?? ""), size: Number(file?.size ?? 0) })
}

/** Step two: the file is in storage; record it, and tell the buyer if the line is already delivered. */
export async function finishDeliveryFile(orderId: string, path: string, name: string): Promise<ActionResult> {
  const me = await requireStaff()
  if (!id.safeParse(orderId).success) return { ok: false, error: "Unknown order" }
  const done = await finishDeliveryUpload(orderId, String(path ?? ""), String(name ?? ""), me.id)
  if (!done.ok) return done
  after(() => notifyDeliveryFile(orderId))
  refresh()
  return { ok: true, message: "File added" }
}
