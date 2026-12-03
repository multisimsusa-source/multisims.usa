"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { FileIcon, FilePdfIcon, ImageIcon, UploadSimpleIcon } from "@phosphor-icons/react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { finishDeliveryFile, startDeliveryFile } from "@/app/agent/actions"
import { formatBytes, resumableUpload, uploadErrorMessage, type UploadProgress } from "@/lib/resumable-upload"
import { cn } from "@/lib/utils"

export type StaffDeliveryFile = { id: string; file_name: string; url: string }

/**
 * The carrier's file with every eSIM's QR code for this line, uploaded as it is and delivered
 * as one download. Any file type, any size: large files go up in 6 MB parts and resume after a
 * dropped connection. Never cut into pages: the SIMs keep their own QR boxes for when the
 * carrier sends one image per SIM.
 */
export function DeliveryFilePanel({
  orderId,
  files,
  delivered,
  quantity,
}: {
  orderId: string
  files: StaffDeliveryFile[]
  delivered: boolean
  quantity: number
}) {
  const router = useRouter()
  const inputId = React.useId()
  const [pending, setPending] = React.useState(false)
  const [dragging, setDragging] = React.useState(false)
  const [progress, setProgress] = React.useState<UploadProgress | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const upload = async (file: File | undefined) => {
    if (!file) return
    if (file.size === 0) return void toast.error("That file is empty")
    setPending(true)
    setError(null)
    setProgress({ sent: 0, total: file.size })
    try {
      const ticket = await startDeliveryFile(orderId, { name: file.name, size: file.size })
      if (!ticket.ok) throw new Error(ticket.error)
      try {
        await resumableUpload({ bucket: "delivery-files", path: ticket.path, token: ticket.token, file, onProgress: setProgress })
      } catch (e) {
        throw new Error(uploadErrorMessage(e))
      }
      const result = await finishDeliveryFile(orderId, ticket.path, file.name)
      if (!result.ok) throw new Error(result.error)
      toast.success(delivered ? "File added and sent to the buyer" : "File added. It goes to the buyer when you deliver.")
      router.refresh()
    } catch (e) {
      const msg = e instanceof Error ? e.message : "The upload did not finish. Try again."
      setError(msg)
      toast.error(msg)
    } finally {
      setPending(false)
      setProgress(null)
    }
  }
  const percent = progress && progress.total ? Math.floor((progress.sent / progress.total) * 100) : 0

  return (
    <section aria-labelledby="delivery-file" className="rounded-xl border bg-background">
      <div className="border-b px-4 py-3 sm:px-5">
        <h3 id="delivery-file" className="font-sans text-base font-semibold tracking-normal">
          All QR codes in one file
        </h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          When the carrier sends the {quantity} eSIMs as one file (a PDF, an image with several QR codes, a ZIP, any file), upload it
          here as it is. The buyer downloads the whole file from their order page. Do not cut it into pages for the SIM boxes below.
        </p>
      </div>
      <div className="flex flex-col gap-3 p-4 sm:p-5">
        {files.length ? (
          <ul className="flex flex-col gap-2">
            {files.map((f) => (
              <li key={f.id} className="flex items-center gap-2 text-sm">
                {f.file_name.toLowerCase().endsWith(".pdf") ? (
                  <FilePdfIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : /\.(png|jpe?g|webp|gif|heic)$/i.test(f.file_name) ? (
                  <ImageIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <a href={f.url} className="min-w-0 truncate font-medium text-brand underline-offset-4 hover:underline">
                  {f.file_name}
                </a>
              </li>
            ))}
          </ul>
        ) : null}
        <label
          htmlFor={inputId}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            void upload(e.dataTransfer.files[0])
          }}
          className={cn(
            "flex min-h-20 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed px-4 py-4 text-center text-sm transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
            dragging ? "border-primary bg-brand-soft" : "hover:bg-muted",
            pending && "pointer-events-none opacity-60"
          )}
        >
          <UploadSimpleIcon className="size-5 text-muted-foreground" aria-hidden />
          <span className="font-medium">{pending ? "Uploading..." : files.length ? "Add another file" : "Drop the carrier's file here"}</span>
          <span aria-live="polite" className="tabular text-muted-foreground">
            {progress
              ? `${formatBytes(progress.sent)} of ${formatBytes(progress.total)} (${percent}%). Keep this page open.`
              : "Any file. Large files upload in parts and continue if the connection drops."}
          </span>
          <input
            id={inputId}
            type="file"
            className="sr-only"
            disabled={pending}
            onChange={(e) => {
              void upload(e.currentTarget.files?.[0])
              e.currentTarget.value = ""
            }}
          />
        </label>
        {error ? (
          <p role="alert" className="text-sm text-danger-ink">
            {error}
          </p>
        ) : null}
        {files.length ? null : (
          <Button type="button" variant="outline" size="lg" className="sm:hidden" disabled={pending} onClick={() => document.getElementById(inputId)?.click()}>
            Choose the file
          </Button>
        )}
      </div>
    </section>
  )
}
