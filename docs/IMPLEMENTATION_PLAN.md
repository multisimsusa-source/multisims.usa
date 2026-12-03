# MultiSims USA - Implementation Plan (Version One)

Derived from `MultiSims_USA_Developer_Brief.docx` (2 Oct 2026). Three milestones, each ending in a client demo run against its checklist. Run the checklist yourself before reporting a milestone ready.

| Milestone | Scope | Target |
|---|---|---|
| M1 | Public website, plan system, admin catalogue, SEO foundation | ~9 Oct 2026 |
| M2 | Checkout (payment deferred), orders, agent portal, alerts, customer order page, tickets and replacements | ~21 Oct 2026 |
| M3 | Dealer portal and wallet, reviews, dashboard and reports, launch | 28 Oct 2026 |

## Architecture

- **App**: Next.js 16 App Router, TypeScript, Cache Components on. One codebase, four sides split by route group:
  - `app/(site)/*` public website (static shell, cached catalogue reads)
  - `app/portal/login` shared login for admin, agents, dealers
  - `app/admin/*` admin portal (role `admin`)
  - `app/agent/*` agent portal (M2, role `agent`)
  - `app/dealer/*` dealer portal (M3, role `dealer`)
- **Data**: Supabase Postgres + Auth + Storage (+ Realtime in M2). Migrations in `supabase/migrations/`, local stack via `supabase start`, pushed to the client's project with `supabase db push` once linked.
- **Freshness**: public reads are `'use cache'` functions tagged `catalog`; every admin mutation is a Server Action that calls `updateTag('catalog')`, so the public site updates on the next request with no rebuild.
- **Security**: RLS on every table. The public has no table access; public pages read through server-only code. Admin writes go through the signed-in user's session so RLS (`is_admin()`) enforces the role a second time. `proxy.ts` only does optimistic redirects.
- **UI**: shadcn/ui (base-luma, Base UI) + Tailwind v4, Phosphor icons, Geist / Funnel Display / Geist Mono, light and dark tokens. Design rules in `CLAUDE.md`.
- **Next-phase seams**: `carriers.fulfilment_mode` (`manual` | `api`) stored now; payments behind a `PaymentProvider` interface in M2.

## Data model (M1 tables marked *)

| Table | Key columns |
|---|---|
| profiles * | id (auth user), role (admin, agent, dealer), full_name, email, active |
| carriers * | name, slug, logo_path, display_order, fulfilment_mode, active |
| plans * | carrier_id, name, slug, product_type (esim, physical), talk, sms, data_gb (null = unlimited), hotspot_gb, network, slowdown_after_gb, slowdown_speed, countries_covered[], summary, description, published, display_order |
| day_packages * | plan_id, days, price_cents, wholesale_price_cents, active (unique plan + days) |
| addons * | code, name, description, price_cents, wholesale_price_cents, active (only `intl_calling` in scope) |
| settings * | singleton: owner_email, unclaimed_alert_minutes (5), shipping_fee_cents (0), replacement_needs_approval (false), max_replacements_per_order (2) |
| dealer_prices | M3 |
| orders, order_items, payments | M2 |
| tickets, ticket_types | M2 |
| wallet_ledger | M3 |
| reviews | M3 |

Storage buckets: `carrier-logos` (public, M1), `esim-qr` (private, signed URLs, M2), `ticket-screenshots` (private, M2).

---

## Milestone 1: Website and plan system

### Step 1. Foundation
1. Install deps: `@supabase/supabase-js`, `@supabase/ssr`, `@phosphor-icons/react`, `zod`, `server-only`.
2. Enable `cacheComponents` in `next.config.ts`; allow Supabase storage host in `images.remotePatterns`.
3. `supabase init`, local stack, `.env.example` + `.env.local`.
4. Design tokens in `app/globals.css` (light + dark), fonts in root layout, shadcn components customised (button, input, label, select, switch, textarea, table, dialog, badge, card, separator, sheet, dropdown, sonner, tabs, accordion).
5. Switch shadcn `iconLibrary` to Phosphor.

### Step 2. Database
1. Migration `0001_catalog.sql`: enums, tables above, `updated_at` triggers, `is_admin()` helper, RLS policies (admin full access, no anon access), `carrier-logos` bucket + storage policies.
2. `supabase/seed.sql`: T-Mobile, Verizon, AT&T, Lycamobile, Mint Mobile, Ultra Mobile; 2-3 plans each with realistic details; day packages 1, 7, 10, 14, 21, 30, 60; international calling add-on; all prices obviously dummy: exactly $1.00 per day plus a whole-dollar plan step (1 day $1, 30 days $30), international calling $5.00. No reviews, ever.
3. `scripts/create-admin.ts`: creates the admin auth user + profile via the service role.

### Step 3. Data layer
1. `lib/supabase/server.ts` (session client via cookies), `lib/supabase/admin.ts` (service role, server-only), `lib/supabase/browser.ts`.
2. `lib/catalog.ts`: cached reads (`getCarriers`, `getPublishedPlans`, `getPlanBySlug`, `getAddons`) tagged `catalog`.
3. `lib/auth.ts`: `getSessionProfile()`, `requireRole('admin')`.
4. `lib/money.ts`, `lib/plan-format.ts` for display formatting.

