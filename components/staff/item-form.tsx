"use client"

import * as React from "react"
import {
  CheckCircleIcon,
  ClipboardTextIcon,
  QrCodeIcon,
  UploadSimpleIcon,
} from "@phosphor-icons/react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Tag } from "@/components/patterns/tag"
import { addItemQr, saveItem } from "@/app/agent/actions"
import { itemStatusLabel } from "@/lib/orders"
import type { ProductType, ServiceCode } from "@/lib/types"
import { itemReady, type ItemNeed } from "@/lib/staff/item-need"
import { isEsimCode, readQrCodes, verdict } from "@/lib/qr-read"
import type { WorkItem } from "@/lib/staff/queries"
import { cn } from "@/lib/utils"

const ACCEPT = ["image/png", "image/jpeg", "image/webp"]

type Props = {
  item: WorkItem
  productType: ProductType
  need: ItemNeed
  editable: boolean
  title: string
  /** A SIM card sold without a plan: it has no number yet, only its ICCID. */
  cardOnly?: boolean
  /** The order is fulfilled or cancelled: nothing left to do on this SIM. */
  done?: boolean
  /** A delivered eSIM still without its QR code: only the QR can be added. */
  addQr?: boolean
  /** A service on the customer's line: its QR code, or its new number. */
  service?: ServiceCode | null
  /** A posted SIM card's activation step: its shipped (fulfilled) SIMs are still to do. */
  activating?: boolean
}

const needLabel: Record<ItemNeed, string> = {
  refill: "Refill",
  qr: "No QR yet",
  ship: "Needs ICCID and tracking",
  activate: "Needs phone number",
  service_qr: "Needs QR code",
  service_number: "Needs new number",
}

/**
 * One SIM on the fulfilment screen. eSIM: the QR image (it can also follow after
 * delivery) plus phone number and ICCID. Physical: phone number and ICCID; the tracking number is set once for the
 * parcel. QR images can be dropped, picked, or pasted straight from WhatsApp.
 */
