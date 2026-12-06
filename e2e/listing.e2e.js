// Flows 1 and 2: create an item with photos, run the AI listing, apply/edit/list it;
// then marketplace versions (generate, edit, counters, copy buttons, posted + badge).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupE2E, gate, makeImage, LISTING, expectToast, api } from "./harness.js";

let env;
before(async () => { env = await setupE2E(); });
after(async () => { await env?.close(); });

let page;
let itemId;

test("seller creates an item with photos, runs the AI listing, applies, edits and lists it", async () => {
  page = await env.page({ clipboard: true });
  await env.loginUI(page);
  // Empty state before any item exists.
  await page.locator("#items-empty").waitFor({ state: "visible" });

  const research = gate(), listing = gate();
  env.ai.gates.research = research;
  env.ai.gates.listing = listing;

  await page.getByRole("button", { name: "+ New item" }).click();
  const modal = page.locator(".modal");
  await modal.getByRole("heading", { name: "New item" }).waitFor();
  const photos = await Promise.all([
    makeImage({ color: { r: 20, g: 20, b: 20 } }),
    makeImage({ color: { r: 200, g: 200, b: 210 }, format: "png" }),
    makeImage({ width: 300, height: 500, color: { r: 90, g: 30, b: 160 } }),
  ]);
  await modal.locator("input[type=file][multiple]").setInputFiles(photos.map((buffer, i) => ({
    name: `photo${i}.${i === 1 ? "png" : "jpg"}`, mimeType: i === 1 ? "image/png" : "image/jpeg", buffer,
  })));
  await assert.doesNotReject(modal.locator("#previews .t").nth(2).waitFor());
  assert.equal(await modal.locator("#previews .t").count(), 3);
  await modal.locator("#notes").fill("Sony noise cancelling headphones, black, small scratch on left cup, with case");
  assert.ok(await modal.locator("#run-ai").isChecked());
  await modal.getByRole("button", { name: "Create item" }).click();

  // The editor opens with the run in progress: step 1 active.
  const ai = page.locator("#ai-panel");
  await ai.locator(".step.on", { hasText: "1. Identify" }).waitFor();
  assert.equal(await page.locator(".modal #gal .thumbs .t").count(), 3);
  assert.ok(await ai.getByRole("button", { name: "Run again" }).isDisabled());
  itemId = Number(await page.evaluate(() => fetch("/api/items").then((r) => r.json()).then((l) => l[0].id)));

  research.open();
  await ai.locator(".step.ok", { hasText: "1. Identify" }).waitFor({ timeout: 10000 });
  await ai.locator(".step.on", { hasText: "2. Write listing" }).waitFor();
  await ai.locator("pre.notes", { hasText: "Sony WH-1000XM4" }).waitFor();

  listing.open();
  await ai.locator(".step.ok", { hasText: "3. Ready to review" }).waitFor({ timeout: 10000 });
  await ai.getByRole("heading", { name: LISTING.title }).waitFor();
  assert.match(await ai.locator(".pricebar").innerText(), /\$180/);
  assert.equal(await ai.locator("details table tr").count(), 1 + LISTING.comparables.length);

  await ai.getByRole("button", { name: "Apply all" }).click();
  await expectToast(page, "Applied to item");
  const form = page.locator(".modal #f");
  await form.locator("input[name=title]").and(page.locator(`[value="${LISTING.title}"]`)).waitFor();
  assert.equal(await form.locator("input[name=price]").inputValue(), "180");
  assert.equal(await form.locator("input[name=brand]").inputValue(), "Sony");
  assert.match(await form.locator("textarea[name=description]").inputValue(), /Includes case/);
  await page.locator("#ai-panel .badge", { hasText: "applied" }).waitFor();

  // Edit and list. Submit the form with Enter in a text field.
  await form.locator("select[name=status]").selectOption("listed");
  await form.locator("input[name=price]").fill("175");
  const title = form.locator("input[name=title]");
  await title.fill("Sony WH-1000XM4 headphones, black, with case");
  await title.press("Enter");
  await expectToast(page, "Saved");

  const saved = (await api(env.server, `/api/items/${itemId}`, { cookie: await env.apiCookie() })).body;
  assert.equal(saved.status, "listed");
  assert.equal(saved.price, 175);
  assert.equal(saved.title, "Sony WH-1000XM4 headphones, black, with case");
  assert.equal(saved.photos.length, 3);

  // The grid shows it as listed; the store shows it too.
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached" });
  const card = page.locator(`#items .card[data-id="${itemId}"]`);
  await card.locator(".badge.listed").waitFor();
  assert.match(await card.innerText(), /\$175/);
  const pub = (await api(env.server, "/api/public/items")).body;
  assert.equal(pub.length, 1);
  env.ai.gates = {};
  env.assertClean();
});

