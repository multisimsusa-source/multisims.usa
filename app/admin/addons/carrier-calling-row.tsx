"use client"

import * as React from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { centsToInput } from "@/lib/admin/result"
import { formatPrice } from "@/lib/format"
import { saveCarrierCalling } from "./actions"

/**
 * International calling on one carrier: customer price, dealer price, offered. Empty boxes show
 * the general price the carrier uses until it has its own.
 */
export function CarrierCallingRow({
  addonId,
  carrierId,
  carrierName,
  own,
  general,
}: {
  addonId: string
  carrierId: string
  carrierName: string
  /** The carrier's own prices, or null while it uses the general ones. */
  own: { price_cents: number; wholesale_price_cents: number | null; active: boolean } | null
  general: { price_cents: number; wholesale_price_cents: number | null }
}) {
  const [on, setOn] = React.useState(own?.active ?? true)
  const [dirty, setDirty] = React.useState(false)
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [pending, start] = React.useTransition()
  const id = `calling-${carrierId}`

  return (
    <form
      className="grid grid-cols-2 items-end gap-3 p-4 sm:grid-cols-[minmax(0,1fr)_8rem_8rem_auto_auto] sm:px-5"
      onSubmit={(e) => {
        e.preventDefault()
        const fd = new FormData(e.currentTarget)
        fd.set("active", on ? "on" : "off")
        start(async () => {
          const result = await saveCarrierCalling(addonId, carrierId, fd)
          if (!result.ok) {
            setErrors(result.fieldErrors ?? {})
            return void toast.error(result.error)
          }
          setErrors({})
          setDirty(false)
          toast.success(result.message ?? "Saved")
        })
      }}
    >
      <div className="col-span-2 self-center sm:col-span-1">
        <p className="font-medium">{carrierName}</p>
        <p className="text-xs text-muted-foreground">
          {own ? "Its own prices" : `General price: ${formatPrice(general.price_cents)}, dealers ${general.wholesale_price_cents === null ? "not set" : formatPrice(general.wholesale_price_cents)}`}
        </p>
      </div>
      <Field data-invalid={Boolean(errors.price) || undefined}>
        <FieldLabel htmlFor={`${id}-price`}>Customer price</FieldLabel>
        <Input
          id={`${id}-price`}
          name="price"
          inputMode="decimal"
          defaultValue={centsToInput(own?.price_cents ?? null)}
          placeholder="General"
          onChange={() => setDirty(true)}
          className="tabular font-mono"
        />
        {errors.price ? <FieldError>{errors.price}</FieldError> : null}
      </Field>
      <Field data-invalid={Boolean(errors.wholesale_price) || undefined}>
        <FieldLabel htmlFor={`${id}-wholesale`}>Dealer price</FieldLabel>
        <Input
          id={`${id}-wholesale`}
          name="wholesale_price"
          inputMode="decimal"
          defaultValue={centsToInput(own?.wholesale_price_cents ?? null)}
          placeholder={own ? "None" : "General"}
          onChange={() => setDirty(true)}
          className="tabular font-mono"
        />
        {errors.wholesale_price ? <FieldError>{errors.wholesale_price}</FieldError> : null}
      </Field>
      <label className="flex min-h-11 items-center gap-3 text-sm">
        <Switch
          checked={on}
          aria-label={`Offer international calling on ${carrierName}`}
          onCheckedChange={(checked) => {
            setOn(checked)
            setDirty(true)
          }}
        />
        <span>{on ? "Offered" : "Off"}</span>
      </label>
      <Button type="submit" size="lg" variant={dirty ? "default" : "outline"} disabled={pending || !dirty}>
        {pending ? "Saving..." : "Save"}
      </Button>
    </form>
  )
}
