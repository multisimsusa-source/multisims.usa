"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { PlusIcon, TrashIcon } from "@phosphor-icons/react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { WalletMeter } from "@/components/dealer/wallet-meter"
import { ActionBar } from "@/components/patterns/action-bar"
import { FormCard, FormSection } from "@/components/patterns/form-section"
import { Notice } from "@/components/patterns/notice"
import { QuantityStepper } from "@/components/patterns/quantity-stepper"
import type { DealerCatalogRow, DealerSimCard, OrderingTerms } from "@/lib/dealer-orders"
import { formatDays, formatPrice, planProducts, productTypeLabel, orderTitle } from "@/lib/format"
import type { ProductType } from "@/lib/types"
import { usStates } from "@/lib/us-states"
import { Textarea } from "@/components/ui/textarea"
import { deviceFields, deviceShortLabel, parseDeviceRows, type PlanType } from "@/lib/device"
import { cn } from "@/lib/utils"
import { placeDealerOrder } from "./actions"

const MAX_PER_LINE = 500
const MAX_SIMS = 1000
const MAX_LINES = 30

type Line = {
  key: number
  planId: string | null
  packageId: string | null
  /** SIM cards on their own: the carrier, instead of a plan. */
  cardCarrierId: string | null
  calling: boolean
  quantity: number
  /** Where the numbers should be from, as on the website. Optional. */
  zip: string
  area: string
  /** Pasted device details, one SIM per row. */
  devices: string
  /** eSIM or SIM card, for a plan sold both ways; null means the plan's first. */
  product: ProductType | null
  /** SIM cards the dealer already has: nothing posted, each card's ICCID given. */
  haveCards: boolean
}
type PlanOption = {
  id: string
  label: string
  carrier: string
  carrierId: string
  /** What the plan is sold as, eSIM first. */
  products: ProductType[]
  planType: PlanType
  packages: { id: string; days: number; price_cents: number }[]
}

let nextKey = 1
const newLine = (): Line => ({
  key: nextKey++,
  planId: null,
  packageId: null,
  cardCarrierId: null,
  calling: false,
  quantity: 1,
  zip: "",
  area: "",
  devices: "",
  product: null,
  haveCards: false,
})

const ZIP = /^(\d{5})?$/
const AREA = /^([2-9]\d{2})?$/

const CARD = "card:"

