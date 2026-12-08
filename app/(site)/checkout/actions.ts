"use server"

import { after } from "next/server"
import { redirect } from "next/navigation"
import { z } from "zod"

import { notifyAwaitingPayment, notifyOrderPaid } from "@/lib/notify"
import { MAX_QUANTITY } from "@/lib/orders"
import { getPaymentProvider, invoiceUrlForOrder, minimumOrderCents } from "@/lib/payments"
import { findDiscountCode } from "@/lib/discounts"
import { discountableCents, discountFor, minimumOrderMessage, orderTotal, type DiscountRule } from "@/lib/pricing"
import { addDays, EARLIEST_START_DAYS } from "@/lib/plan-dates"
import { rateLimit } from "@/lib/rate-limit"
import { clientIp } from "@/lib/request"
import { createServiceClient } from "@/lib/supabase/service"
import { checkDevice, checkoutDeviceFields, tidyDevice, type DeviceField, type DeviceValues, type PlanType } from "@/lib/device"
import type { Order } from "@/lib/types"
import { usStateCodes } from "@/lib/us-states"

const base = z.object({
  // Empty for a SIM card on its own: then `card` names the carrier.
  plan: z.string().max(120).default(""),
  card: z.string().max(120).default(""),
  days: z.union([z.literal(""), z.coerce.number().int().min(1).max(365)]).default(""),
  intl: z.boolean(),
  quantity: z.coerce.number().int().min(1, "At least 1").max(MAX_QUANTITY, `Up to ${MAX_QUANTITY} per order`),
  name: z.string().trim().min(2, "Enter your full name").max(120, "Keep your name under 120 characters"),
  email: z.email("Enter a valid email address").max(200, "Keep the email under 200 characters"),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9 ()-]{6,24}$/, "Enter a phone number with country code, for example +94 77 123 4567")
    // Real digits, not only brackets or dashes: 7 to 15, as phone numbers are.
    .refine((v) => {
      const digits = v.replace(/\D/g, "").length
      return digits >= 7 && digits <= 15
    }, "Enter a phone number with country code, for example +94 77 123 4567"),
  zip: z.string().trim().regex(/^[0-9]{5}$/, "Enter a 5-digit US ZIP code"),
  area_code: z.union([z.literal(""), z.string().trim().regex(/^[2-9][0-9]{2}$/, "Enter 3 digits, for example 212")]),
})

const address = z.object({
  line1: z.string().trim().min(3, "Enter the street address").max(120),
  line2: z.string().trim().max(120),
  city: z.string().trim().min(2, "Enter the city").max(80),
  state: z.string().refine((s) => usStateCodes.has(s), "Choose a state"),
  ship_zip: z.string().trim().regex(/^[0-9]{5}(-[0-9]{4})?$/, "Enter a US ZIP code"),
  plan_start: z.enum(["on_receipt", "on_date"], "Choose when your plan should start"),
  activate_on: z.string(),
})

/** A device field for one SIM, for example imei_2. */
type DeviceKey = `${DeviceField}_${number}`
export type CheckoutField = keyof z.infer<typeof base> | keyof z.infer<typeof address> | DeviceKey

/** Today in the US (where lines are activated), as YYYY-MM-DD. */
function usToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date())
}

/** A start date from today up to a year ahead, or an error message. */
function checkStartDate(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "Choose the date your plan should start"
  const today = usToday()
  if (value < addDays(today, EARLIEST_START_DAYS)) return `Choose a date at least ${EARLIEST_START_DAYS} days away: the SIM card needs time to arrive`
  if (value > addDays(today, 365)) return "Choose a date within the next year"
  return null
}
/** A carrier's SIM card price: its own card row, or the old flat price when it has none. */
async function simCardPrice(carrierId: string, known: { price_cents: number } | undefined, fallback: number) {
  if (known) return known.price_cents
  const { data } = await createServiceClient().from("sim_cards").select("price_cents").eq("carrier_id", carrierId).maybeSingle()
  return data?.price_cents ?? fallback
}

