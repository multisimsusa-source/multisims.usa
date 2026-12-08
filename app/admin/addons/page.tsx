import type { Metadata } from "next"
import { Suspense } from "react"

import { AdminPageHeader } from "@/components/admin/page-header"
import { FormSkeleton } from "@/components/admin/skeletons"
import { listAddons } from "@/lib/admin/queries"
import { createClient } from "@/lib/supabase/server"
import { AddonForm } from "./addon-form"
import { CarrierCallingRow } from "./carrier-calling-row"
import { DestinationsPanel } from "./destinations-panel"

export const metadata: Metadata = { title: "Add-ons" }

export default function AddonsPage() {
  return (
    <>
      <AdminPageHeader
        title="Add-ons"
        description="Customers switch add-ons on at checkout. International calling is the only add-on for now; each carrier can have its own price below."
      />
      <Suspense fallback={<FormSkeleton sections={1} />}>
        <Addons />
      </Suspense>
    </>
  )
}

async function Addons() {
  const addons = await listAddons()
  const calling = addons.find((a) => a.code === "intl_calling")
  const supabase = await createClient()
  const [{ data: destinations }, { data: carriers }, { data: carrierPrices }] = await Promise.all([
    calling
      ? supabase.from("addon_destinations").select("name, minutes_cap").eq("addon_id", calling.id).order("display_order").order("name").limit(5000)
      : Promise.resolve({ data: [] as { name: string; minutes_cap: number | null }[] }),
    supabase.from("carriers").select("id, name").eq("active", true).order("display_order").order("name"),
    calling
      ? supabase.from("carrier_addon_prices").select("carrier_id, price_cents, wholesale_price_cents, active").eq("addon_id", calling.id)
      : Promise.resolve({ data: [] as { carrier_id: string; price_cents: number; wholesale_price_cents: number | null; active: boolean }[] }),
  ])
  const ownPrice = new Map((carrierPrices ?? []).map((r) => [r.carrier_id as string, r]))
  return (
    <div className="flex flex-col gap-6">
      {addons.map((addon) => (
        <AddonForm key={`${addon.id}-${addon.price_cents}`} addon={addon} />
      ))}
      {calling && carriers?.length ? (
        <section aria-labelledby="calling-carriers" className="flex flex-col gap-3">
          <div>
            <h2 id="calling-carriers" className="type-section-title">
              International calling by carrier
            </h2>
            <p className="mt-1 max-w-[65ch] text-sm text-muted-foreground">
              Each carrier can have its own price for customers and for dealers, or calling switched off. A carrier with empty boxes
              uses the general prices above. A dealer can also have their own price per carrier on their page under Dealers.
            </p>
          </div>
          <div className="divide-y rounded-xl border bg-background">
            {carriers.map((c) => {
              const own = ownPrice.get(c.id)
              return (
                <CarrierCallingRow
                  key={`${c.id}-${own?.price_cents ?? "general"}-${own?.wholesale_price_cents ?? ""}-${own?.active ?? ""}`}
                  addonId={calling.id}
                  carrierId={c.id}
                  carrierName={c.name}
                  own={own ? { price_cents: own.price_cents, wholesale_price_cents: own.wholesale_price_cents, active: own.active } : null}
                  general={{ price_cents: calling.price_cents, wholesale_price_cents: calling.wholesale_price_cents }}
                />
              )
            })}
          </div>
        </section>
      ) : null}
      {calling ? <DestinationsPanel addonId={calling.id} destinations={destinations ?? []} /> : null}
    </div>
  )
}
