"use client"

import { callingPriceFor, type CallingAddon } from "@/lib/pricing"
import * as React from "react"
import Link from "next/link"
import { ArrowRightIcon, PhoneIcon } from "@phosphor-icons/react"

import { buttonVariants } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { PriceWithSale } from "@/components/patterns/price-with-sale"
import { CallingDestinations } from "@/components/site/calling-destinations"
import { formatDays, formatPrice, planProducts, productTypeLabel } from "@/lib/format"
import type { CatalogPlan, ProductType } from "@/lib/types"
import { cn } from "@/lib/utils"

type Props = {
  plan: Pick<CatalogPlan, "slug" | "name" | "packages" | "sells_esim" | "sells_sim" | "carrier">
  addon: CallingAddon | null
  /** Compact is the home-page preview; full is the plan page. */
  variant?: "full" | "compact"
  defaultDays?: number
  /** Show "See where you can call" under the calling switch. */
  callingList?: boolean
  /** What checkout adds per product, for example "Plus the SIM card ($5.00) at checkout." */
  extras?: Partial<Record<ProductType, string>>
  className?: string
}

export function PlanConfigurator({ plan, addon: callingAddon, variant = "full", defaultDays = 30, callingList, extras, className }: Props) {
  // International calling costs what this plan's carrier charges; hidden when not offered there.
  const callingCents = callingPriceFor(callingAddon, plan.carrier.id)
  const addon = callingCents === null ? null : callingAddon
  const groupId = React.useId()
  const packages = plan.packages
  const initial = packages.find((p) => p.days === defaultDays) ?? packages[0]
  const [packageId, setPackageId] = React.useState(initial.id)
  const [intl, setIntl] = React.useState(false)
  // A plan sold both ways: the buyer picks (full page only; the home preview sells the first).
  const products = planProducts(plan)
  const [product, setProduct] = React.useState<ProductType>(products[0] ?? "esim")
  const choose = products.length > 1 && variant === "full"

  const selected = packages.find((p) => p.id === packageId) ?? initial
  const total = selected.price_cents + (intl && addon ? callingCents! : 0)
  const checkoutHref = `/checkout?plan=${plan.slug}&days=${selected.days}${intl ? "&intl=1" : ""}${products.length > 1 ? `&product=${product}` : ""}`
  const compact = variant === "compact"

  return (
    <div className={cn("flex flex-col gap-6", className)}>
      {choose ? (
        <fieldset>
          <legend className="mb-3 text-sm font-medium">eSIM or SIM card?</legend>
          <div className="grid grid-cols-2 gap-2">
            {products.map((type) => (
              <label
                key={type}
                className={cn(
                  "flex min-h-11 cursor-pointer items-center justify-center rounded-md border text-sm font-medium transition-colors",
                  "has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                  product === type ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted"
                )}
              >
                <input
                  type="radio"
                  name={`${groupId}-product`}
                  value={type}
                  checked={product === type}
                  onChange={() => setProduct(type)}
                  className="sr-only"
                />
                {productTypeLabel[type]}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      <fieldset>
        <legend className="mb-3 text-sm font-medium">How many days?</legend>
        <div
          className={cn(
            "grid grid-cols-3 gap-2 sm:grid-cols-4",
            // The home hero card is narrow on desktop; four tiles would wrap "7 days".
            compact && "lg:grid-cols-3"
          )}
        >
          {packages.map((pkg) => {
            const checked = pkg.id === packageId
            return (
              <label
                key={pkg.id}
                className={cn(
                  "sim-cut relative flex min-h-16 cursor-pointer flex-col justify-center rounded-md px-3 py-2.5 transition-colors duration-150 [--sim-cut:12px]",
                  "has-focus-visible:ring-3 has-focus-visible:ring-ring/50 has-focus-visible:ring-inset",
                  checked
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-foreground hover:bg-accent dark:hover:bg-secondary"
                )}
              >
                <input
                  type="radio"
                  name={groupId}
                  value={pkg.id}
                  checked={checked}
                  onChange={() => setPackageId(pkg.id)}
                  className="sr-only"
                />
                <span className="text-sm font-semibold leading-tight">{formatDays(pkg.days)}</span>
                <span
                  className={cn(
                    "font-mono text-xs tabular",
                    checked ? "text-primary-foreground/75" : "text-muted-foreground"
                  )}
                >
                  <PriceWithSale cents={pkg.price_cents} regularCents={pkg.regular_price_cents} regularClassName={checked ? "text-primary-foreground/80" : undefined} />
                </span>
              </label>
            )
          })}
        </div>
      </fieldset>

      {addon ? (
        <label
          htmlFor={`${groupId}-intl`}
          className="flex cursor-pointer items-center gap-4 rounded-lg border p-4 transition-colors hover:border-foreground/20"
        >
          <span aria-hidden className="inline-flex size-9 shrink-0 items-center justify-center rounded-md bg-muted">
            <PhoneIcon weight="bold" className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">
              Add {addon.name.toLowerCase()}{" "}
              <span className="font-mono font-normal text-muted-foreground tabular">
                +{formatPrice(callingCents!)}
              </span>
            </span>
            {!compact && addon.description ? (
              <span className="mt-0.5 block text-sm text-muted-foreground">{addon.description}</span>
            ) : null}
          </span>
          <Switch id={`${groupId}-intl`} checked={intl} onCheckedChange={setIntl} />
        </label>
      ) : null}
      {addon && callingList && !compact ? <CallingDestinations className="-mt-4 self-start" /> : null}

      <div className="flex flex-col gap-4 border-t pt-5 sm:flex-row sm:items-center sm:justify-between">
        <div aria-live="polite">
          <p className="text-sm text-muted-foreground">
            {formatDays(selected.days)}
            {intl && addon ? ` with ${addon.name.toLowerCase()}` : ""}
          </p>
          <p className="font-mono text-3xl font-medium tracking-tight tabular">{formatPrice(total)}</p>
          {selected.regular_price_cents ? (
            <p className="mt-0.5 text-sm text-success-ink">
              Sale price. You save <span className="font-mono tabular">{formatPrice(selected.regular_price_cents - selected.price_cents)}</span>
            </p>
          ) : null}
          {extras?.[product] ? <p className="mt-1 text-xs text-muted-foreground">{extras[product]}</p> : null}
        </div>
        <Link
          href={checkoutHref}
          className={cn(buttonVariants({ size: "lg" }), "h-12 w-full px-6 text-base sm:w-auto")}
        >
          Buy now
          <ArrowRightIcon weight="bold" data-icon="inline-end" />
        </Link>
      </div>
    </div>
  )
}
