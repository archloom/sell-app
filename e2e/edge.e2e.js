// Edge cases in the UI: empty states, HTML/script text shown as text, very long text,
// no photos / 12 photos, price 0 / empty, non-USD currencies, and keyboard basics.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupE2E, makeImage, api, expectToast } from "./harness.js";
import { seedEdgeCases, XSS_TITLE, LONG } from "./seed.js";

let env, seed;
before(async () => { env = await setupE2E(); });
after(async () => { await env?.close(); });

test("empty states: storefront, dashboard grid, inquiries, chats, insights", async () => {
  const buyer = await env.page();
  await buyer.goto("/");
  await buyer.locator("#empty", { hasText: "Nothing for sale right now" }).waitFor({ state: "visible" });
  assert.equal(await buyer.locator("#count").innerText(), "0 items");

  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  await page.locator("#items-empty").waitFor({ state: "visible" });
  assert.equal(await page.locator("#pz-banner").count(), 0);
  await page.getByRole("button", { name: /^Inquiries/ }).click();
  await page.locator("#inquiries .empty", { hasText: "No messages yet" }).waitFor();
  await page.locator('nav .tab[data-view="chats"]').click();
  await page.locator("#chat-list .empty", { hasText: "No chats yet" }).waitFor();
  await page.locator('nav .tab[data-view="insights"]').click();
  const ins = page.locator("#view-insights");
  await ins.locator(".empty", { hasText: "No sales yet. Mark an item as sold" }).waitFor();
  await ins.locator("text=Nothing stale").waitFor();
  assert.match(await ins.locator(".stat", { hasText: "Avg. days to sell" }).innerText(), /—/);
  // A bad chat link shows a message, not a broken page.
  env.allowOnce(/status of 404/);
  await buyer.goto("/chat/not-a-real-token");
  await buyer.locator(".empty", { hasText: "This chat link is not valid" }).waitFor();
  env.assertClean();
  seed = await seedEdgeCases(env);
});

test("HTML and script text typed by sellers and buyers is displayed as text everywhere", async () => {
  const buyer = await env.page();
  await buyer.goto("/");
  const card = buyer.locator(`#grid .card.item[data-id="${seed.items.xss.id}"]`);
  await card.waitFor();
  assert.ok((await card.locator(".title").innerText()).includes("<img src=x"));
  await card.click();
  const modal = buyer.locator(".modal");
  await modal.locator("h2").waitFor();
  assert.equal(await modal.locator("h2").innerText(), XSS_TITLE);
  assert.equal(await modal.locator(".desc").innerText(), XSS_TITLE);
  assert.equal(await modal.locator("img, script:not([src]), b").count(), 0);
  // A buyer types HTML in the name and message.
  const ask = modal.locator("#ask");
  await ask.locator("[name=name]").fill("<b>Eve</b>");
  await ask.locator("[name=contact]").fill("eve@example.com");
  await ask.locator("[name=message]").fill(`<script>window.__xss=1</script><img src=x onerror="window.__xss=1">`);
  await ask.getByRole("button", { name: "Send" }).click();
  await modal.locator("#chat-link").click();
  await buyer.locator("#thread .msg.me").waitFor();
  assert.match(await buyer.locator("#thread .msg.me .bubble").innerText(), /^<script>window.__xss=1<\/script><img/);
  assert.equal(await buyer.locator("#chat-item b").innerText(), XSS_TITLE);
  assert.equal(await buyer.evaluate(() => window.__xss), undefined);

  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  await page.locator(`#items .card[data-id="${seed.items.xss.id}"]`).waitFor();
  assert.ok((await page.locator(`#items .card[data-id="${seed.items.xss.id}"] .title`).innerText()).startsWith("<img"));
  await page.locator(`#items .card[data-id="${seed.items.xss.id}"]`).click();
  assert.equal(await page.locator(".modal #f input[name=title]").inputValue(), XSS_TITLE);
  assert.equal(await page.locator(".modal #f textarea[name=description]").inputValue(), XSS_TITLE);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Inquiries/ }).click();
  const inq = page.locator("#inquiries .inq", { hasText: "<b>Eve</b>" });
  await inq.waitFor();
  assert.match(await inq.locator(".desc").innerText(), /^<script>/);
  await page.locator('nav .tab[data-view="chats"]').click();
  await page.locator("#chat-list .chat-row", { hasText: "<b>Eve</b>" }).click();
  await page.locator("#chat-thread .msg.them", { hasText: "<script>window.__xss=1</script>" }).waitFor();
  await page.locator("#chat-list .chat-row", { hasText: "NNNN" }).click();
  await page.locator("#chat-thread .msg.them", { hasText: "<img src=x" }).waitFor();
  assert.equal(await page.locator("#chat-thread .bubble img, #chat-list b b").count(), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  env.assertClean();
});