### Step 4. Public website (`app/(site)`)
1. Layout: sticky nav (wordmark, Plans, About, FAQ, Contact, Portal Login), mobile sheet menu, footer.
2. Home: hero (US SIM / eSIM offer + primary CTA), carrier logo strip ("Trusted network partners", from carriers table), eSIM vs physical SIM as two separate products, featured plans, how it works, FAQ teaser. No destinations, experiences, blog, hot picks, or reviews.
3. Plans listing: filter by product type (eSIM / SIM) and carrier via search params; plan cards with "from" price.
4. Plan page: carrier, product type, details grid (talk, text, data, hotspot, speed + slowdown, countries), description, day package selector, international calling toggle, live price, Buy button to placeholder `/checkout` page (M2 replaces it). Product JSON-LD with offers.
5. About, FAQ (accordion, FAQPage JSON-LD), Contact (form, rate-limited server action; emails via Resend when configured, Turnstile when keys present).
6. Mobile layout checked at 375px first.

### Step 5. Auth and portal shell
1. `/portal/login`: email + password via Supabase Auth, redirect by role.
2. `proxy.ts`: optimistic redirect of `/admin`, `/agent`, `/dealer` to login when no session cookie.
3. Placeholder `/agent` and `/dealer` pages ("coming in this release") behind role checks.

### Step 6. Admin catalogue (`app/admin`)
1. Shell: sidebar (Overview, Carriers, Plans, Add-ons; Settings arrives in M2), mobile-friendly.
2. Carriers: list with order, create, rename, logo upload, display order up/down, fulfilment mode (manual; api visible but disabled), active toggle, remove (blocked while plans exist? no: cascade warns and removes its plans from the site).
3. Plans: list filterable by carrier and type; create/edit form with every detail field, description, publish/withdraw.
4. Day packages inside the plan editor: add any length in days with price (and wholesale price stored for M3), edit, remove.
5. Add-ons: international calling name, description, price, active.
6. Every action revalidates `catalog`; toasts confirm; validation via zod with inline errors.

### Step 7. SEO foundation
1. Unique `metadata` per page, `metadataBase`, canonical URLs.
2. `app/sitemap.ts` (static pages + every published plan), `app/robots.ts` (disallow portals).
3. Open Graph + Twitter tags, generated `opengraph-image`.
4. JSON-LD: Organization (root), Product + Offer/AggregateOffer (plan pages), FAQPage.
5. Static shell for every public page; `next/image` for logos; no heavy client bundles (only the price selector, nav sheet and forms are client components).

### Step 8. Verify (M1 demo checklist, on a phone viewport)
- [x] Admin adds a carrier and a plan, prices its day packages and international calling, publishes it, finds it on the public site.
- [x] Removing a carrier makes it and its plans disappear from the site.
- [x] Changing a price updates the public plan page.
- [x] All of the above at 375px width (automated Playwright run, 2 Oct 2026).
- [x] `bun run build`, `bun run typecheck`, `bun run lint` clean; impeccable detector run over changed UI (no findings).

### M1 status (3 Oct 2026)
Steps 1-8 built and verified. Done since the first pass:
- Client Supabase project set up (`supabase/manual/setup_client_project.sql`), admin login created, admin portal on the shadcn Sidebar with catalogue charts and the profile menu.
- Shared rate limiter in Postgres (`rate_limit_hit`) for the login and contact forms, falling back to memory if the database call fails.
- Withdrawn or unknown plan URLs answer with a real 404 status: `proxy.ts` checks `plan_is_live` before the page streams.
- Crypto provider comparison written (`docs/CRYPTO_PROVIDER_COMPARISON.md`) for Saad before M2.

To run on the client project: `supabase/manual/20261003_rate_limits_and_plan_lookup.sql` (until then both features fall back safely).

Added beyond the brief (flag to Saad): plan search in the site header (icon, Cmd/Ctrl+K or "/"), searching published plans by carrier, name and features.

Open before the demo (need the client or Saad):
- Real carrier logos (admin upload) and the client's carrier list, plan details and prices (replace `supabase/seed.sql`).
- Deployment: handled on our side (client-owned account, never a personal one).
- Admin Settings page moves to M2, where its fields (alert minutes, owner email, shipping fee) are first used.

### Owed for M1 (none block)
| Item | Placeholder |
|---|---|
| Carrier list and plan details | Seed data |
| Day package lengths | TravSim set (1, 7, 10, 14, 21, 30, 60) |
| Prices | Obvious dummy prices |
| Logo | Final: the typeset MSU lockup in the site (`components/site/wordmark.tsx`), plum + copper |
| Crypto provider research | Comparison of NOWPayments, Cryptomus, OxaPay, CoinPayments, Plisio, CoinGate due before M2 (section 9 of brief) |

---

## Milestone 2: Selling and filling orders

Target ~21 Oct 2026. Email: **Resend**, domain `multisimsusa.com` verified (9 Oct 2026). Senders: `orders@multisimsusa.com` (orders, alerts, tickets), `hello@multisimsusa.com` (contact form).

