import "server-only"

import { randomUUID } from "node:crypto"

import { createServiceClient } from "@/lib/supabase/service"

/**
 * The carrier's file for a whole eSIM line (a PDF or images with every eSIM's QR code),
 * delivered as one download. The browser uploads it straight to private storage on a signed
 * link (a PDF of 40 eSIMs is too big for a server request); the server checks what arrived and
 * records it. Callers check the user is staff first; these run with the service role.
 */

const BUCKET = "delivery-files"
const MAX_BYTES = 25 * 1024 * 1024
const URL_SECONDS = 60 * 60

export const DELIVERY_FILE_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
}

export type DeliveryFile = { id: string; order_id: string; file_name: string; url: string; created_at: string }

function cleanName(name: string, ext: string) {
  const base = name.replace(/[^\w.\- ]+/g, "").trim().slice(0, 120)
  return base || `qr-codes.${ext}`
}

/** Only an eSIM line can carry a file of QR codes. */
async function fileableOrder(orderId: string) {
  const { data } = await createServiceClient().from("orders").select("id, product_type, kind, status").eq("id", orderId).maybeSingle()
  if (!data || data.product_type !== "esim" || data.kind !== "line" || data.status === "cancelled") return null
  return data
}

export async function startDeliveryUpload(orderId: string, file: { type: string; size: number }) {
  const ext = DELIVERY_FILE_TYPES[file.type]
  if (!ext) return { ok: false as const, error: "Use a PDF, or a PNG, JPG or WebP image" }
  if (!(file.size > 0) || file.size > MAX_BYTES) return { ok: false as const, error: "The file is over 25 MB" }
  if (!(await fileableOrder(orderId))) return { ok: false as const, error: "Only an eSIM order can have a QR code file" }
  const path = `${orderId}/${randomUUID()}.${ext}`
  const { data, error } = await createServiceClient().storage.from(BUCKET).createSignedUploadUrl(path)
  if (error || !data) {
    console.error("[delivery-files] signed upload failed", error)
    return { ok: false as const, error: "The upload could not start. Try again." }
  }
  return { ok: true as const, path: data.path, token: data.token }
}

export async function finishDeliveryUpload(orderId: string, path: string, name: string, uploadedBy: string) {
  if (!path.startsWith(`${orderId}/`) || path.includes("..")) return { ok: false as const, error: "Unknown file" }
  const db = createServiceClient()
  const { data: info, error } = await db.storage.from(BUCKET).info(path)
  if (error || !info) return { ok: false as const, error: "The file did not arrive. Try again." }
  const type = info.contentType ?? ""
  const ext = DELIVERY_FILE_TYPES[type]
  if (!ext || !info.size || info.size > MAX_BYTES || !(await fileableOrder(orderId))) {
    await db.storage.from(BUCKET).remove([path])
    return { ok: false as const, error: "That file cannot be used. Use a PDF or an image up to 25 MB." }
  }
  const { error: insertError } = await db.from("order_delivery_files").insert({
    order_id: orderId,
    path,
    file_name: cleanName(name, ext),
    content_type: type,
    size_bytes: info.size,
    uploaded_by: uploadedBy,
  })
  if (insertError) {
    console.error("[delivery-files] insert failed", insertError)
    await db.storage.from(BUCKET).remove([path])
    return { ok: false as const, error: "The file did not save. Try again." }
  }
  return { ok: true as const }
}

/** Each order's files, with short-lived download links that keep the file's name. */
export async function listDeliveryFiles(orderIds: string[]): Promise<Map<string, DeliveryFile[]>> {
  const out = new Map<string, DeliveryFile[]>()
  if (!orderIds.length) return out
  const db = createServiceClient()
  const { data: rows } = await db
    .from("order_delivery_files")
    .select("id, order_id, path, file_name, created_at")
    .in("order_id", orderIds)
    .order("created_at")
  for (const r of rows ?? []) {
    const { data } = await db.storage.from(BUCKET).createSignedUrl(r.path, URL_SECONDS, { download: r.file_name })
    if (!data?.signedUrl) continue
    const list = out.get(r.order_id) ?? []
    list.push({ id: r.id, order_id: r.order_id, file_name: r.file_name, url: data.signedUrl, created_at: r.created_at })
    out.set(r.order_id, list)
  }
  return out
}

/** Orders that have a QR code file (for "QR to add" in the queue). */
export async function ordersWithDeliveryFile(orderIds: string[]): Promise<Set<string>> {
  if (!orderIds.length) return new Set()
  const { data } = await createServiceClient().from("order_delivery_files").select("order_id").in("order_id", orderIds)
  return new Set((data ?? []).map((r) => r.order_id as string))
}