export function OrderBuilder({
  catalog,
  cards,
  terms,
  availableCents,
}: {
  catalog: DealerCatalogRow[]
  cards: DealerSimCard[]
  terms: OrderingTerms
  availableCents: number
}) {
  const router = useRouter()
  const plans = React.useMemo(() => groupPlans(catalog), [catalog])
  const planById = React.useMemo(
    () => new Map(plans.map((p) => [p.id, p])),
    [plans]
  )
  const carriers = React.useMemo(
    () => [...new Set(plans.map((p) => p.carrier))],
    [plans]
  )
  const cardByCarrier = React.useMemo(
    () => new Map(cards.map((c) => [c.carrier_id, c])),
    [cards]
  )
  const choiceItems = [
    ...cards.map((c) => ({
      value: `${CARD}${c.carrier_id}`,
      label: `${c.carrier_name} SIM card, ${formatPrice(c.price_cents)} each`,
    })),
    ...plans.map((p) => ({
      value: p.id,
      label: `${p.label} (${p.products.map((t) => productTypeLabel[t]).join(" or ")})`,
    })),
  ]

  const [lines, setLines] = React.useState<Line[]>(() => [newLine()])
  const [address, setAddress] = React.useState({
    line1: "",
    line2: "",
    city: "",
    state: "",
    zip: "",
  })
  const [reference, setReference] = React.useState("")
  const [errors, setErrors] = React.useState<Record<string, string>>({})
  const [serverError, setServerError] = React.useState<string | null>(null)
  const [pending, start] = React.useTransition()

  // Calling is priced per carrier for this dealer; null: not offered on that carrier.
  const callingOf = (plan: { carrierId: string } | undefined | null) => (plan ? (terms.calling_prices[plan.carrierId] ?? null) : null)

  const priced = lines.map((line) => {
    const card = line.cardCarrierId ? cardByCarrier.get(line.cardCarrierId) : undefined
    const plan = line.planId ? planById.get(line.planId) : undefined
    const pkg = plan?.packages.find((p) => p.id === line.packageId)
    const callingPrice = callingOf(plan)
    const calling = plan && line.calling && callingPrice !== null ? callingPrice : 0
    // The product on this line: the dealer's pick on a plan sold both ways, else the plan's own.
    const product: ProductType | null = plan ? (line.product && plan.products.includes(line.product) ? line.product : plan.products[0]) : null
    // A SIM card plan includes the card, at this dealer's price for that carrier.
    // Cards the dealer already has are not posted: no card price, no shipping.
    const haveCards = product === "physical" && line.haveCards
    const sim = card
      ? card.price_cents
      : plan && product === "physical" && !haveCards
        ? (cardByCarrier.get(plan.carrierId)?.price_cents ?? terms.sim_card_price_cents)
        : 0
    const each = card ? card.price_cents : pkg ? pkg.price_cents + calling + sim : 0
    // Device details for this plan's SIMs, parsed as the dealer types.
    const fields = plan && product && !card ? deviceFields(plan.planType, product) : []
    const parsedDevices = fields.length ? parseDeviceRows(line.devices, fields) : { rows: [], problems: [] }
    const deviceProblem =
      parsedDevices.problems[0]?.text ??
      (parsedDevices.rows.length > line.quantity
        ? `${parsedDevices.rows.length} rows of device details for ${line.quantity} ${line.quantity === 1 ? "SIM" : "SIMs"}. Remove the extra rows or raise the quantity.`
        : haveCards && parsedDevices.rows.length < line.quantity
          ? `Give the ICCID of every SIM card you have: ${parsedDevices.rows.length} of ${line.quantity} so far, one row per card.`
          : haveCards && parsedDevices.rows.some((r) => !r.buyer_iccid)
            ? "Every row needs the SIM card's ICCID (18 to 22 digits)."
            : haveCards && new Set(parsedDevices.rows.map((r) => r.buyer_iccid!.toLowerCase())).size < parsedDevices.rows.length
              ? "The same ICCID is in this line twice."
              : null)
    return {
      line,
      card,
      plan,
      product,
      pkg,
      calling,
      sim,
      each,
      subtotal: each * line.quantity,
      fields,
      haveCards,
      devices: parsedDevices.rows,
      deviceProblem,
    }
  })
  // Only posted cards need a delivery address and shipping.
  const physical = priced.some((p) => p.card || (p.product === "physical" && !p.haveCards))
  const shipping = physical ? terms.shipping_fee_cents : 0
  const total = priced.reduce((n, p) => n + p.subtotal, 0) + shipping
  const sims = lines.reduce((n, l) => n + l.quantity, 0)
  const complete = priced.every((p) => p.pkg || p.card)
  const short = total > availableCents
  const overTotal = sims > MAX_SIMS
  const deviceTrouble = priced.find((p) => p.deviceProblem)
  const canPlace = complete && !short && !overTotal && total > 0 && !deviceTrouble

  const update = (key: number, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setServerError(null)
    const missing = priced.findIndex((p) => !p.pkg && !p.card)
    if (missing >= 0) {
      setErrors({
        [`line-${lines[missing].key}`]: "Choose a plan and a length",
      })
      document.getElementById(`plan-${lines[missing].key}`)?.focus()
      return
    }
    const badPlace = lines.find((l) => !ZIP.test(l.zip.trim()) || !AREA.test(l.area.trim()))
    if (badPlace) {
      const zipBad = !ZIP.test(badPlace.zip.trim())
      setErrors({
        [`${zipBad ? "zip" : "area"}-${badPlace.key}`]: zipBad ? "A ZIP code is 5 digits, for example 10001" : "An area code is 3 digits, for example 212",
      })
      document.getElementById(`${zipBad ? "zip" : "area"}-${badPlace.key}`)?.focus()
      return
    }
    if (deviceTrouble) {
      setErrors({ [`devices-${deviceTrouble.line.key}`]: deviceTrouble.deviceProblem! })
      document.getElementById(`devices-${deviceTrouble.line.key}`)?.focus()
      return
    }
    const addressErrors = physical ? checkAddress(address) : {}
    if (Object.keys(addressErrors).length) {
      setErrors(addressErrors)
      document.getElementById(Object.keys(addressErrors)[0])?.focus()
      return
    }
    setErrors({})
    start(async () => {
      const result = await placeDealerOrder({
        lines: priced.map((p) =>
          p.card
            ? { sim_card_carrier_id: p.card.carrier_id, quantity: p.line.quantity }
            : {
                day_package_id: p.pkg!.id,
                quantity: p.line.quantity,
                // The dealer's choice, not the price: calling can be included at $0 for a dealer.
                intl_calling: p.line.calling && callingOf(p.plan) !== null,
                product: p.product ?? undefined,
                have_cards: p.haveCards || undefined,
                zip_code: p.line.zip.trim(),
                area_code: p.line.area.trim(),
                devices: p.devices.map((d) => ({ imei: d.imei ?? "", eid: d.eid ?? "", buyer_iccid: d.buyer_iccid ?? "" })),
              }
        ),
        address: physical ? address : null,
        reference,
      })
      if (!result.ok) {
        setServerError(result.error)
        setErrors(result.fieldErrors ?? {})
        toast.error(result.error)
        return
      }
      toast.success(result.message ?? "Order placed")
      router.push(`/dealer/orders/${result.id}`)
    })
  }

  const placeLabel = pending ? "Placing order..." : "Place order"
  const shortNotice = overTotal ? (
    <Notice tone="warning" title={`At most ${MAX_SIMS.toLocaleString("en-US")} SIMs per order`}>
      This order has {sims.toLocaleString("en-US")}. Place the rest as a second order.
    </Notice>
  ) : short ? (
    <Notice
      tone="warning"
      title={`You need ${formatPrice(total - availableCents)} more`}
    >
      <Link
        href="/dealer/wallet"
        className="font-medium underline underline-offset-3"
      >
        Top up
      </Link>{" "}
      or ask us to add funds, then place the order.
    </Notice>
  ) : null

  return (
    <form
      onSubmit={submit}
      noValidate
      className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start"
    >
      <div className="flex min-w-0 flex-col gap-6">
        <FormCard>
          <div className="p-5 sm:p-6">
            <h2 className="type-card-title">Lines</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Up to {MAX_PER_LINE} SIMs per line and {MAX_SIMS} per order.
              Prices are yours, per SIM. SIM cards on their own are at the top
              of the Plan list; type the quantity, up to {MAX_PER_LINE} per line.
            </p>
            {cards.length === 0 ? (
              <Notice tone="info" className="mt-4">
                No SIM card prices set for your account yet. Contact us.
              </Notice>
            ) : null}
          </div>
          <ol className="divide-y">
            {priced.map(({ line, card, plan, product, pkg, sim, each, subtotal, fields, haveCards, devices, deviceProblem }, i) => {
              const n = i + 1
              const err = errors[`line-${line.key}`]
              return (
                <li
                  key={line.key}
                  className="flex flex-col gap-4 px-5 py-5 sm:px-6"
                >
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-sm font-medium">Line {n}</p>
                    <div className="flex items-center gap-1">
                      <span
                        className="tabular font-mono text-sm"
                        aria-label={`Line ${n} subtotal`}
                      >
                        {formatPrice(subtotal)}
                      </span>
                      {lines.length > 1 ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove line ${n}`}
                          className="size-10 text-muted-foreground"
                          onClick={() =>
                            setLines((ls) =>
                              ls.filter((l) => l.key !== line.key)
                            )
                          }
                        >
                          <TrashIcon />
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-x-4 gap-y-5 sm:grid-cols-[minmax(0,1fr)_11rem]">
                    <Field data-invalid={Boolean(err && !plan && !card) || undefined}>
                      <FieldLabel htmlFor={`plan-${line.key}`}>Plan</FieldLabel>
                      <Select
                        items={choiceItems}
                        value={line.cardCarrierId ? `${CARD}${line.cardCarrierId}` : line.planId}
                        onValueChange={(v) => {
                          const value = String(v ?? "")
                          if (value.startsWith(CARD)) {
                            update(line.key, {
                              cardCarrierId: value.slice(CARD.length),
                              planId: null,
                              packageId: null,
                              calling: false,
                            })
                            return
                          }
                          const next = planById.get(value)
                          const days = pkg?.days
                          const keep = next?.packages.find(
                            (p) => p.days === days
                          )
                          update(line.key, {
                            cardCarrierId: null,
                            planId: next?.id ?? null,
                            packageId: keep?.id ?? null,
                          })
                        }}
                      >
                        <SelectTrigger
                          id={`plan-${line.key}`}
                          className="w-full min-w-0"
                          aria-invalid={Boolean(err && !plan && !card) || undefined}
                        >
                          <SelectValue placeholder="Choose a plan or SIM cards" className="block min-w-0 truncate" />
                        </SelectTrigger>
                        <SelectContent>
                          {cards.length ? (
                            <SelectGroup>
                              <SelectLabel>SIM cards only, no plan</SelectLabel>
                              {cards.map((c) => (
                                <SelectItem key={c.carrier_id} value={`${CARD}${c.carrier_id}`}>
                                  <span className="flex w-full justify-between gap-4">
                                    {c.carrier_name} SIM card
                                    <span className="tabular font-mono">{formatPrice(c.price_cents)}</span>
                                  </span>
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          ) : null}
                          {carriers.map((carrier) => (
                            <SelectGroup key={carrier}>
                              <SelectLabel>{carrier}</SelectLabel>
                              {plans
                                .filter((p) => p.carrier === carrier)
                                .map((p) => (
                                  <SelectItem key={p.id} value={p.id}>
                                    {p.label} ({p.products.map((t) => productTypeLabel[t]).join(" or ")}
                                    )
                                  </SelectItem>
                                ))}
                            </SelectGroup>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    {card ? (
                      <div className="flex flex-col gap-2">
                        <span className="text-sm font-medium">Length</span>
                        <p className="flex min-h-11 items-center text-sm text-muted-foreground">
                          No plan, card only
                        </p>
                      </div>
                    ) : (
                    <Field
                      data-invalid={Boolean(err && plan && !pkg) || undefined}
                    >
                      <FieldLabel htmlFor={`days-${line.key}`}>
                        Length
                      </FieldLabel>
                      <Select
                        items={(plan?.packages ?? []).map((p) => ({
                          value: p.id,
                          label: `${formatDays(p.days)}, ${formatPrice(p.price_cents + sim)}`,
                        }))}
                        value={line.packageId}
                        // Ignore the empty value sent while the options change with the plan.
                        onValueChange={(v) =>
                          v && update(line.key, { packageId: String(v) })
                        }
                        disabled={!plan}
                      >
                        <SelectTrigger
                          id={`days-${line.key}`}
                          className="w-full min-w-0"
                          aria-invalid={
                            Boolean(err && plan && !pkg) || undefined
                          }
                        >
                          <SelectValue
                            placeholder={plan ? "Choose" : "Plan first"}
                            className="block min-w-0 truncate"
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {(plan?.packages ?? []).map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              <span className="flex w-full justify-between gap-4">
                                {formatDays(p.days)}
                                <span className="tabular font-mono">
                                  {formatPrice(p.price_cents + sim)}
                                </span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    )}
                    {err ? (
                      <FieldError className="sm:col-span-full">
                        {err}
                      </FieldError>
                    ) : null}
                  </div>

                  {plan && plan.products.length > 1 ? (
                    <fieldset>
                      <legend className="mb-2 text-sm font-medium">eSIM or SIM card?</legend>
                      <div className="grid grid-cols-2 gap-2 sm:max-w-sm">
                        {plan.products.map((type) => (
                          <label
                            key={type}
                            className={cn(
                              "flex min-h-11 cursor-pointer items-center justify-center rounded-md border text-sm font-medium transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                              product === type ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted"
                            )}
                          >
                            <input
                              type="radio"
                              name={`product-${line.key}`}
                              value={type}
                              checked={product === type}
                              onChange={() => update(line.key, { product: type, devices: "" })}
                              className="sr-only"
                            />
                            {productTypeLabel[type]}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  ) : null}

                  {plan && product === "physical" ? (
                    <fieldset>
                      <legend className="mb-2 text-sm font-medium">SIM cards</legend>
                      <div className="grid grid-cols-1 gap-2 sm:max-w-md sm:grid-cols-2">
                        {(
                          [
                            [false, "Post me SIM cards"],
                            [true, "I already have the SIM cards"],
                          ] as const
                        ).map(([have, label]) => (
                          <label
                            key={label}
                            className={cn(
                              "flex min-h-11 cursor-pointer items-center justify-center rounded-md border px-3 text-center text-sm font-medium transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                              line.haveCards === have ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted"
                            )}
                          >
                            <input
                              type="radio"
                              name={`have-${line.key}`}
                              checked={line.haveCards === have}
                              onChange={() => update(line.key, { haveCards: have })}
                              className="sr-only"
                            />
                            {label}
                          </label>
                        ))}
                      </div>
                      {line.haveCards ? (
                        <p className="mt-2 text-sm text-muted-foreground">
                          Nothing is posted: no card price or shipping. Paste each card&apos;s ICCID below and we activate them.
                        </p>
                      ) : null}
                    </fieldset>
                  ) : null}

                  <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                    {callingOf(plan) !== null && !card ? (
                      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                        <Switch
                          checked={line.calling}
                          onCheckedChange={(c) =>
                            update(line.key, { calling: c })
                          }
                        />
                        <span>
                          International calling{" "}
                          <span className="tabular font-mono text-muted-foreground">
                            +{formatPrice(callingOf(plan) ?? 0)}
                          </span>
                        </span>
                      </label>
                    ) : (
                      <span />
                    )}
                    <div className="flex items-center justify-between gap-3">
                      <span
                        id={`qty-${line.key}`}
                        className="text-sm text-muted-foreground sm:hidden"
                      >
                        SIMs{each ? `, ${formatPrice(each)} each` : ""}
                      </span>
                      <span
                        aria-hidden
                        className="hidden text-sm text-muted-foreground sm:inline"
                      >
                        {each ? `${formatPrice(each)} each` : ""}
                      </span>
                      <QuantityStepper
                        value={line.quantity}
                        onChange={(q) => update(line.key, { quantity: q })}
                        max={MAX_PER_LINE}
                        label={`Line ${n}, number of SIMs`}
                        editable
                      />
                    </div>
                  </div>

                  {line.planId && !card ? (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field data-invalid={Boolean(errors[`zip-${line.key}`]) || undefined}>
                        <FieldLabel htmlFor={`zip-${line.key}`}>
                          ZIP for the number{" "}
                          <span className="font-normal text-muted-foreground">(optional)</span>
                        </FieldLabel>
                        <Input
                          id={`zip-${line.key}`}
                          inputMode="numeric"
                          autoComplete="off"
                          maxLength={5}
                          value={line.zip}
                          aria-invalid={Boolean(errors[`zip-${line.key}`]) || undefined}
                          onChange={(e) => {
                            update(line.key, { zip: e.currentTarget.value.replace(/\D/g, "") })
                            setErrors((x) => ({ ...x, [`zip-${line.key}`]: "" }))
                          }}
                          className="tabular font-mono"
                        />
                        {errors[`zip-${line.key}`] ? (
                          <FieldError>{errors[`zip-${line.key}`]}</FieldError>
                        ) : (
                          <FieldDescription>Where the lines will mostly be used, for example 10001.</FieldDescription>
                        )}
                      </Field>
                      <Field data-invalid={Boolean(errors[`area-${line.key}`]) || undefined}>
                        <FieldLabel htmlFor={`area-${line.key}`}>
                          Area code{" "}
                          <span className="font-normal text-muted-foreground">(optional)</span>
                        </FieldLabel>
                        <Input
                          id={`area-${line.key}`}
                          inputMode="numeric"
                          autoComplete="off"
                          maxLength={3}
                          value={line.area}
                          aria-invalid={Boolean(errors[`area-${line.key}`]) || undefined}
                          onChange={(e) => {
                            update(line.key, { area: e.currentTarget.value.replace(/\D/g, "") })
                            setErrors((x) => ({ ...x, [`area-${line.key}`]: "" }))
                          }}
                          className="tabular font-mono"
                        />
                        {errors[`area-${line.key}`] ? (
                          <FieldError>{errors[`area-${line.key}`]}</FieldError>
                        ) : (
                          <FieldDescription>For numbers that start with it, like 212. If it is not available, you get the nearest one.</FieldDescription>
                        )}
                      </Field>
                    </div>
                  ) : null}

                  {fields.length ? (
                    <Field data-invalid={Boolean(deviceProblem) || undefined}>
                      <FieldLabel htmlFor={`devices-${line.key}`}>
                        {haveCards ? "Your SIM cards" : "Device details"}{" "}
                        <span className="font-normal text-muted-foreground">{haveCards ? "(one row per card)" : "(optional)"}</span>
                      </FieldLabel>
                      <Textarea
                        id={`devices-${line.key}`}
                        rows={3}
                        value={line.devices}
                        onChange={(e) => {
                          update(line.key, { devices: e.currentTarget.value })
                          setErrors((x) => ({ ...x, [`devices-${line.key}`]: "" }))
                        }}
                        aria-invalid={Boolean(deviceProblem) || undefined}
                        spellCheck={false}
                        className="tabular max-h-72 overflow-y-auto font-mono"
                      />
                      {deviceProblem ? (
                        <FieldError>{deviceProblem}</FieldError>
                      ) : (
                        <FieldDescription>
                          {haveCards
                            ? "One card per row: its ICCID (required), with the phone's EID before it if you have it, separated by a comma."
                            : `One SIM per row: ${fields.map((f) => deviceShortLabel[f]).join(", ")}, separated by a comma.`}
                          {devices.length
                            ? ` ${devices.length} of ${line.quantity} ${line.quantity === 1 ? "SIM" : "SIMs"} have details.`
                            : " You can also add them on the order page until the SIMs are delivered."}
                        </FieldDescription>
                      )}
                    </Field>
                  ) : null}
                </li>
              )
            })}
          </ol>
          <div className="p-5 sm:px-6">
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={lines.length >= MAX_LINES}
              onClick={() => setLines((ls) => [...ls, newLine()])}
              className="w-full sm:w-auto"
            >
              <PlusIcon weight="bold" data-icon="inline-start" />
              Add line
            </Button>
          </div>
        </FormCard>

        <FormCard>
          {physical ? (
            <FormSection
              title="Delivery address"
              description="All SIM cards in this order ship together by USPS, with one tracking number."
              cols={3}
            >
              <AddressField
                id="line1"
                label="Street address"
                value={address.line1}
                error={errors.line1}
                autoComplete="address-line1"
                onChange={(v) => setAddress((a) => ({ ...a, line1: v }))}
                wide
              />
              <AddressField
                id="line2"
                label="Suite or unit"
                optional
                value={address.line2}
                autoComplete="address-line2"
                onChange={(v) => setAddress((a) => ({ ...a, line2: v }))}
                wide
              />
              <AddressField
                id="city"
                label="City"
                value={address.city}
                error={errors.city}
                autoComplete="address-level2"
                onChange={(v) => setAddress((a) => ({ ...a, city: v }))}
              />
              <Field data-invalid={Boolean(errors.state) || undefined}>
                <FieldLabel htmlFor="state">State</FieldLabel>
                <Select
                  items={usStates.map((s) => ({
                    value: s.code,
                    label: s.name,
                  }))}
                  value={address.state || null}
                  onValueChange={(v) =>
                    setAddress((a) => ({ ...a, state: String(v ?? "") }))
                  }
                >
                  <SelectTrigger
                    id="state"
                    className="w-full"
                    aria-invalid={Boolean(errors.state) || undefined}
                  >
                    <SelectValue placeholder="Choose a state" />
                  </SelectTrigger>
                  <SelectContent>
                    {usStates.map((s) => (
                      <SelectItem key={s.code} value={s.code}>
                        {s.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {errors.state ? <FieldError>{errors.state}</FieldError> : null}
              </Field>
              <AddressField
                id="zip"
                label="ZIP code"
                value={address.zip}
                error={errors.zip}
                autoComplete="postal-code"
                inputMode="numeric"
                onChange={(v) => setAddress((a) => ({ ...a, zip: v }))}
                mono
              />
            </FormSection>
          ) : null}
          <FormSection title="Your reference" cols={1}>
            <Field data-invalid={Boolean(errors.reference) || undefined}>
              <FieldLabel htmlFor="reference">
                Reference{" "}
                <span className="font-normal text-muted-foreground">
                  (optional)
                </span>
              </FieldLabel>
              <Input
                id="reference"
                maxLength={80}
                value={reference}
                onChange={(e) => setReference(e.currentTarget.value)}
                autoComplete="off"
              />
              {errors.reference ? (
                <FieldError>{errors.reference}</FieldError>
              ) : (
                <FieldDescription>
                  Shown on your order list, for example your purchase order
                  number.
                </FieldDescription>
              )}
            </Field>
          </FormSection>
        </FormCard>
      </div>

      <aside className="flex flex-col gap-4 lg:sticky lg:top-20">
        <div className="rounded-xl border bg-card">
          <div className="p-5">
            <h2 className="type-card-title">Order summary</h2>
            <dl className="mt-4 space-y-2 text-sm">
              {priced.map(({ line, card, plan, pkg, subtotal }, i) =>
                card ? (
                  <div
                    key={line.key}
                    className="flex items-baseline justify-between gap-4"
                  >
                    <dt className="min-w-0 text-muted-foreground">
                      {card.carrier_name} SIM card x {line.quantity}
                    </dt>
                    <dd className="tabular shrink-0 font-mono">
                      {formatPrice(subtotal)}
                    </dd>
                  </div>
                ) : pkg && plan ? (
                  <div
                    key={line.key}
                    className="flex items-baseline justify-between gap-4"
                  >
                    <dt className="min-w-0 text-muted-foreground">
                      {plan.label}, {formatDays(pkg.days)} x {line.quantity}
                      {line.calling && callingOf(plan) !== null
                        ? ", calling"
                        : ""}
                    </dt>
                    <dd className="tabular shrink-0 font-mono">
                      {formatPrice(subtotal)}
                    </dd>
                  </div>
                ) : (
                  <div
                    key={line.key}
                    className="flex items-baseline justify-between gap-4"
                  >
                    <dt className="text-muted-foreground">
                      Line {i + 1}, not chosen yet
                    </dt>
                    <dd className="tabular font-mono text-muted-foreground">
                      {formatPrice(0)}
                    </dd>
                  </div>
                )
              )}
              {priced.some((p) => !p.card && p.product === "physical" && p.sim > 0) ? (
                <p className="text-xs text-muted-foreground">
                  SIM card plans include the card at your SIM card price.
                </p>
              ) : null}
              {physical ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-muted-foreground">
                    Shipping, once per order
                  </dt>
                  <dd className="tabular font-mono">
                    {shipping ? formatPrice(shipping) : "Free"}
                  </dd>
                </div>
              ) : null}
              <div className="flex items-baseline justify-between gap-4 border-t pt-3">
                <dt className="font-medium">
                  Total, <span className="tabular">{sims}</span>{" "}
                  {sims === 1 ? "SIM" : "SIMs"}
                </dt>
                <dd
                  aria-live="polite"
                  className="tabular font-mono text-2xl font-medium tracking-tight"
                >
                  {formatPrice(total)}
                </dd>
              </div>
            </dl>
          </div>
          <div className="border-t p-5">
            <WalletMeter availableCents={availableCents} orderCents={total} />
          </div>
          <div className="flex flex-col gap-3 border-t p-5 max-lg:hidden">
            {shortNotice}
            {serverError && !short ? (
              <Notice tone="danger">{serverError}</Notice>
            ) : null}
            <Button
              type="submit"
              size="xl"
              className="w-full"
              disabled={pending || !canPlace}
            >
              {placeLabel}
            </Button>
            <p className="text-xs text-muted-foreground">
              Funds are held now and taken as each SIM is delivered or shipped.
              Anything not done is returned.
            </p>
          </div>
        </div>
        <div className="flex flex-col gap-3 lg:hidden">
          {shortNotice}
          {serverError && !short ? (
            <Notice tone="danger">{serverError}</Notice>
          ) : null}
        </div>
      </aside>

      <ActionBar className="lg:col-span-full">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            Total, <span className="tabular">{sims}</span>{" "}
            {sims === 1 ? "SIM" : "SIMs"}
          </p>
          <p
            aria-hidden
            className="tabular font-mono text-xl font-medium tracking-tight"
          >
            {formatPrice(total)}
          </p>
        </div>
        <Button
          type="submit"
          size="xl"
          disabled={pending || !canPlace}
          className="flex-1"
        >
          {placeLabel}
        </Button>
      </ActionBar>
    </form>
  )
}

function AddressField({
  id,
  label,
  value,
  error,
  optional,
  wide,
  mono,
  autoComplete,
  inputMode,
  onChange,
}: {
  id: string
  label: string
  value: string
  error?: string
  optional?: boolean
  wide?: boolean
  mono?: boolean
  autoComplete: string
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"]
  onChange: (value: string) => void
}) {
  return (
    <Field
      data-invalid={Boolean(error) || undefined}
      className={wide ? "sm:col-span-full" : undefined}
    >
      <FieldLabel htmlFor={id}>
        {label}{" "}
        {optional ? (
          <span className="font-normal text-muted-foreground">(optional)</span>
        ) : null}
      </FieldLabel>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
        autoComplete={autoComplete}
        inputMode={inputMode}
        aria-invalid={Boolean(error) || undefined}
        className={mono ? "tabular font-mono" : undefined}
      />
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  )
}

function checkAddress(a: {
  line1: string
  city: string
  state: string
  zip: string
}) {
  const out: Record<string, string> = {}
  if (a.line1.trim().length < 3) out.line1 = "Enter the street address"
  if (a.city.trim().length < 2) out.city = "Enter the city"
  if (!a.state) out.state = "Choose a state"
  if (!/^\d{5}(-\d{4})?$/.test(a.zip.trim()))
    out.zip = "Enter a 5-digit US ZIP code"
  return out
}

function groupPlans(rows: DealerCatalogRow[]): PlanOption[] {
  const out: PlanOption[] = []
  const index = new Map<string, PlanOption>()
  for (const r of rows) {
    let plan = index.get(r.plan_id)
    if (!plan) {
      plan = {
        id: r.plan_id,
        label: `${orderTitle(r)}`,
        carrier: r.carrier_name,
        carrierId: r.carrier_id,
        products: planProducts({ sells_esim: r.sells_esim, sells_sim: r.sells_sim }),
        planType: r.plan_type ?? "daily",
        packages: [],
      }
      index.set(r.plan_id, plan)
      out.push(plan)
    }
    plan.packages.push({
      id: r.day_package_id,
      days: r.days,
      price_cents: r.price_cents,
    })
  }
  return out
}
