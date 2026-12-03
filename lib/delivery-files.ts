import "server-only"

import { randomUUID } from "node:crypto"

import { createServiceClient } from "@/lib/supabase/service"

/**
 * The carrier's file for a whole eSIM line, delivered as one download. Any file type and any
 * size (3 Dec): the only cap is the project's global file size limit in Supabase Storage
 * settings. The browser sends it straight to private storage with a resumable upload on a
 * signed token, in 6 MB parts (lib/resumable-upload.ts); the server checks what arrived and
 * records it. Files are served only as downloads. Callers check the user is staff first.
 */

const BUCKET = "delivery-files"
const URL_SECONDS = 60 * 60

/** The file's own extension, kept for the stored path; letters and digits only. */
function extensionOf(name: string) {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name.trim())
  return m ? m[1].toLowerCase() : "bin"
}

export type DeliveryFile = { id: string; order_id: string; file_name: string; url: string; created_at: string }

function cleanName(name: string) {
  const base = name.replace(/[^\w.\- ()]+/g, "").trim().slice(0, 160)
  return base || "qr-codes"
}

/** Only an eSIM line can carry a file of QR codes. */
async function fileableOrder(orderId: string) {
  const { data } = await createServiceClient().from("orders").select("id, product_type, kind, status").eq("id", orderId).maybeSingle()
  if (!data || data.product_type !== "esim" || data.kind !== "line" || data.status === "cancelled") return null
  return data
}

export async function startDeliveryUpload(orderId: string, file: { name: string; size: number }) {
  if (!(file.size > 0)) return { ok: false as const, error: "That file is empty" }
  if (!(await fileableOrder(orderId))) return { ok: false as const, error: "Only an eSIM order can have a QR code file" }
  const path = `${orderId}/${randomUUID()}.${extensionOf(file.name)}`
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
  if (!info.size || !(await fileableOrder(orderId))) {
    await db.storage.from(BUCKET).remove([path])
    return { ok: false as const, error: "That file cannot be used on this order." }
  }
  const { error: insertError } = await db.from("order_delivery_files").insert({
    order_id: orderId,
    path,
    file_name: cleanName(name),
    content_type: info.contentType || "application/octet-stream",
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