test("prices: 0, empty, EUR and COP; items with no photos and with 12 photos", async () => {
  const buyer = await env.page();
  await buyer.goto("/");
  const price = (id) => buyer.locator(`#grid .card.item[data-id="${id}"] .price`).innerText();
  await buyer.locator(`#grid .card.item[data-id="${seed.items.free.id}"]`).waitFor();
  assert.equal(await price(seed.items.free.id), "$0");
  assert.equal(await price(seed.items.noprice.id), "—");
  assert.equal(await price(seed.items.eur.id), "€1,234.50");
  assert.match(await price(seed.items.cop.id), /^COP\s1,250,000$/);
  assert.equal(await price(seed.items.long.id), "$99,999,999");
  assert.match(await buyer.locator(`#grid .card.item[data-id="${seed.items.nophoto.id}"] .thumb`).innerText(), /No photo/);
  await buyer.locator(`#grid .card.item[data-id="${seed.items.cop.id}"] .badge.reserved`).waitFor();

  // Item modal with no photos and with 12; clicking a thumbnail swaps the main photo.
  await buyer.locator(`#grid .card.item[data-id="${seed.items.nophoto.id}"]`).click();
  await buyer.locator(".modal .gallery-main", { hasText: "No photos" }).waitFor();
  await buyer.keyboard.press("Escape");
  await buyer.locator(`#grid .card.item[data-id="${seed.items.twelve.id}"]`).click();
  const thumbs = buyer.locator(".modal .thumbs .t");
  await thumbs.nth(11).waitFor();
  assert.equal(await thumbs.count(), 12);
  await thumbs.nth(5).click();
  assert.equal(await buyer.locator(".modal .gallery-main").evaluate((el) => el.style.backgroundImage), await thumbs.nth(5).evaluate((el) => `url("${el.dataset.url}")`));
  await buyer.keyboard.press("Escape");

  // Seller side: the editor keeps EUR; an empty price saves as no price; a 0 price is allowed.
  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  await page.locator(`#items .card[data-id="${seed.items.eur.id}"]`).click();
  const f = page.locator(".modal #f");
  assert.equal(await f.locator("input[name=currency]").inputValue(), "EUR");
  assert.equal(await f.locator("input[name=price]").inputValue(), "1234.5");
  await page.locator(".pz-panel #pz-history svg text", { hasText: "€1,234.50" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(`#items .card[data-id="${seed.items.free.id}"]`).click();
  await f.locator("input[name=price]").fill("");
  await f.getByRole("button", { name: "Save" }).click();
  await expectToast(page, "Saved");
  const cookie = await env.apiCookie();
  assert.equal((await api(env.server, `/api/items/${seed.items.free.id}`, { cookie })).body.price, null);
  await page.keyboard.press("Escape");

  // New item dialog: 13 photos picked, 12 kept (the server's limit).
  await page.locator("#new-item").click();
  const imgs = await Promise.all(Array.from({ length: 13 }, (_, i) => makeImage({ width: 60, height: 60, color: { r: i * 15, g: 50, b: 50 } })));
  await page.locator(".modal input[type=file][multiple]").setInputFiles(imgs.map((buffer, i) => ({ name: `p${i}.jpg`, mimeType: "image/jpeg", buffer })));
  await page.locator(".modal #previews .t").nth(11).waitFor();
  assert.equal(await page.locator(".modal #previews .t").count(), 12);
  await page.locator(".modal #run-ai").uncheck();
  await page.locator(".modal #create").click();
  await page.locator(".modal #gal .thumbs .t").nth(11).waitFor();
  assert.equal(await page.locator(".modal #gal .thumbs .t").count(), 12);
  env.assertClean();
});

test("very long text: title, description, buyer name are limited or wrapped, never break the page", async () => {
  const buyer = await env.page();
  await buyer.goto(`/?item=${seed.items.long.id}`);
  const modal = buyer.locator(".modal");
  await modal.locator("#ask").waitFor();
  // Form limits: 500+ characters typed into the name, contact and message fields are capped.
  await modal.locator("[name=name]").fill("A".repeat(600));
  assert.equal((await modal.locator("[name=name]").inputValue()).length, 100);
  await modal.locator("[name=contact]").fill("b".repeat(600));
  assert.equal((await modal.locator("[name=contact]").inputValue()).length, 200);
  const box = await modal.locator("h2").boundingBox();
  const vw = await buyer.evaluate(() => document.documentElement.clientWidth);
  assert.ok(box.x + box.width <= vw, "the long title wraps inside the modal");
  assert.equal(await modal.locator("h2").innerText(), LONG);

  // Seller title input is limited to 140 characters.
  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  await page.locator(`#items .card[data-id="${seed.items.long.id}"]`).click();
  const title = page.locator(".modal #f input[name=title]");
  assert.equal(await title.getAttribute("maxlength"), "140");
  env.assertClean();
});

test("keyboard: cards open with Enter, modals close with Escape, forms submit with Enter, buttons are buttons", async () => {
  const buyer = await env.page();
  await buyer.goto("/");
  const card = buyer.locator(`#grid .card.item[data-id="${seed.items.twelve.id}"]`);
  await card.focus();
  await buyer.keyboard.press("Enter");
  await buyer.locator(".modal h2", { hasText: "Twelve photos" }).waitFor();
  await buyer.keyboard.press("Escape");
  await buyer.locator(".modal").waitFor({ state: "detached" });
  // Enter in the offer field sends the buyer's chat message.
  await buyer.goto(seed.chatUrl);
  await buyer.locator("#thread .msg").first().waitFor();
  await buyer.locator("#reply textarea").fill("Enter key test");
  await buyer.locator("#offer").press("Enter");
  await buyer.locator("#thread .msg.me", { hasText: "Enter key test" }).waitFor();

  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  const scard = page.locator(`#items .card[data-id="${seed.items.cop.id}"]`);
  await scard.focus();
  await page.keyboard.press("Enter");
  await page.locator(".modal #f").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached" });
  await page.locator("#new-item").click();
  await page.locator(".modal #create").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached" });
  // Accept-offer modal closes with Escape too.
  await page.locator('nav .tab[data-view="chats"]').click();
  await page.locator("#chat-list .chat-row", { hasText: "NNNN" }).click();
  await page.locator('#chat-thread [data-act="accept"]').click();
  await page.locator(".modal #acc-go").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached" });

  // Everything that looks like a button is a <button> or a link (no clickable divs/spans styled as buttons).
  for (const p of [buyer, page]) {
    const fakes = await p.evaluate(() => [...document.querySelectorAll(".btn, .tab, [data-act], [data-save], [data-copy]")]
      .filter((el) => !["BUTTON", "A"].includes(el.tagName)).map((el) => el.outerHTML.slice(0, 80)));
    assert.deepEqual(fakes, []);
  }
  // Clickable item cards are focusable and announced as buttons.
  const cards = await page.evaluate(() => [...document.querySelectorAll("#items .card.item")].every((c) => c.tabIndex === 0 && c.getAttribute("role") === "button"));
  assert.ok(cards);
  env.assertClean();
});