**Payments: NOWPayments (built 13 Oct 2026).** Checkout saves the order as `awaiting_payment`, emails the buyer their order page link, and redirects to a NOWPayments hosted invoice (`POST /v1/invoice`, fixed rate, USD price; the buyer picks BTC or USDT TRC-20 on their page). The IPN webhook (`/api/payments/nowpayments`) checks `x-nowpayments-sig` (HMAC-SHA512 of the key-sorted body), then re-reads `GET /v1/payment/{id}` and records that answer: `payment_events` keeps every event, a payment never moves backwards, and only `finished` calls `mark_order_paid`, which puts the order in the agent queue and sends the confirmation and new-order emails once. Edge cases:
- **Confirming:** the order page says payment received, confirming.
- **Expired or failed:** the order page offers a new invoice; an unpaid one is reused for 15 minutes.
- **Underpaid:** the order stays out of the queue and the owner is emailed; Mark as paid on the admin order accepts it.
- **Overpaid:** the order is queued, the payment is tagged Overpaid and the owner is emailed.
- **Paid after cancelling:** recorded, and the owner is emailed.

Admin order page shows every payment. Provider code: `lib/payments/` (`provider.ts` interface, `nowpayments.ts`, `index.ts` flows). With `NOWPAYMENTS_API_KEY` / `NOWPAYMENTS_IPN_SECRET` unset, checkout takes no payment and queues orders directly (development only). **Production must have both set before checkout is public.**

### As built

