"use client"

import { Upload } from "tus-js-client"

import { supabaseAnonKey, supabaseUrl } from "@/lib/supabase/env"

/**
 * Sends one file to private storage with a resumable (TUS) upload on a signed upload token,
 * as Supabase documents for large files: endpoint /storage/v1/upload/resumable/sign, the
 * project's publishable key in `apikey`, the token in `x-signature`, 6 MB parts (Supabase
 * requires exactly 6 MB). A dropped connection resumes from the last part instead of starting
 * again. The token comes from the server, which checks who may upload; no user session is sent.
 */

const CHUNK = 6 * 1024 * 1024

export type UploadProgress = { sent: number; total: number }

export function resumableUpload(opts: {
  bucket: string
  path: string
  token: string
  file: File
  onProgress?: (p: UploadProgress) => void
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const upload = new Upload(opts.file, {
      endpoint: `${supabaseUrl}/storage/v1/upload/resumable/sign`,
      retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
      headers: { apikey: supabaseAnonKey, "x-signature": opts.token },
      uploadDataDuringCreation: true,
      // A new token each time: never resume someone else's upload from this browser's memory.
      removeFingerprintOnSuccess: true,
      metadata: {
        bucketName: opts.bucket,
        objectName: opts.path,
        contentType: opts.file.type || "application/octet-stream",
        cacheControl: "3600",
      },
      chunkSize: CHUNK,
      onProgress: (sent, total) => opts.onProgress?.({ sent, total }),
      onError: (error) => reject(error),
      onSuccess: () => resolve(),
    })
    upload.start()
  })
}

/** Plain words for what went wrong, including the project's file size limit. */
export function uploadErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const status = /response code: (\d{3})/.exec(text)?.[1]
  if (status === "413" || /too large|exceeded the maximum allowed size|maximum size/i.test(text)) {
    return "This file is bigger than your storage allows. Raise the global file size limit in Supabase (Storage settings), then upload it again."
  }
  if (status === "403" || status === "401") return "The upload link expired. Upload the file again."
  return "The upload did not finish. Check your connection and try again: it continues where it stopped."
}

export function formatBytes(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
