import { readFileSync } from "node:fs"

import { expect, test } from "@playwright/test"
import { createClient } from "@supabase/supabase-js"

import { db } from "./support/db"
import { AGENT, PASSWORD, supabaseTarget, testEmail } from "./support/env"
import { confirm, expectNoHorizontalScroll, expectToast, pageAs, PHONE, signIn } from "./support/helpers"

/**
 * Zafir, 2 Dec (MS-10051 and MS-10052, T-Mobile, 20 eSIMs each). The carrier's PDF holds four
 * eSIMs a page. Cut into page images and dropped on the bulk QR box, page 1 became SIM 1's QR,
 * page 2 SIM 2's, and 15 SIMs got nothing; MS-10052 was delivered with nothing on any SIM.
 * Every way that can happen again is closed here:
 *  - the carrier's file goes on the line as one download (also after delivery);
 *  - a PDF is never split into SIMs; an image with several QR codes is refused, in bulk and
 *    one by one; the same QR code twice is refused, in the browser and on the server;
 *  - fewer images than SIMs, or images with no readable code, need the agent to confirm;
 *  - an eSIM with no QR code, number or file cannot be delivered, in the UI or the database.
 */

const SHOTS = process.env.E2E_SHOTS ?? "test-results/shots"
const DEALER = testEmail("file-dealer")
const OTHER = testEmail("file-other")
const FIX = (name: string) => `e2e/fixtures/${name}`
const PDF = { name: "T-Mobile eSIMs.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n") }

async function as(email: string) {
  const env = supabaseTarget()
  const client = createClient(env.url, env.publishable, { auth: { persistSession: false, autoRefreshToken: false } })
  await client.auth.signInWithPassword({ email, password: PASSWORD })
  return client
}

async function makeDealer(email: string, company: string, cents: number) {
  const { data: user } = await db().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  const id = user.user!.id
  await db().from("profiles").insert({ id, role: "dealer", email, full_name: company, active: true })
  await db().from("dealers").insert({ profile_id: id, company })
  if (cents) await db().from("wallet_ledger").insert({ dealer_id: id, kind: "manual_add", amount_cents: cents, note: "E2E funds" })
  return id
}

/** A dealer line of eSIMs, as a dealer would order it. */
async function esimLine(quantity: number) {
  const { data: pkg } = await db().from("day_packages").select("id, plan:plans!inner(name)").eq("plan.name", "E2E Unlimited").eq("days", 30).single()
  const { data: batch, error } = await (await as(DEALER)).rpc("place_dealer_batch", {
    p_lines: [{ day_package_id: pkg!.id, quantity, intl_calling: false, product: "esim" }],
  })
  expect(error).toBeNull()
  const batchId = (batch as { id: string }).id
  const { data: order } = await db().from("orders").select("id").eq("batch_id", batchId).single()
  return { batchId, orderId: order!.id }
}