test("marketplace versions: generate for 3 sites, edit, counter, copy, mark posted, badge", async () => {
  assert.ok(itemId, "needs the item from the previous test");
  await page.locator(`#items .card[data-id="${itemId}"]`).click();
  const panel = page.locator("#marketplace-panel");
  await panel.locator("#mp-generate").waitFor();
  // Pick eBay, MercadoLibre and Wallapop (untick Facebook).
  await panel.locator('.mp-picks input[value="facebook"]').uncheck();
  await panel.locator("#mp-generate").click();
  // (The "ready" toast only shows when the panel polled a running job; the fake AI can be faster.)
  const cards = panel.locator(".mp-card");
  await cards.nth(3).waitFor({ timeout: 10000 });
  // The autopilot run already wrote a version for every site (Facebook included); this
  // regenerates the three selected ones.
  assert.equal(await cards.count(), 4);
  const names = await panel.locator(".mp-card h4").allInnerTexts();
  assert.deepEqual(names.filter((n) => !/facebook/i.test(n)).sort(), ["MercadoLibre", "Wallapop", "eBay"].sort());

  const ebay = panel.locator(".mp-card", { has: page.locator("h4", { hasText: "eBay" }) });
  const counter = ebay.locator('[data-count="title"]');
  const newTitle = "Sony WH-1000XM4 Noise Cancelling Headphones Black + Case";
  await ebay.locator("input[name=title]").fill(newTitle);
  assert.equal(await counter.innerText(), `${newTitle.length} / 80`);
  assert.ok(!(await counter.getAttribute("class")).includes("over"));
  await ebay.locator("input[name=title]").fill("x".repeat(81));
  assert.equal(await counter.innerText(), "81 / 80");
  assert.match(await counter.getAttribute("class"), /over/);
  // Saving an over-limit title is refused by the server and the message is shown.
  env.allowOnce(/status of 400 .*\/api\/marketplace-versions\//);
  await ebay.locator("[data-save]").click();
  await expectToast(page, "eBay allows 80");
  await ebay.locator("input[name=title]").fill(newTitle);
  await ebay.locator("input[name=price]").fill("170");
  await ebay.locator("[data-save]").click();
  await expectToast(page, "Saved");

  // Copy buttons put the right text on the clipboard.
  const clip = () => page.evaluate(() => navigator.clipboard.readText());
  await ebay.getByRole("button", { name: "Copy title" }).click();
  await expectToast(page, "Title copied");
  assert.equal(await clip(), newTitle);
  await ebay.getByRole("button", { name: "Copy description" }).click();
  assert.match(await clip(), /^Version for ebay\.\nGood condition/);
  await ebay.getByRole("button", { name: "Copy all" }).click();
  await expectToast(page, "Listing copied");
  const all = await clip();
  assert.ok(all.startsWith(`${newTitle}\n$170\n`), all);
  const wallapop = panel.locator(".mp-card", { has: page.locator("h4", { hasText: "Wallapop" }) });
  await wallapop.getByRole("button", { name: "Copy description" }).click();
  assert.match(await clip(), /#sony #auriculares$/);

  // Posted toggle: a bad URL is refused and the checkbox reverts; a good one marks it posted.
  await ebay.locator("input[name=posted_url]").fill("ebay.com/itm/1");
  await ebay.locator("input[name=posted]").check();
  await expectToast(page, "URL must start with http");
  await page.waitForFunction(() => !document.querySelector("#marketplace-panel .mp-card.posted"));
  assert.equal(await ebay.locator("input[name=posted]").isChecked(), false);
  await ebay.locator("input[name=posted_url]").fill("https://www.ebay.com/itm/123");
  await ebay.locator("input[name=posted]").check();
  await expectToast(page, "Marked as posted on eBay");
  await ebay.locator(".badge.listed", { hasText: "posted" }).waitFor();
  assert.match(await ebay.getAttribute("class"), /posted/);

  // Close: the grid card shows the eBay badge.
  await page.locator(".modal .close").click();
  await page.locator(`#items .card[data-id="${itemId}"] .badge.mp-posted`, { hasText: "eBay" }).waitFor();

  // Reopen: the edits persisted.
  await page.locator(`#items .card[data-id="${itemId}"]`).click();
  const ebay2 = page.locator("#marketplace-panel .mp-card", { has: page.locator("h4", { hasText: "eBay" }) });
  await ebay2.waitFor();
  assert.equal(await ebay2.locator("input[name=title]").inputValue(), newTitle);
  assert.equal(await ebay2.locator("input[name=price]").inputValue(), "170");
  assert.ok(await ebay2.locator("input[name=posted]").isChecked());
  await page.keyboard.press("Escape");
  env.assertClean();
});