export function ItemForm({
  item,
  productType,
  need,
  editable,
  title,
  cardOnly = false,
  done = false,
  addQr = false,
  service = null,
  activating = false,
}: Props) {
  const numberChange = service === "number_change"
  // The QR box takes an image while the SIM is being worked, or after delivery when missing.
  const qrEditable = editable || addQr
  const esim = productType === "esim"
  const [file, setFile] = React.useState<File | null>(null)
  const preview = React.useMemo(
    () => (file ? URL.createObjectURL(file) : null),
    [file]
  )
  const [dragging, setDragging] = React.useState(false)
  const [qrText, setQrText] = React.useState("")
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [dirty, setDirty] = React.useState(false)
  const [pending, start] = React.useTransition()
  const inputId = React.useId()

  React.useEffect(() => {
    if (!preview) return
    return () => URL.revokeObjectURL(preview)
  }, [preview])

  const pick = (f: File | null | undefined) => {
    if (!f) return
    if (!ACCEPT.includes(f.type))
      return toast.error("Use a PNG, JPG or WebP image")
    if (f.size > 2 * 1024 * 1024) return toast.error("That image is over 2 MB")
    // Read the image first: a page of the carrier's file (several QR codes) is never one SIM's QR.
    void readQrCodes(f).then((reading) => {
      const seen = verdict(reading)
      if (seen === "several") {
        const msg = `This image has ${reading.codes.length} QR codes: it is a page of the carrier's file, not one SIM's QR. Upload the whole file under "All QR codes in one file".`
        setErrors((e) => ({ ...e, qr: msg }))
        return void toast.error(msg)
      }
      if (seen === "none") toast.warning("No QR code could be read in this image. Check it is the right picture before saving.")
      else if (!isEsimCode(reading.codes[0])) toast.warning("This QR code is not an eSIM activation code (LPA:1$...). Check it is the right picture.")
      setQrText(seen === "one" ? reading.codes[0] : "")
      setFile(f)
      setDirty(true)
      setErrors((e) => ({ ...e, qr: "" }))
    })
  }

  const ready = need === "qr" ? Boolean(item.qr_path) : itemReady(item, need)
  // Still to do: an activation-stage SIM is "fulfilled" (shipped) until its order is done;
  // once the order is done the SIM shows its own status.
  const working =
    !done &&
    (item.status === "pending" ||
      (activating && item.status === "fulfilled" && !item.activated_at))
  const shown = preview ?? item.qr_url

  return (
    <form
      className="rounded-xl border bg-background"
      onSubmit={(e) => {
        e.preventDefault()
        const fd = new FormData(e.currentTarget)
        if (file) {
          fd.set("qr", file)
          fd.set("qr_text", qrText)
        }
        fd.set("tracking_number", item.tracking_number ?? "")
        start(async () => {
          const result = addQr ? await addItemQr(item.id, fd) : await saveItem(item.id, fd)
          if (!result.ok) {
            setErrors(result.fieldErrors ?? {})
            toast.error(result.error)
            return
          }
          setErrors({})
          setFile(null)
          setDirty(false)
          toast.success(result.message ?? "Saved")
        })
      }}
    >
      <div className="flex items-center justify-between gap-3 border-b px-4 py-3 sm:px-5">
        <h3 className="font-sans text-base font-semibold tracking-normal">
          {title}
        </h3>
        {addQr ? (
          <Tag tone="warning">QR to add</Tag>
        ) : working ? (
          ready ? (
            <Tag tone="success">
              <CheckCircleIcon weight="fill" className="mr-1 size-3" />
              Ready
            </Tag>
          ) : (
            <Tag tone={need === "qr" ? "neutral" : "warning"}>{needLabel[need]}</Tag>
          )
        ) : (
          <Tag tone={item.status === "fulfilled" ? "success" : "neutral"}>
            {item.status === "fulfilled" ? "Delivered" : itemStatusLabel[item.status]}
          </Tag>
        )}
      </div>

      <div className="flex flex-col gap-5 p-4 sm:flex-row sm:p-5">
        {esim ? (
          <div className="w-full shrink-0 sm:w-auto">
            {qrEditable ? (
              <label
                htmlFor={inputId}
                tabIndex={0}
                onPaste={(e) => pick([...e.clipboardData.files][0])}
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragging(true)
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragging(false)
                  pick(e.dataTransfer.files[0])
                }}
                className={cn(
                  "relative mx-auto flex aspect-square w-full max-w-64 cursor-pointer flex-col items-center justify-center gap-2 overflow-hidden rounded-lg border text-center text-sm transition-colors outline-none sm:size-44",
                  "focus-visible:ring-3 focus-visible:ring-ring/50",
                  shown
                    ? "bg-white"
                    : "border-dashed text-muted-foreground hover:border-foreground/30 hover:bg-muted/50",
                  dragging && "border-primary bg-brand-soft",
                  errors.qr && "border-destructive"
                )}
              >
                {shown ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={shown}
                    alt={`QR code for ${title}`}
                    className="size-full object-contain p-2"
                  />
                ) : (
                  <>
                    <UploadSimpleIcon className="size-6" />
                    <span className="px-3 pointer-coarse:hidden">
                      Drop, click or paste
                      <br />
                      the QR image
                    </span>
                    <span className="hidden px-3 pointer-coarse:inline">
                      Tap to add the QR image
                    </span>
                  </>
                )}
                {preview ? (
                  <span className="absolute inset-x-0 bottom-0 bg-warning-soft py-1 text-xs font-medium text-warning-ink">
                    Not saved yet
                  </span>
                ) : null}
              </label>
            ) : shown ? (
              <a href={shown} target="_blank" rel="noopener noreferrer">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={shown}
                  alt={`QR code for ${title}`}
                  className="mx-auto aspect-square w-full max-w-64 rounded-lg border bg-white object-contain p-2 sm:size-44"
                />
              </a>
            ) : (
              <div className="mx-auto flex aspect-square w-full max-w-64 flex-col items-center justify-center gap-2 rounded-lg border border-dashed text-sm text-muted-foreground sm:size-44">
                <QrCodeIcon className="size-6" />
                No QR yet
              </div>
            )}
            <input
              id={inputId}
              type="file"
              accept={ACCEPT.join(",")}
              className="sr-only"
              disabled={!qrEditable}
              onChange={(e) => pick(e.currentTarget.files?.[0])}
            />
            {qrEditable ? (
              <p className="mt-2 flex items-center justify-center gap-1 text-xs text-muted-foreground sm:justify-start pointer-coarse:hidden">
                <ClipboardTextIcon className="size-3.5" /> Ctrl/Cmd+V after
                clicking the box
              </p>
            ) : null}
            {errors.qr ? (
              <p role="alert" className="mt-2 max-w-64 text-xs text-danger-ink">
                {errors.qr}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="grid min-w-0 flex-1 content-start gap-4 sm:grid-cols-2">
          {cardOnly ? null : (
            <Field data-invalid={Boolean(errors.phone_number) || undefined}>
              <FieldLabel htmlFor={`${item.id}-phone`}>{numberChange ? "New phone number" : "Phone number"}</FieldLabel>
              <Input
                id={`${item.id}-phone`}
                name="phone_number"
                inputMode="tel"
                autoComplete="off"
                defaultValue={item.phone_number ?? ""}
                disabled={!editable}
                onChange={() => setDirty(true)}
                className="tabular font-mono"
              />
              {errors.phone_number ? (
                <FieldError>{errors.phone_number}</FieldError>
              ) : numberChange && item.old_phone_number ? (
                <p className="text-xs text-muted-foreground">
                  Was <span className="tabular font-mono">{item.old_phone_number}</span>
                </p>
              ) : null}
            </Field>
          )}
          <Field data-invalid={Boolean(errors.iccid) || undefined}>
            <FieldLabel htmlFor={`${item.id}-iccid`}>ICCID</FieldLabel>
            <Input
              id={`${item.id}-iccid`}
              name="iccid"
              inputMode="numeric"
              autoComplete="off"
              defaultValue={item.iccid ?? ""}
              disabled={!editable}
              onChange={() => setDirty(true)}
              className="tabular font-mono"
            />
            {errors.iccid ? <FieldError>{errors.iccid}</FieldError> : null}
          </Field>
          {!esim && item.tracking_number ? (
            <p className="text-sm text-muted-foreground sm:col-span-2">
              Tracking{" "}
              <span className="font-mono text-foreground">
                {item.tracking_number}
              </span>
            </p>
          ) : null}
          {addQr ? (
            <div className="sm:col-span-2">
              <p className="mb-3 text-sm text-muted-foreground">
                Delivered without its QR code. Add it here and the customer gets it by email.
              </p>
              <Button type="submit" size="lg" disabled={pending || !file}>
                {pending ? "Sending..." : "Save and send QR code"}
              </Button>
            </div>
          ) : editable ? (
            <div className="sm:col-span-2">
              <Button
                type="submit"
                size="lg"
                variant={dirty ? "default" : "outline"}
                disabled={pending || !dirty}
              >
                {pending ? "Saving..." : file ? "Save QR and details" : "Save"}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </form>
  )
}