export type CheckoutState = {
  status: "idle" | "error"
  message?: string
  fieldErrors?: Partial<Record<CheckoutField, string>>
  values?: Record<string, string>
}

/**
 * Places an order. Prices are always re-read from the database, never taken from the
 * form. The order waits for payment and the buyer goes to the provider's payment page;
 * it reaches the agent queue only when the provider's webhook confirms payment. With no
 * provider configured (development), it goes straight to the queue.
 */
export async function placeOrder(_prev: CheckoutState, formData: FormData): Promise<CheckoutState> {
  const values = Object.fromEntries(
    [...formData.entries()].filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v)])
  )
  // Honeypot: people never fill this hidden field.
  if (values.company) return { status: "error", message: "Something went wrong. Please try again.", values }

  // A SIM card with no plan has no number to match yet: no ZIP or area code.
  const cardOnlyForm = (values.plan ?? "") === ""
  const parsed = (cardOnlyForm ? base.extend({ zip: z.literal("").catch(""), area_code: z.literal("").catch("") }) : base).safeParse({
    ...values,
    intl: values.intl === "on" || values.intl === "1",
  })
  const fieldErrors: CheckoutState["fieldErrors"] = {}
  if (!parsed.success) {
    for (const issue of parsed.error.issues) fieldErrors[issue.path[0] as CheckoutField] ??= issue.message
  }

  const db = createServiceClient()
  const slug = values.plan ?? ""
  const cardOnly = slug === ""
  const [{ data: plan }, { data: cardCarrier }, { data: settings }, { data: addon }] = await Promise.all([
    cardOnly
      ? Promise.resolve({ data: null })
      : db
          .from("plans")
          .select("id, name, product_type, sells_esim, sells_sim, plan_type, published, carrier:carriers!inner(id, name, active), packages:day_packages(id, days, price_cents, sale_price_cents, active)")
          .eq("slug", slug)
          .maybeSingle(),
    cardOnly
      ? db.from("carriers").select("id, name, active, card:sim_cards!inner(price_cents, active)").eq("slug", (values.card ?? "").slice(0, 120)).maybeSingle()
      : Promise.resolve({ data: null }),
    db.from("settings").select("shipping_fee_cents, sim_card_price_cents, network_fee_cents, min_order_cents").maybeSingle(),
    db.from("addons").select("id, name, price_cents").eq("code", "intl_calling").eq("active", true).maybeSingle(),
  ])

  type Card = { price_cents: number; active: boolean }
  const card = cardCarrier?.card as unknown as Card | Card[] | undefined
  const cardRow = Array.isArray(card) ? card[0] : card
  const carrier = (cardOnly ? cardCarrier : plan?.carrier) as unknown as { id: string; name: string; active: boolean } | undefined
  const pkg = plan?.packages.find((p) => p.active && p.days === Number(values.days))
  if (cardOnly) {
    if (!carrier?.active || !cardRow?.active) {
      return { status: "error", message: "This SIM card is no longer on sale. Go back and choose again.", values }
    }
  } else if (!plan || !plan.published || !carrier?.active || !pkg) {
    return { status: "error", message: "This plan or day package is no longer on sale. Go back and choose again.", values }
  }

  // The product the buyer chose, checked against what the plan is sold as.
  const wantsSim = values.product === "physical" || (values.product !== "esim" && !plan?.sells_esim)
  if (plan && (wantsSim ? !plan.sells_sim : !plan.sells_esim)) {
    return { status: "error", message: "This plan is not sold that way any more. Go back and choose again.", values }
  }
  const physical = cardOnly || wantsSim
  let shipping: z.infer<typeof address> | null = null
  if (physical) {
    // A card on its own has no plan to start.
    const a = address.safeParse({ plan_start: "on_receipt", activate_on: "", ...values, ...(cardOnly ? { plan_start: "on_receipt", activate_on: "" } : {}) })
    if (a.success) {
      shipping = a.data
      if (!cardOnly && a.data.plan_start === "on_date") {
        const dateError = checkStartDate(a.data.activate_on)
        if (dateError) fieldErrors.activate_on = dateError
      }
    } else for (const issue of a.error.issues) fieldErrors[issue.path[0] as CheckoutField] ??= issue.message
  }

  // Phone details, one group per SIM: optional, checked only when filled.
  const devices: DeviceValues[] = []
  if (plan && parsed.success) {
    const fields = checkoutDeviceFields(plan.plan_type as PlanType, physical ? "physical" : "esim")
    for (let n = 1; n <= parsed.data.quantity; n++) {
      const sim: DeviceValues = {}
      for (const f of fields) {
        const value = tidyDevice(values[`${f}_${n}`] ?? "")
        const problem = checkDevice(f, value)
        if (problem) fieldErrors[`${f}_${n}`] = problem
        else if (value) sim[f] = value
      }
      devices.push(sim)
    }
  }

  if (!parsed.success || Object.keys(fieldErrors).length) {
    return { status: "error", message: "Please check the highlighted fields.", fieldErrors, values }
  }

  const input = parsed.data
  // Calling comes with a plan; a card on its own has none.
  // Calling costs what this carrier charges for it; not offered on the carrier: left out.
  const callingCents = addon && !cardOnly && carrier ? ((await db.rpc("addon_price_for_carrier", { p_code: "intl_calling", p_carrier_id: carrier.id })).data as number | null) : null
  const useAddon = input.intl && addon && !cardOnly && callingCents !== null ? { ...addon, price_cents: callingCents } : null
  const shippingCents = physical ? (settings?.shipping_fee_cents ?? 0) : 0
  // The carrier's card price; a carrier without a card row keeps the old flat price.
  const simCardCents = physical ? await simCardPrice(carrier!.id, cardRow, settings?.sim_card_price_cents ?? 0) : 0
  const networkFeeCents = settings?.network_fee_cents ?? 0
  // The sale price, when the package is on sale.
  const unitCents = !pkg ? 0 : pkg.sale_price_cents !== null && pkg.sale_price_cents < pkg.price_cents ? pkg.sale_price_cents : pkg.price_cents
  const priceInput = { unitCents, addonCents: useAddon?.price_cents ?? 0, quantity: input.quantity, physical, simCardCents }

  let discount: { id: string; code: string; cents: number } | null = null
  if (values.discount_code?.trim()) {
    // Code tries share the code check's limit, so codes cannot be guessed through this form.
    if (!(await rateLimit(`discount:${await clientIp()}`, 20, 10 * 60_000)).ok) {
      return { status: "error", message: "Too many code tries. Wait a few minutes, or remove the code.", values }
    }
    const found = await findDiscountCode(values.discount_code, carrier!.id)
    if (!found.ok) return { status: "error", message: `${found.error}. Remove it or try another code.`, values }
    discount = { id: found.code.id, code: found.code.code, cents: discountFor(found.code as DiscountRule, discountableCents(priceInput)) }
  }

  const total = orderTotal({ ...priceInput, shippingCents, networkFeeCents, discountCents: discount?.cents ?? 0 })

  // Below the minimum the payment provider refuses the payment, and a payment it refuses
  // usually cannot be refunded: stop here, before any order or invoice exists.
  const minimum = await minimumOrderCents(settings?.min_order_cents ?? 0)
  if (total < minimum) {
    return { status: "error", message: minimumOrderMessage(minimum, cardOnly ? "Add more SIM cards or a plan." : undefined), values }
  }

  // Counted only for orders that passed every check: typos never lock out a shared Wi-Fi.
  if (!(await rateLimit(`checkout:${await clientIp()}`, 8, 10 * 60_000)).ok) {
    return { status: "error", message: "Too many orders from this connection. Please wait a few minutes.", values }
  }

  const { data: order, error } = await db
    .from("orders")
    .insert({
      channel: "website",
      customer_name: input.name,
      customer_email: input.email.toLowerCase(),
      customer_phone: input.phone,
      zip_code: input.zip || null,
      area_code: input.area_code || null,
      shipping_address: shipping
        ? { line1: shipping.line1, line2: shipping.line2 || undefined, city: shipping.city, state: shipping.state, zip: shipping.ship_zip }
        : null,
      kind: cardOnly ? "card_only" : "line",
      carrier_id: carrier!.id,
      plan_id: plan?.id ?? null,
      day_package_id: pkg?.id ?? null,
      addon_id: useAddon?.id ?? null,
      carrier_name: carrier!.name,
      plan_name: plan?.name ?? null,
      product_type: physical ? "physical" : "esim",
      days: pkg?.days ?? null,
      addon_name: useAddon?.name ?? null,
      quantity: input.quantity,
      unit_price_cents: unitCents,
      addon_price_cents: useAddon?.price_cents ?? 0,
      shipping_cents: shippingCents,
      sim_card_price_cents: simCardCents,
      network_fee_cents: networkFeeCents,
      total_cents: total,
      discount_code_id: discount?.id ?? null,
      discount_code: discount?.code ?? null,
      discount_cents: discount?.cents ?? 0,
      plan_start: shipping && !cardOnly ? shipping.plan_start : null,
      activate_on: shipping && !cardOnly && shipping.plan_start === "on_date" ? shipping.activate_on : null,
    })
    .select("*")
    .single()
  if (error || !order) {
    console.error("[checkout] order insert failed", error)
    return { status: "error", message: "We could not place your order. Please try again.", values }
  }

  const items = Array.from({ length: input.quantity }, (_, i) => ({
    order_id: order.id,
    seq: i + 1,
    imei: devices[i]?.imei ?? null,
    eid: devices[i]?.eid ?? null,
  }))
  const { error: itemsError } = await db.from("order_items").insert(items)
  if (itemsError) {
    console.error("[checkout] order items insert failed", itemsError)
    await db.from("orders").delete().eq("id", order.id)
    return { status: "error", message: "We could not place your order. Please try again.", values }
  }

  const provider = getPaymentProvider()
  if (!provider) {
    const { error: queueError } = await db.rpc("mark_order_paid", { p_order_id: order.id, p_payment_status: "not_required" })
    if (queueError) {
      console.error("[checkout] could not queue order", queueError)
      await db.from("orders").delete().eq("id", order.id)
      return { status: "error", message: "We could not place your order. Please try again.", values }
    }
    after(() => notifyOrderPaid(order.id))
    redirect(`/order/${order.public_token}?placed=1`)
  }

  after(() => notifyAwaitingPayment(order.id))
  let invoiceUrl: string | null = null
  try {
    invoiceUrl = await invoiceUrlForOrder(provider, order as Order)
  } catch (err) {
    // The order is saved: its page offers the payment again.
    console.error("[checkout] could not open an invoice", err)
  }
  redirect(invoiceUrl ?? `/order/${order.public_token}?pay=error`)
}

export type DiscountCheck = { ok: true; code: string; kind: "percent" | "fixed"; value: number } | { ok: false; error: string }

/** Checks a code typed at checkout or on the refill page so the total can show it. Placing the order checks it again. */
export async function checkDiscountCode(code: string, carrierSlug: string): Promise<DiscountCheck> {
  if (!(await rateLimit(`discount:${await clientIp()}`, 20, 10 * 60_000)).ok) return { ok: false, error: "Too many tries. Wait a few minutes." }
  const db = createServiceClient()
  const { data: carrier } = await db.from("carriers").select("id").eq("slug", carrierSlug.slice(0, 120)).eq("active", true).maybeSingle()
  if (!carrier) return { ok: false, error: "This carrier is no longer on sale" }
  const found = await findDiscountCode(code, carrier.id)
  if (!found.ok) return found
  return { ok: true, code: found.code.code, kind: found.code.kind, value: found.code.value }
}