1. **Database** (`supabase/migrations/20261010000001_orders.sql`): `orders` (number `MS-10001`+, 48-hex private token, price snapshot, claim, attention, staff note, cancel/refund, replacement links), `order_items` (one per SIM: phone, ICCID, QR path, tracking), `payments`, `payment_events`, `order_messages`, `ticket_types` (seeded), `tickets` (#501+), `order_alerts` (one-time emails), view `customer_contacts`. Every state change is a SECURITY DEFINER function that checks role and state in one statement: `mark_order_paid`, `claim_order` (atomic), `release_order`, `reassign_order`, `flag_order`, `save_order_item`, `complete_order`, `cancel_order`, `record_refund`, `answer_ticket`, `issue_replacement`, `approve_replacement`, `take_unclaimed_alerts`. RLS: staff read, writes only through those functions, public nothing. Private buckets `esim-qr` (2 MB) and `ticket-screenshots` (5 MB), signed URLs only. Realtime on `orders` and `tickets`.
2. **Checkout** (`app/(site)/checkout`): quantity 1 to 10, international calling per SIM, name, email, phone/WhatsApp, US ZIP (required), area code (optional), US delivery address for SIM cards, shipping fee from settings. Prices re-read from the database. Rate limited, honeypot. Redirects to the private order page.
3. **Customer order page** (`/order/<token>`, noindex, no-referrer): Processing / Delivered / Shipped only; refreshes itself every 15 s while processing; contact button appears after the alert window; QR codes (1 h signed URLs), phone, ICCID, install steps; USPS tracking link; replacements shown with the old QR marked "No longer valid"; ticket form (type, which SIM, severity, 50+ chars, screenshot checked by magic bytes, Turnstile, rate limit) and each ticket's status and answer.
4. **Agent portal** (`/agent`, agents and owner): queue (Yours, Waiting, Needs the owner, With other agents, Replacements awaiting approval), live via Realtime with chime ("Enable sound" switch, remembered per browser), toast and system notification, Live/Offline indicator. Fulfilment screen: QR by drop, pick or paste, phone, ICCID, one tracking number per parcel, flag "Needs attention", release, mark complete (blocked until every SIM has its QR or tracking). Orders search, tickets queue and ticket page.
5. **Admin additions**: Orders (filters by status, product, agent, search), order page with reassign/assign, send back with instruction, approve replacement, cancel, record refund; Tickets; Activations (search phone, ICCID, tracking, order, email); Customers + CSV export (formula-injection safe); Agents (create login, welcome email, switch off with auth ban and queue release, reset password); Settings (owner alert email, alert minutes, shipping fee, replacement approval, replacements per order, issue types).
6. **Email** (`lib/emails.ts`, `lib/notify.ts`): confirmation, delivered (QR inline), shipped, replacement delivered, ticket answered (customer); new order, customer message, new ticket (owner + every active agent, one email each); agent welcome. One-time guards plus Resend idempotency keys.
7. **Unclaimed alert** (`supabase/migrations/20261010000002_unclaimed_alert_cron.sql`, `supabase/functions/unclaimed-alert`): pg_cron every minute checks in SQL and calls the Edge Function only when an order is overdue; it emails the owner once per order.

### Verified (10 Oct 2026, local Supabase, Playwright, 33/33)
- [x] eSIM order (qty 2) to delivery: two agents claim at once, exactly one wins; complete blocked until both QRs; customer sees both QR codes via signed URLs.
- [x] Ticket from the order page, owner answers and issues a replacement, agent fills it, customer sees the new QR and the old one marked replaced.
- [x] SIM card order with address, tracking number, customer sees Shipped with USPS link.
- [x] Needs attention, owner sends back with "deliver nearest area code", agent sees it.
- [x] Contact button hidden before the window, appears after it, message reaches owner and agents.
- [x] All admin pages render; activation search by ICCID; CSV export works for admin and is refused to the public; unknown token shows not-found.
- [x] No horizontal scroll at 375 px (order page, agent queue). `tsc`, `eslint`, `next build` clean; impeccable detector: no findings.
- [x] SQL: claim race, holder-only completion, one open replacement per SIM, anonymous sees no orders.
- [ ] Unclaimed alert end to end on the client project (needs the deploy steps below).
- [ ] Real emails to real inboxes (local runs log instead of sending).

### To deploy on the client project
1. `supabase db push --linked` (applies the M2 migrations; the project is linked).
2. Vault secrets (SQL editor): `select vault.create_secret('https://fucecskubggngxqgdzyo.supabase.co', 'project_url');` and `select vault.create_secret('<random 32+ chars>', 'cron_secret');`
3. `supabase secrets set CRON_SECRET=<same> RESEND_API_KEY=<key> ORDERS_FROM_EMAIL="MultiSims USA <orders@multisimsusa.com>" SITE_URL=https://multisimsusa.com` then `supabase functions deploy unclaimed-alert`.
4. In admin Settings, set the owner alert email. Create agent logins under Agents.
5. NOWPayments (client account, custody off, payout wallets for BTC, ETH, USDT TRC-20 and USDC ERC-20, only those coins enabled; ETH and USDC added 6 Nov): set `NOWPAYMENTS_API_KEY` and `NOWPAYMENTS_IPN_SECRET` in Vercel and redeploy. The webhook URL is sent with each invoice; nothing to set in their dashboard. Test with one small real payment of each coin (their sandbox is unmaintained).

### Client decisions (answered 11 Oct 2026, all configurable)
| Question | Client's answer | Built |
|---|---|---|
| Shipping on SIM cards | Not free | Flat fee per order in Settings; $1.00 test placeholder until Zafir sets it |
| Who adds tracking | Owner or agents | Agents and owner |
| Area code unavailable | Deliver the nearest | Agents deliver the nearest area code without flagging; shown on the order screen, checkout field and FAQ |
| Owner approves replacements | No, straight to agents | Setting, default off; owner-issued replacements never wait |
| Replacement limit | 2 per order | `settings.max_replacements_per_order` (default 2), enforced in `issue_replacement` (cancelled ones do not count); used/limit shown on ticket and order (migration `20261011000001`) |
| Support form issue types | Keep the six proposed | Seeded; editable in Settings |
| Area code required? | Optional at checkout (flag to Saad) |
| Payments | NOWPayments built; live once its two env vars are set |

### Agreed changes, 14 Oct 2026 (call with Zafir; scope beyond the brief marked new)
Deadlines: Milestone 2 on 16 or 17 Oct 2026, Milestone 3 about a week later.

| Change | Built |
|---|---|
| **(new)** SIM card priced separately, per physical SIM | `settings.sim_card_price_cents` (default $5), stored per order |
| **(new)** Network fee, once per order (our own line, not NOWPayments' "fee paid by user") | `settings.network_fee_cents`, stored per order. **Set to $0 on 5 Nov (Zafir, Option B):** NOWPayments adds the coin's network fee on its own page, so ours would charge it twice. Kept as a setting in case that changes |
| Shipping | Flat per physical order, `shipping_fee_cents` set to $1.00 as a test placeholder until Zafir sets it |
| **(new)** Minimum order | `settings.min_order_cents` (default $15). Checkout blocks below `max(setting, NOWPayments live minimum)`, rounded up to whole dollars. Live minimum = higher of USDT TRC-20 and BTC same-coin pairs at fixed rate (`GET /v1/min-amount`), cached 5 minutes, falls back to the setting. Blocked in the browser and again on the server before any order or invoice exists |
| Price breakdown | `lib/pricing.ts`: plan, international calling, SIM cards, shipping, network fee, total. Same lines at checkout, on the order page and in the confirmation email |
| **(new)** Physical SIM plan start and activation | Checkout asks "When I receive my SIM" (default) or "On a date". Agent posts the card (ICCID and tracking required), the order becomes `shipped` (phase `activate`). On receipt: the customer presses "My SIM has arrived, activate it" once; the order re-enters the queue and the owner and agents get the new-order alert. On a date: pg_cron (`queue_due_activations`, every 10 min) queues it on the day; it shows under Scheduled activations until then and is highlighted on the day. Agent adds the phone number and marks it active; the customer sees Delivered and gets the number by email |
| Customer statuses | Unpaid orders show Processing (the page asks for payment). Physical: Processing, Shipped, Delivered |
| Expired invoices | pg_cron `expire_stale_payments` (every 10 min) marks invoices unpaid after an hour as expired; NOWPayments sends no webhook for this |
| **(new)** Terms and Refund Policy | `/terms` and `/refund-policy`, text in `lib/legal.ts` (draft for Zafir's review), linked from the footer and under the checkout Pay button |
| Housekeeping | `package-lock.json` removed (Bun only) |
| Milestone 3 additions **(new)** | Dealer wholesale and bulk SIM card prices; retail sale prices and discount codes (never on shipping or the network fee, minimum check after discounts). Not built in M2 |

Migrations: `20261014000001_order_shipped_status.sql`, `20261014000002_pricing_activation_expiry.sql`.

## Milestone 3: Dealers, reviews, launch (final)

Target 28 Oct 2026. Scope: brief section 10, the 14 Oct additions (dealer bulk SIM card price, retail sale prices, discount codes) and the international calling destinations list (`docs/MVNO MSU International Calling destination and caps.pdf`). Refill (the old portal's Recharge Requests) was specified on 26 Oct: see "Changes agreed 26 Oct 2026".

Demo checklist (from the brief):
- [ ] Two dealers created; one tops up in crypto, the other gets funds added by hand.
- [ ] A mixed bulk order placed as a dealer and followed to delivery.
- [ ] A physical bulk order with its tracking number.
- [ ] A customer rates an order, admin features it, it shows on the site.
- [ ] A report pulled.
- [ ] Whole site once more on a phone.

### Decisions
1. **Bulk order = batch of ordinary orders.** `order_batches` (dealer, `B-1001`+, address, totals). Each line becomes one existing-shape order (`channel='dealer'`, `batch_id`, `dealer_id`, `payment_status='wallet'`), so the queue, workspace, replacements and tickets work unchanged. A physical batch has one address and one tracking number (workspace: "Use this tracking for every SIM in the batch").
2. **Wallet is a ledger only.** `wallet_ledger` kinds `topup`, `manual_add`, `adjustment_credit`, `adjustment_debit`, `reserve`, `capture`, `release`, `refund`, each with who and a note. `dealer_wallet()` derives balance, reserved and available (plus credit limit, default 0). `place_dealer_batch()` locks the dealer, re-prices, checks available and reserves. Capture is per item when it is filled (idempotent); `cancel_order` releases the remainder; `record_refund` on a dealer order credits the wallet.
3. **Dealer price** = `dealer_prices` override, else `day_packages.wholesale_price_cents` (a package with neither is not offered). Add-on wholesale price. SIM card: per-dealer override, else `settings.dealer_sim_card_price_cents`. Defaults: no network fee on wallet orders; shipping once per physical batch.
4. **Top-up** through NOWPayments: `payments.kind` (`order`, `wallet_topup`) + `dealer_id`, `invoiceUrlForTopUp()`, and `applyPaymentEvent` credits one `topup` on `finished`. Underpaid: no credit, owner emailed. Overpaid: invoice amount credited, owner emailed.
5. **Discount codes** are website only, never on shipping or the network fee, minimum checked after discount, a use counted in `mark_order_paid`.

### Data
| Migration | Contents |
|---|---|
| dealers | `dealers` (company, phone, credit limit, SIM price override, suspended), `dealer_prices`, `settings.dealer_sim_card_price_cents`, `is_dealer()`, RLS own rows |
| dealer_orders | `order_batches`, `orders.batch_id/dealer_id`, `wallet_ledger`, `dealer_wallet()`, `place_dealer_batch()`, capture/release/refund hooks, `payments.kind/dealer_id`, dealer read policies incl. own QR files |
| reviews | `reviews` (order unique, rating 1 to 5, comment up to 500, display name, featured, hidden) |
| discounts | `day_packages.sale_price_cents`, `discount_codes`, `orders.discount_code_id/discount_cents` |
| calling_destinations | `addon_destinations` (destination, country, minutes cap, null = unlimited), seeded by `scripts/import-calling-destinations.ts` |
| reports | admin-only `report_sales`, `report_activations`, `report_tickets_by_carrier`, `report_agents`, `report_dealers` |

### Build order
1. **Data and dealer accounts:** migrations above; generalise agent create/suspend/reset to take a role; admin Dealers (list, create, dealer page with Account, Wallet with Add funds and Adjustment, Pricing grid, credit limit, SIM price); wholesale and sale price fields in the plan and add-on editors.
2. **Dealer portal** (`app/dealer`, `PortalShell variant="dealer"`, Available balance in the top bar): Overview, New order (line builder, wallet meter, address only for SIM cards, short-balance notice), Orders (batches), Batch page, Activations (search, CSV), Tickets, Wallet (balances, Top up, ledger), Account. Order creation shared in `lib/orders/create.ts`, dealer prices in `lib/dealer-pricing.ts`.
3. **Agents, top-up, emails:** bulk QR upload on the fulfilment screen (many files matched in filename order, preview, progress, per-file retry), paste phone numbers and ICCIDs, batch tracking; admin order filters by channel and dealer; dealer welcome, top-up credited, funds added, batch delivered, underpaid top-up alert.
4. **Reviews, sales, discounts, calling list:** "How was your order?" on the delivered order page and in the delivered email; admin Reviews (feature, hide); "Featured customer reviews" on the home page only when one is featured, no average or count; sale price with struck regular price; admin Discounts and "Have a code?" at checkout; "See where you can call" list under the calling switch, editable under Add-ons.
5. **Dashboard and reports:** overview becomes a dashboard (range presets, sales website/dealer, SIMs activated, waiting, attention, top-ups, sales per day, activations by carrier, agent and dealer activity); `/admin/reports` filtered by date, carrier, dealer, agent, channel, with tickets and replacements by carrier and CSV export. Catalogue charts move to Plans.
6. **QA and launch:** committed Playwright suite for the demo checklist at 375 px and desktop (`test:e2e`); impeccable audit and polish; client Vercel production, GoDaddy DNS, M2 deploy steps, `db push`, Search Console and Bing with the sitemap; `docs/ADMIN_GUIDE.md`.

### Status (23 Oct 2026)
Steps 1 to 5 built and checked in a browser on local Supabase (375 px and desktop). Migrations: `20261022000001_dealers_wallet.sql`, `20261022000002_dealer_replacements.sql`, `20261023000001_reviews_sales_discounts_calling.sql`.

- [x] Dealer accounts, prices, wallet (add funds, corrections), suspend. Wallet rules tested in SQL: hold, overspend refused, capture per SIM, release on cancel, refund, dealer isolation.
- [x] Dealer portal: overview, mixed bulk order, orders, order page (QR, CSV, cards arrived), activations (search, CSV), tickets, wallet with top-up, login.
- [x] Agents: bulk QR upload, pasted phone numbers and ICCIDs, batch tracking, dealer context. Mixed order followed to delivery, physical order posted, activated and delivered.
- [x] Emails: staff alert per batch, dealer line emails, funds added, top-up credited, top-up short or over, rating link in the delivered email, dealer ticket answers link to the portal.
- [x] Sale prices, discount codes (counted once paid), calling destinations (598 imported from the PDF by `scripts/import-calling-destinations.ts`, locally only), reviews (rate, feature, home section).
- [x] Dashboard and reports with CSV; admin orders filter by channel, dealer and batch number.
- [ ] Crypto top-up end to end (needs live NOWPayments keys).
- [ ] Step 6: committed Playwright suite, launch, admin guide.

Local note: the Supabase CLI here (v2.75) and its auth image disagree on JWT signing, so the admin "create login" API fails locally; logins were seeded in SQL for testing. Update the CLI before running the suite.

### Design system growth
Added to `/admin/design` and DESIGN.md: `StarRating`, `StatGrid`, `QuantityStepper` (from checkout), `DateRangeFilter`, `WalletMeter`/`WalletSummary`/`WalletLedger`, `PriceWithSale`, `BulkTools`, a shared `TicketForm` (`components/site/`), and a dealer nav variant in `PortalShell`.

### Open points
- Refill: specified 26 Oct, see "Changes agreed 26 Oct 2026".
- Calling destinations PDF is marked Confidential: confirm the client may publish it, whether caps are per month or per plan period, and which plans it covers (default: every plan with international calling).
- Defaults to confirm: no network fee on wallet orders, shipping once per physical batch, top-up minimum = provider minimum.
- Sale "was" prices must be prices genuinely charged before (FTC rule); goes in the admin guide.
- NOWPayments keys must be set in production before checkout or top-ups are public.

## Changes agreed 26 Oct 2026 (call with Zafir and his follow-up answers)

Built in three phases, each tested in a real browser and deployed before the next.

### 1. Refill (replaces "Recharge Requests"; the word Recharge is not used anywhere)
- [x] Dealers: Refill section in the portal, line by line like dealer orders (paste many numbers), paid from the wallet: held when requested, taken per number when fulfilled, returned if cancelled.
- [x] Website: public `/refill`, open to anyone (also numbers bought elsewhere). Carrier, phone number (required), ICCID (optional, asked for), plan and length from plans marked "Offer for refills" in admin, international calling and discount codes as at checkout, contact details. Total = day package price (+ calling) + network fee, no shipping or SIM card; usual minimum check; crypto checkout.
- [x] "Refill this number" on Delivered orders, pre-filled with carrier, number and ICCID.
- [x] A refill is an order of kind `refill` in the same agent queue with the same alerts. The agent sees carrier, number, ICCID, plan, days, the number's current end date (if known) and the proposed start and end dates, and can edit them.
- [x] Timing: if the current plan is still running, the refill starts the day after it ends; otherwise on the day the agent completes it. End = start + days - 1. Refills link to the existing line by phone number or ICCID.
- [x] Customers see only Processing and Delivered; Delivered shows the new end date, also in the email.

### 2. Plan timer
- [x] `plan_starts_on` and `plan_ends_on` on every activated line (new eSIMs, SIM cards when activated, refills). Days count from the day the agent completes activation.
- [x] Shown to customers and dealers ("Active until 12 Nov 2026, 9 days left", "Next plan starts 13 Nov 2026"), agents, and admin (Activations shows the end date).

### 3. SIM card on its own (changes the earlier rule that a SIM card always has a plan)
- [x] SIM cards per carrier (AT&T SIM card, T-Mobile SIM card...): retail price in admin, dealer price per dealer.
- [x] Website and dealer portal: SIM card only, any quantity; plan optional ("No plan, SIM card only"). Card-only total = card price x quantity + shipping + network fee (now $0); minimum check applies.
- [x] SIM cards shown with a price and no duration everywhere (no "1 day").
- [x] Shipped card-only orders show "Activate this SIM", which opens `/refill` in "Activate a new SIM card" mode (ICCID pre-filled, plan, length, ZIP, area code), paid and fulfilled the same way.
- [x] Dealers without a SIM card price see "No SIM card prices set for your account yet. Contact us."; bulk quantities are typed in one field; all cards in an order ship together with one tracking number.

### 4. Dealer portal fixes from Zafir's testing
- [x] Dealer login "incorrect password": the production accounts were checked (all confirmed, active, not suspended, both dealers had signed in). The cause was the password hand-off: the welcome email spoke of "the password we sent you" though nothing sends one, and the suggested password changed every time the dialog opened. Now: after Create login or Change password the dialog shows the saved email and password to copy; passwords with spaces at either end are refused; the welcome email says "the password the MultiSims USA team gave you"; sign-in ignores email capitals; a switched-off login says "This account is switched off" instead of "wrong password".
- [x] Admin password reset tested end to end: the new password works, the old one stops at once.
- [x] Wallet: one line of help under each figure (Balance, Held for orders, Available to spend, Credit limit).
- [x] Crypto top-ups below the payment partner's live minimum are blocked in the form and refused on the server. No network fee of our own on top-ups; the payment partner adds the coin's network fee on its page and the balance goes up by the full amount entered.

Phase 2 notes: migration `20261027000001_sim_cards.sql` adds `sim_cards` (per carrier: retail, default dealer price, on sale), `dealer_sim_card_prices`, `orders.kind` (`line`, `card_only`, later `refill`, `activation`) and lets a card-only order have no plan or days. Existing prices were copied in: every carrier with SIM card plans got a card at the old Settings price; per-dealer card prices were copied to every carrier. The old Settings and dealer card price columns are kept but no longer read. Card-only orders end at Shipped and do not appear in Activations. The fake "SIM card, 1 day" plans the owner made earlier should be unpublished now that cards sell on their own.

Phase 3 notes: migration `20261028000001_refill_timer.sql` adds `plans.refillable` (admin switch "Offer for refills": which plans the Refill page, dealer refills and card activations offer), `order_items.plan_starts_on`, `plan_ends_on`, `refill_of_item` and a digits-only `phone_key` (any way of writing a number matches, also in Activations search), and the functions `line_plan_end`, `match_line`, `refill_dates_for_order`, `save_plan_dates` and `place_dealer_refill`. `complete_order` dates every line it activates (eSIM delivered, SIM card activated, activation: today; refill: the agent's dates or the proposal; a replacement keeps the end date of the SIM it replaces). Lines delivered before this were dated from when they went live. Refills and activations need no delivery address. Customers see Processing and Delivered; the timer on the original order page includes later refills of the same number.

## Short crypto payments (7 Nov 2026)

A dealer sent 50 USDT for a $50 top-up whose payment page asked 59.56 USDT (network fee included); 40.65 USDT reached the owner. Agreed handling:

- [x] Every crypto pay button (checkout, refill, unpaid order page, dealer top-up) and the "finish your payment" email ask for the exact amount the payment page shows.
- [x] `payments` keeps the provider's outcome (`outcome_amount`, `outcome_currency`) and `received_cents`: the dollars that reached the owner's wallet, valued at the payment's own rate, recorded only once money arrived.
- [x] A short dealer top-up is credited with `received_cents` at once, with a note; if the payment completes later only the rest is added (`credit_wallet_topup(payment, target, note)` never credits past the top-up). The dealer's wallet shows "Short, $X added"; the owner's email says what was added.
- [x] A short website order stays out of the queue. The admin order shows "Paid short" with what was sent and what reached the wallet; the owner uses Mark as paid, or cancels and records the refund (now allowed on a cancelled order holding a short payment).
- [ ] Remote check after deploy: a sandbox `partially_paid` top-up on the live site gets credited.

## Changes agreed 7 Nov 2026 (Zafir)

- [x] **QR code optional at delivery.** `complete_order` no longer needs a QR for eSIMs; plan dates start at delivery. `add_item_qr` adds the QR to a delivered eSIM (any staff adds a missing one, only the owner replaces one); the customer gets it by email once per SIM (`order_alerts` kind `qr-<seq>`), a dealer a short note. Customer and dealer pages say the QR is on its way; the queue lists "QR to add" and the overview counts them.
- [x] **Dealer ZIP and area code** per plan line, optional, checked in the form and in `place_dealer_batch`, stored on the line's order.
- [x] **Device details** (all optional): `plans.plan_type` daily or monthly; `order_items.imei`, `eid`, `buyer_iccid` (the buyer's ICCID, apart from the shipped card's `iccid`). Rules in `lib/device.ts`: eSIM IMEI + EID; SIM card IMEI + ICCID (daily) or EID + ICCID (monthly). Website checkout and Activate a SIM card ask for them (website checkout without the card's ICCID: we post the card); dealers paste one SIM per row. Editable until delivery (`set_item_device`), copied to a replacement (trigger), shown to agents with copy buttons and an ICCID mismatch warning, counted on queue rows, in dealer CSVs. Photos (`order_photos`, private bucket `device-photos`, 10 per order) from customers and dealers, read by staff.

## Changes agreed 13 Nov 2026 (Zafir call)

- [x] Owner alerts: contact form uses the Settings alert email; several addresses allowed; Send test email in Settings; the owner hears of every confirmed dealer top-up. (Root cause of "no emails": the alert email was the placeholder until 13 Nov 01:15 UTC.)
- [x] Uploaded carrier logos keep their colours in light and dark mode (white plate in dark); built-in SVGs unchanged.
- [x] Data-only plans: Talk and Text optional; "Data only, no calls or texts" on cards, "Not included" on the plan page. Clearer help for URL name and summary.
- [x] SIM card device details are always EID + ICCID (the Daily/Monthly control is hidden, the column stays).
- [x] Activate a SIM card works with every SIM card plan (not only refill plans); linked from SIM card plan pages and checkout, prefilled by URL.
- [x] One plan sells eSIM, SIM card or both: `plans.sells_esim`, `plans.sells_sim` (product_type kept as the first, by trigger). Admin "Sold as" checkboxes; plan page choice sets `product=` for checkout; checkout and the dealer line (`product` in `place_dealer_batch`) write the choice to `orders.product_type`; filters, badges, search, activation use the flags. MobileX duplicate to merge in Admin.
- [x] Dealers order plans for SIM cards they already hold: a SIM card line with "I already have the SIM cards" (`have_cards` in `place_dealer_batch`) posts nothing, needs every card's ICCID, and becomes an `activation` order the agents complete as usual.

## Admin UX, 14 Nov 2026 (refills and dealer prices)
- [x] Catalogue > Refills: every published plan with its Offer for refills switch and customer and dealer prices. Refills use the plan's own prices; nothing new stored.
- [x] Plan page: Offer for refills sits under the prices as its own switch (no longer saved by the plan form); the prices say they apply to new orders and refills.
- [x] Plans list: eSIM / SIM card tags and a Refills tag.
- [x] Dealer Prices: grouped by plan id (fixes two same-name plans merging under one tag), Special price column, Not offered rows link to the plan, Save bar stays in view with unsaved changes.

## Changes agreed 25 Nov 2026 (Zafir)
- [x] **Deliver the ready SIMs of a bulk line.** `deliver_ready_items` delivers the SIMs that are ready (eSIM: QR or number; activation: number and ICCID; posting: ICCID and tracking; a posted card's line: its number, marked per SIM by `order_items.activated_at`); the rest stay on the order. Per-SIM capture as before; shipping is taken with the first SIM captured. `cancel_remaining_items` (owner) cancels the rest, releases their hold and finishes the order; `cancel_order` refuses once SIMs are delivered. Partial delivery email per step; queue rows and dealer progress count delivered SIMs.
- [x] **Photos and videos on tickets** from customer, dealer and staff: `ticket_files`, private bucket `ticket-files` (photos 10 MB, videos 50 MB, 20 per ticket), uploaded from the browser on a signed upload link and checked by the server; portal notification on a new file. Pattern `MediaUpload`.
- [x] **Services**: `services` (eSIM QR code, number change) and `carrier_services` (customer price, dealer price, on/off per carrier), Catalogue > Services. Orders of kind `service` with `service_code`; items keep `old_phone_number` and `old_iccid`. Website `/services` (paid up front; fees under the website minimum are dealers only), dealer `/dealer/services` (`place_dealer_service`, held and taken per number). `complete_order` and `deliver_ready_items` require the QR, or a number different from the old one; a delivered number change updates the matched line's number. Pattern `SegmentedChoice`.
- Zafir's answers (26 Nov): QR covers both SIM to eSIM and a lost QR; dealers get their own service prices; a number change can choose the ZIP (and area code).
- [x] **Per-dealer service prices** (`dealer_service_prices`, `dealer_service_price()`, `dealer_service_offers()`), edited under the dealer's Prices > Services; **ZIP and area code on a number change** (website form, dealer request, `place_dealer_service` p_zip_code / p_area_code), shown to the agent.

## Changes agreed 2 Dec 2026 (Zafir)
- [x] **Dealer refill prices.** Root cause: one dealer price per day package (`dealer_prices`, else wholesale) paid for both a new line and a refill, so a dealer's refill cost could not differ. `dealer_refill_prices` (per dealer and day package), `dealer_refill_price()` (refill price, else the new-line price), `dealer_refill_catalog()`; `place_dealer_refill` charges it. Admin: Refill price column on the dealer's Prices for refill plans.
- [x] Dealer Refill: the length box shows the days only; the price per number (and the line's subtotal) sits at the line's top right.
- [x] **One file for a bulk eSIM line** (MS-10051 and MS-10052, VOICE NIX): the carrier's PDF holds four eSIMs a page; cut into page images for the bulk QR box, page 1 became SIM 1's QR and 15 SIMs got nothing. `order_delivery_files` + private bucket `delivery-files` (PDF or image, 25 MB, signed browser upload); agent panel "All QR codes in one file", also after delivery (buyer emailed once per file); dealer and customer order pages download it; "QR to add" skips such lines. The bulk QR box refuses PDFs and asks before saving fewer images than SIMs.
- [x] **Any file, any size for a line's file (3 Dec).** Bucket cap and type list lifted (`20261203000001`); upload is Supabase's signed resumable (TUS) upload, 6 MB parts, resumes after a dropped connection, shows progress; files are served only as downloads. Measured on production: the project's global file size limit is 50 MB (49 MB accepted, 51 MB refused). Free plan: fixed at 50 MB; Pro: raise "Global file size limit" in Storage settings (up to 500 GB).
