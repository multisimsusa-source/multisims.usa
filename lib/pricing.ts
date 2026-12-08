import { formatDays, orderTitle } from "@/lib/format"
import type { Order } from "@/lib/types"

/**
 * One place for the order total, used by checkout (browser and server), the order page
 * and the emails, so every screen adds up the same way:
 *
 *   plan        = (day package + international calling) x quantity
 *   SIM cards   = SIM card price x quantity          (physical only)
 *   shipping    = flat, once per order                (physical only)
 *   network fee = flat, once per order                (every order)
 *   discount    = a code's share of plan + calling + SIM cards, never shipping or the network fee
 */
export type PriceInput = {
  unitCents: number
  addonCents: number
  quantity: number
  physical: boolean
  simCardCents: number
  shippingCents: number
  networkFeeCents: number
  discountCents?: number
}

/** The part of an order a discount code can come off: plan, calling and SIM cards. */
export function discountableCents(p: Pick<PriceInput, "unitCents" | "addonCents" | "quantity" | "physical" | "simCardCents">) {
  return (p.unitCents + p.addonCents) * p.quantity + (p.physical ? p.simCardCents * p.quantity : 0)
}

export type DiscountRule = { kind: "percent" | "fixed"; value: number }

/** What a code takes off: a percent rounded to the cent, or a fixed amount up to the whole base. */
export function discountFor(rule: DiscountRule, baseCents: number) {
  if (rule.kind === "percent") return Math.min(baseCents, Math.round((baseCents * rule.value) / 100))
  return Math.min(baseCents, rule.value)
}

export function orderTotal(p: PriceInput) {
  const plan = (p.unitCents + p.addonCents) * p.quantity
  const simCards = p.physical ? p.simCardCents * p.quantity : 0
  const shipping = p.physical ? p.shippingCents : 0
  return plan + simCards + shipping + p.networkFeeCents - (p.discountCents ?? 0)
}

export type PriceLine = { key: string; label: string; cents: number }

type LineSource = Pick<
  Order,
  | "kind" | "carrier_name" | "plan_name" | "days" | "quantity" | "product_type" | "addon_name"
  | "unit_price_cents" | "addon_price_cents" | "sim_card_price_cents" | "shipping_cents" | "network_fee_cents"
> &
  Partial<Pick<Order, "discount_cents" | "discount_code">>

/** The lines of an order as stored on it. Lines that do not apply are left out. */
export function orderLines(o: LineSource): PriceLine[] {
  // A refill or a card's activation posts nothing: no SIM card or shipping lines.
  const physical = o.product_type === "physical" && (o.kind === "line" || o.kind === "card_only")
  // A service is its fee per number; a SIM card on its own has no plan line: the card is the product.
  const lines: PriceLine[] =
    o.kind === "service"
      ? [{ key: "service", label: `${orderTitle(o)} x ${o.quantity}`, cents: o.unit_price_cents * o.quantity }]
      : o.days === null
      ? [{ key: "sim", label: `${orderTitle(o)} x ${o.quantity}`, cents: o.sim_card_price_cents * o.quantity }]
      : [{ key: "plan", label: `${orderTitle(o)}, ${formatDays(o.days)} x ${o.quantity}`, cents: o.unit_price_cents * o.quantity }]
  if (o.addon_name) lines.push({ key: "addon", label: `${o.addon_name} x ${o.quantity}`, cents: o.addon_price_cents * o.quantity })
  if (physical && o.days !== null && o.sim_card_price_cents > 0) lines.push({ key: "sim", label: `SIM card x ${o.quantity}`, cents: o.sim_card_price_cents * o.quantity })
  if (physical) lines.push({ key: "shipping", label: "Shipping", cents: o.shipping_cents })
  if (o.network_fee_cents > 0) lines.push({ key: "network", label: "Network fee", cents: o.network_fee_cents })
  if (o.discount_cents) lines.push({ key: "discount", label: `Discount${o.discount_code ? ` (${o.discount_code})` : ""}`, cents: -o.discount_cents })
  return lines
}

/** Whole dollars, rounded up: "Minimum order is $21." reads better than $20.03. */
export function roundUpToDollar(cents: number) {
  return Math.ceil(cents / 100) * 100
}

/** The checkout block message, with the minimum actually in use. */
export function minimumOrderMessage(minimumCents: number, hint = "Add more days or another SIM.") {
  return `Minimum order is $${(minimumCents / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}. ${hint}`
}

/** What a customer pays for a day package: the sale price when it is lower, else the price. */
export function paidCents(p: { price_cents: number; sale_price_cents: number | null }) {
  return p.sale_price_cents !== null && p.sale_price_cents < p.price_cents ? p.sale_price_cents : p.price_cents
}

/** International calling with its price per carrier (see getIntlCallingAddon). */
export type CallingAddon = {
  id: string
  code: string
  name: string
  description: string
  /** The general price, for carriers without their own. */
  price_cents: number
  /** Carriers with their own price; null: calling is not offered on that carrier. */
  carrier_prices: Record<string, number | null>
}

/** What a customer pays for calling on a carrier, per SIM; null when it is not offered there. */
export function callingPriceFor(addon: CallingAddon | null | undefined, carrierId: string | null | undefined): number | null {
  if (!addon || !carrierId) return null
  return carrierId in addon.carrier_prices ? addon.carrier_prices[carrierId] : addon.price_cents
}

/** The lowest calling price on any carrier, for "from $X" copy; null when offered nowhere. */
export function lowestCallingPrice(addon: CallingAddon | null | undefined, carrierIds: string[]): number | null {
  const prices = carrierIds.map((id) => callingPriceFor(addon, id)).filter((p): p is number => p !== null)
  return prices.length ? Math.min(...prices) : null
}