test.describe.serial("Bulk eSIM QR codes, never wrong", () => {
  let line = { batchId: "", orderId: "" }

  test("an eSIM line with nothing on it cannot be delivered (MS-10052)", async ({ browser }) => {
    await makeDealer(DEALER, "E2E File Wireless", 200_000)
    await makeDealer(OTHER, "E2E File Other", 0)
    line = await esimLine(4)
    const agent = await pageAs(browser, "agent")
    await agent.goto(`/agent/orders/${line.orderId}`)
    await agent.getByRole("button", { name: /^Claim/ }).first().click()
    await expectToast(agent, "Claimed")
    await expect(agent.getByRole("button", { name: "Mark complete and deliver" }).filter({ visible: true }).first()).toBeDisabled()
    await expect(agent.getByText(/4 SIMs still need a QR code or phone number, or the carrier's file above/).filter({ visible: true }).first()).toBeVisible()
    // The database refuses it too.
    expect((await (await as(AGENT)).rpc("complete_order", { p_order_id: line.orderId })).error?.message).toMatch(/missing details on 4/)
  })

  test("the bulk QR box: a PDF is not split, a page of QR codes is refused, the same QR twice is refused", async ({ browser }) => {
    const agent = await pageAs(browser, "agent")
    await agent.goto(`/agent/orders/${line.orderId}`)
    const bulk = agent.locator('input[type="file"][multiple]')

    await bulk.setInputFiles([PDF])
    await expect(agent.getByText("A PDF is not split into SIMs here")).toBeVisible()
    await expect(agent.getByRole("button", { name: /^Upload \d QR/ })).toHaveCount(0)

    // The page from the carrier's file (several QR codes) and a repeated QR never reach a SIM.
    const png = (name: string, from = name) => ({ name, mimeType: "image/png", buffer: readFileSync(FIX(from)) })
    await bulk.setInputFiles([png("esim-page.png"), png("qr-1.png"), png("qr-1-copy.png", "qr-1.png")])
    await expect(agent.getByText(/esim-page\.png \(\d QR codes on one image/)).toBeVisible()
    await expect(agent.getByText(/\(the same QR code as another image\)/)).toBeVisible()
    // One good image for 4 SIMs: asks first.
    await expect(agent.getByText("1 image for 4 SIMs")).toBeVisible()
    const upload = agent.getByRole("button", { name: "Upload 1 QR code" })
    await expect(upload).toBeDisabled()
    await agent.getByLabel("Each image is one SIM's QR code").check()
    await upload.click()
    await expect(agent.getByText(/Uploaded\s+1\s+of\s+1/)).toBeVisible()
    const { data: saved } = await db().from("order_items").select("seq, qr_text").eq("order_id", line.orderId).not("qr_path", "is", null)
    expect(saved).toEqual([{ seq: 1, qr_text: "LPA:1$T-MOBILE.IDEMIA.IO$E2E01-AAAAA-BBBBB-CCCCC" }])
  })

  test("one SIM at a time: a page is refused, and a QR already on another SIM is refused by the server", async ({ browser }) => {
    const agent = await pageAs(browser, "agent")
    await agent.goto(`/agent/orders/${line.orderId}`)
    const sim2 = agent.locator("form").filter({ hasText: "eSIM 2 of 4" })
    await sim2.locator('input[type="file"]').setInputFiles(FIX("esim-page.png"))
    await expect(sim2.getByRole("alert")).toContainText(/QR codes: it is a page of the carrier's file/)
    await expect(sim2.getByRole("button", { name: /Save QR/ })).toHaveCount(0)

    await sim2.locator('input[type="file"]').setInputFiles(FIX("qr-1.png"))
    await sim2.getByRole("button", { name: "Save QR and details" }).click()
    await expectToast(agent, "This QR code is already on SIM 1 of this order")
    await sim2.locator('input[type="file"]').setInputFiles(FIX("qr-2.png"))
    await sim2.getByRole("button", { name: "Save QR and details" }).click()
    await expectToast(agent, "QR code saved")
    // The database keeps one eSIM on one SIM, whatever the browser sends.
    const { data: one } = await db().from("order_items").select("id").eq("order_id", line.orderId).eq("seq", 3).single()
    expect((await db().from("order_items").update({ qr_text: "LPA:1$T-MOBILE.IDEMIA.IO$E2E01-AAAAA-BBBBB-CCCCC" }).eq("id", one!.id)).error).not.toBeNull()
  })

  test("the carrier's PDF goes on the line as it is; the line can then be delivered and the dealer downloads it", async ({ browser }) => {
    const agent = await pageAs(browser, "agent")
    await agent.goto(`/agent/orders/${line.orderId}`)
    await agent.locator('section[aria-labelledby="delivery-file"] input[type="file"]').setInputFiles([PDF])
    await expectToast(agent, "File added. It goes to the buyer when you deliver.")
    await expect(agent.getByRole("link", { name: "T-Mobile eSIMs.pdf" })).toBeVisible()
    // With the file, the SIMs without a QR no longer block delivery.
    await expect(agent.getByText(/still need a QR code or phone number/)).toHaveCount(0)
    await agent.screenshot({ path: `${SHOTS}/delivery-file-agent.png`, fullPage: true })
    await agent.getByRole("button", { name: "Mark complete and deliver" }).filter({ visible: true }).first().click()
    await confirm(agent, "Deliver now")
    await expect.poll(async () => (await db().from("orders").select("status").eq("id", line.orderId).single()).data?.status).toBe("fulfilled")

    const dealer = await signIn(browser, DEALER, PHONE)
    await dealer.goto(`/dealer/orders/${line.batchId}`)
    const link = dealer.getByRole("link", { name: /Download all QR codes/ })
    await expect(link).toBeVisible()
    await expect(dealer.getByText("In the QR code file").first()).toBeVisible()
    const res = await dealer.request.get((await link.getAttribute("href"))!)
    expect(res.ok()).toBe(true)
    expect(res.headers()["content-type"]).toContain("application/pdf")
    expect(res.headers()["content-disposition"] ?? "").toContain("T-Mobile eSIMs.pdf")
    await expectNoHorizontalScroll(dealer)
    await dealer.screenshot({ path: `${SHOTS}/delivery-file-dealer-phone.png`, fullPage: true })

    // Not listed under "QR to add": its QR codes went out in the file.
    const { data: number } = await db().from("orders").select("number").eq("id", line.orderId).single()
    await agent.goto("/agent")
    await expect(agent.getByText(`MS-${number!.number}`)).toHaveCount(0)
  })

  test("3 Dec: any file type, over the old 25 MB, goes up in parts and the dealer downloads it", async ({ browser }) => {
    const owner = await pageAs(browser, "owner")
    await owner.goto(`/admin/orders/${line.orderId}`)
    const big = { name: "T-Mobile eSIMs.zip", mimeType: "application/zip", buffer: Buffer.alloc(30 * 1024 * 1024, 7) }
    await owner.locator('section[aria-labelledby="delivery-file"] input[type="file"]').setInputFiles([big])
    await expect(owner.getByText(/of 30\.0 MB \(\d+%\)\. Keep this page open\./)).toBeVisible()
    await expectToast(owner, "File added and sent to the buyer")
    const { data: row } = await db().from("order_delivery_files").select("size_bytes, content_type").eq("order_id", line.orderId).eq("file_name", "T-Mobile eSIMs.zip").single()
    expect(row).toEqual({ size_bytes: 30 * 1024 * 1024, content_type: "application/zip" })

    const dealer = await signIn(browser, DEALER, PHONE)
    await dealer.goto(`/dealer/orders/${line.batchId}`)
    const link = dealer.getByRole("link", { name: /T-Mobile eSIMs\.zip/ })
    await expect(link).toBeVisible()
    const res = await dealer.request.get((await link.getAttribute("href"))!)
    expect(res.ok()).toBe(true)
    // Served only as a download, whatever the type.
    expect(res.headers()["content-disposition"] ?? "").toContain("attachment")
    expect((await res.body()).length).toBe(30 * 1024 * 1024)
  })

  test("a file added after delivery (the fix for MS-10051 and MS-10052) is sent once; others cannot see it", async ({ browser }) => {
    // An eSIM line delivered without its file, as happened: numbers only, so it could go out.
    const late = await esimLine(2)
    const agent = await as(AGENT)
    await agent.rpc("claim_order", { p_order_id: late.orderId })
    const { data: items } = await db().from("order_items").select("id, seq").eq("order_id", late.orderId).order("seq")
    for (const it of items!) {
      await agent.rpc("save_order_item", { p_item_id: it.id, p_phone_number: `+1 (305) 555-09${it.seq}0`, p_iccid: "", p_qr_path: "", p_tracking_number: "" })
    }
    expect((await agent.rpc("complete_order", { p_order_id: late.orderId })).error).toBeNull()

    const owner = await pageAs(browser, "owner")
    await owner.goto(`/admin/orders/${late.orderId}`)
    await owner.locator('section[aria-labelledby="delivery-file"] input[type="file"]').setInputFiles([{ ...PDF, name: "MS late eSIMs.pdf" }])
    await expectToast(owner, "File added and sent to the buyer")
    await expect.poll(async () => (await db().from("order_alerts").select("kind").eq("order_id", late.orderId).eq("kind", "file-1")).data?.length).toBe(1)

    const other = await as(OTHER)
    expect((await other.from("order_delivery_files").select("id").eq("order_id", late.orderId)).data).toHaveLength(0)
    const mine = await as(DEALER)
    expect((await mine.from("order_delivery_files").select("id").eq("order_id", late.orderId)).data).toHaveLength(1)
    // Private: no public link, and no one but the server can add a row.
    const { data: row } = await db().from("order_delivery_files").select("path").eq("order_id", late.orderId).single()
    const env = supabaseTarget()
    expect((await fetch(`${env.url}/storage/v1/object/public/delivery-files/${row!.path}`)).ok).toBe(false)
    expect((await mine.from("order_delivery_files").insert({ order_id: late.orderId, path: "x/y.pdf", file_name: "y.pdf", content_type: "application/pdf", size_bytes: 1 })).error).not.toBeNull()
    // Any type is kept, but only ever as a download: an HTML file never opens as a page.
    const page = await signIn(browser, DEALER, PHONE)
    const { data: batch } = await db().from("orders").select("batch_id").eq("id", late.orderId).single()
    await owner.locator('section[aria-labelledby="delivery-file"] input[type="file"]').setInputFiles([{ name: "notes.html", mimeType: "text/html", buffer: Buffer.from("<script>alert(1)</script>") }])
    await expectToast(owner, "File added and sent to the buyer")
    await page.goto(`/dealer/orders/${batch!.batch_id}`)
    const html = await page.request.get((await page.getByRole("link", { name: /notes\.html/ }).getAttribute("href"))!)
    expect(html.headers()["content-disposition"] ?? "").toContain("attachment")
  })
})
