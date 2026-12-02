"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { FilePdfIcon, ImageIcon, UploadSimpleIcon } from "@phosphor-icons/react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { finishDeliveryFile, startDeliveryFile } from "@/app/agent/actions"
import { createClient } from "@/lib/supabase/browser"
import { cn } from "@/lib/utils"

const ACCEPT = ["application/pdf", "image/png", "image/jpeg", "image/webp"]
const MAX_BYTES = 25 * 1024 * 1024

export type StaffDeliveryFile = { id: string; file_name: string; url: string }

/**
 * The carrier's file with every eSIM's QR code for this line (a PDF, or one image), uploaded
 * as it is and delivered as one download. Never cut into pages: the SIMs keep their own QR
 * boxes for when the carrier sends one image per SIM.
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

  const upload = async (file: File | undefined) => {
    if (!file) return
    if (!ACCEPT.includes(file.type)) return void toast.error("Use a PDF, or a PNG, JPG or WebP image")
    if (file.size > MAX_BYTES) return void toast.error("The file is over 25 MB")
    setPending(true)
    try {
      const ticket = await startDeliveryFile(orderId, { type: file.type, size: file.size })
      if (!ticket.ok) return void toast.error(ticket.error)
      const { error } = await createClient().storage.from("delivery-files").uploadToSignedUrl(ticket.path, ticket.token, file, { contentType: file.type })
      if (error) return void toast.error("The upload did not finish. Check your connection and try again.")
      const result = await finishDeliveryFile(orderId, ticket.path, file.name)
      if (!result.ok) return void toast.error(result.error)
      toast.success(delivered ? "File added and sent to the buyer" : "File added. It goes to the buyer when you deliver.")
      router.refresh()
    } catch {
      toast.error("The upload did not finish. Check your connection and try again.")
    } finally {
      setPending(false)
    }
  }

  return (
    <section aria-labelledby="delivery-file" className="rounded-xl border bg-background">
      <div className="border-b px-4 py-3 sm:px-5">
        <h3 id="delivery-file" className="font-sans text-base font-semibold tracking-normal">
          All QR codes in one file
        </h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          When the carrier sends the {quantity} eSIMs as one PDF (or one image with several QR codes), upload it here as it is.
          The buyer downloads the whole file from their order page. Do not cut it into pages for the SIM boxes below.
        </p>
      </div>
      <div className="flex flex-col gap-3 p-4 sm:p-5">
        {files.length ? (
          <ul className="flex flex-col gap-2">
            {files.map((f) => (
              <li key={f.id} className="flex items-center gap-2 text-sm">
                {f.file_name.toLowerCase().endsWith(".pdf") ? (
                  <FilePdfIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <ImageIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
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
          <span className="text-muted-foreground">PDF or image, up to 25 MB</span>
          <input
            id={inputId}
            type="file"
            accept={ACCEPT.join(",")}
            className="sr-only"
            disabled={pending}
            onChange={(e) => {
              void upload(e.currentTarget.files?.[0])
              e.currentTarget.value = ""
            }}
          />
        </label>
        {files.length ? null : (
          <Button type="button" variant="outline" size="lg" className="sm:hidden" disabled={pending} onClick={() => document.getElementById(inputId)?.click()}>
            Choose the file
          </Button>
        )}
      </div>
    </section>
  )
}
