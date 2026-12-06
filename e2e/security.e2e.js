// Frontend XSS regression test (Playwright). Seeds every buyer-, AI- and web-controlled field
// with HTML/JS payloads and javascript: URLs, then renders the storefront, the buyer chat and
// every admin view, asserting that no script runs, no payload element is created and no
// unsafe link is rendered.
//
// Run: node --test e2e/security.e2e.js   (needs the `playwright` package and its Chromium;
// skipped when they are not available).
//
// Pages are checked twice: once with the real CSP and once with CSP bypassed, so the HTML
// escaping is verified on its own and not only hidden behind the CSP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import Database from "better-sqlite3";
import {
  startServer, startFakeClaude, api, login, createItem, waitFor, fakeMessage, isResearchRequest,
} from "../test/helpers.js";

let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch { /* not installed */ }

const PAY = `X"'><img src=x data-pwn=1 onerror="window.__pwned=1">`;
const JS_URL = "javascript:window.__pwned=1";

const sys = (body) => (Array.isArray(body.system) ? body.system.map((b) => b.text).join("") : String(body.system ?? ""));
const json = (obj) => fakeMessage({ content: [{ type: "text", text: JSON.stringify(obj) }] });

function claudeHandler(body) {
  if (isResearchRequest(body)) {
    return fakeMessage({
      content: [
        { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } },
        { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [
          { type: "web_search_result", title: PAY, url: JS_URL, encrypted_content: "x", page_age: null },
          { type: "web_search_result", title: PAY, url: "data:text/html,<script>alert(1)</script>", encrypted_content: "y", page_age: null },
        ] },
        { type: "text", text: `## Notes ${PAY}` },
      ],
    });
  }
  const s = sys(body);
  if (s.includes("You write listings")) {
    return json({
      title: PAY, description: PAY, category: PAY, brand: PAY, model: PAY, condition: "good", currency: PAY,
      price_suggested: 90, price_low: 80, price_high: 120, quick_sale_price: 85, pricing_rationale: PAY,
      confidence: "low", keywords: [PAY], questions_for_seller: [PAY], photo_tips: [PAY], buyer_faq: [{ question: PAY, answer: PAY }], shipping_note: PAY, social_caption: PAY,
      comparables: [{ title: PAY, price: 90, sold: true, source: PAY, url: JS_URL }],
    });
  }
  if (s.includes("You adapt listings")) {
    const ids = [...JSON.stringify(body.messages).matchAll(/<marketplace id=\\"([a-z]+)\\">/g)].map((m) => m[1]);
    return json({ versions: ids.map((marketplace) => ({
      marketplace, title: PAY, description: PAY, hashtags: [PAY], category_suggestion: PAY, notes: PAY,
    })) });
  }
  if (s.includes("decide whether to change the asking price")) {
    return json({ recommendation: "drop", new_price: 70, rationale: PAY, market_summary: PAY, confidence: "low" });
  }
  if (s.includes("You draft chat replies")) {
    return json({ reply: PAY, action: "answer", counter_price: null, reasoning: PAY });
  }
  throw new Error("unexpected Claude request");
}

let claude, server, browser, itemId, token;

before(async () => {
  if (!chromium) return;
  claude = await startFakeClaude(claudeHandler);
  server = await startServer({ env: claude.env });
  const cookie = await login(server);

  // Seller-entered text too (title etc.), then AI output applied on top.
  const item = await createItem(server, cookie, { title: PAY, status: "listed", price: 100, seller_notes: PAY, negotiation_notes: PAY }, { photos: 1 });
  itemId = item.id;
  const run = await api(server, `/api/items/${itemId}/ai`, { method: "POST", cookie, body: {} });
  await waitFor(async () => (await api(server, `/api/runs/${run.body.id}`, { cookie })).body.status === "done", { message: "listing run" });
  await api(server, `/api/runs/${run.body.id}/apply`, { method: "POST", cookie, body: { fields: ["title", "description", "category", "brand", "model", "keywords"] } });

  const mp = await api(server, `/api/items/${itemId}/marketplaces/generate`, { method: "POST", cookie, body: {} });
  const mpRun = await waitFor(async () => { const r = (await api(server, `/api/marketplace-runs/${mp.body.id}`, { cookie })).body; return r.status !== "running" && r; }, { message: "marketplace run" });
  assert.equal(mpRun.status, "done", mpRun.error);
  const pc = await api(server, `/api/items/${itemId}/price-check`, { method: "POST", cookie });
  await waitFor(async () => (await api(server, `/api/price-checks/${pc.body.id}`, { cookie })).body.status === "done", { message: "price check" });

  // Buyer-controlled data.
  const inq = await api(server, `/api/public/items/${itemId}/inquiries`, { method: "POST", body: { name: PAY, contact: `${PAY}@x`, message: PAY, offer: 80 } });
  token = inq.body.chat_url.split("/").pop();
  await api(server, `/api/public/chats/${token}/messages`, { method: "POST", body: { body: PAY, offer: 85 } });
  const conv = (await api(server, "/api/chats", { cookie })).body[0];
  await api(server, `/api/chats/${conv.id}/messages`, { method: "POST", cookie, body: { body: PAY } });

  // A sold item (Insights: categories) and a stale listed item (Insights: price-check table).
  await createItem(server, cookie, { title: PAY, category: PAY, status: "sold", price: 50, sold_price: 45 });
  const db = new Database(path.join(server.dataDir, "app.db"));
  db.prepare("UPDATE items SET listed_at=datetime('now','-30 days') WHERE id=?").run(itemId);
  db.close();

  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server?.stop();
  await claude?.stop();
});

async function newPage({ bypassCSP }) {
  const context = await browser.newContext({ bypassCSP });
  const page = await context.newPage();
  const problems = [];
  page.on("dialog", (d) => { problems.push(`dialog: ${d.message()}`); d.dismiss().catch(() => {}); });
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  return { context, page, problems };
}

async function assertClean(page, problems, where) {
  await page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
  await page.waitForTimeout(300); // let image onerror handlers fire
  const r = await page.evaluate(() => ({
    pwned: window.__pwned ?? null,
    injected: document.querySelectorAll("[data-pwn]").length,
    badLinks: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"))
      .filter((h) => /^\s*(javascript|data|vbscript):/i.test(h)),
  }));
  assert.equal(r.pwned, null, `${where}: script ran`);
  assert.equal(r.injected, 0, `${where}: payload element injected into the DOM`);
  assert.deepEqual(r.badLinks, [], `${where}: unsafe link rendered`);
  assert.deepEqual(problems, [], `${where}: ${problems.join("; ")}`);
  return r;
}

for (const bypassCSP of [false, true]) {
  const mode = bypassCSP ? "CSP bypassed (escaping only)" : "with CSP";

  test(`storefront and buyer chat render hostile data inertly (${mode})`, { skip: !chromium && "playwright not available" }, async () => {
    const { context, page, problems } = await newPage({ bypassCSP });
    try {
      await page.goto(`${server.url}/`);
      await page.waitForSelector(".card.item");
      await assertClean(page, problems, "store grid");
      await page.goto(`${server.url}/?item=${itemId}`);
      await page.waitForSelector(".modal h2");
      await assertClean(page, problems, "store item");
      // safeUrl() guards every dynamic href.
      assert.deepEqual(await page.evaluate(() => [safeUrl("javascript:alert(1)"), safeUrl(" JaVaScRiPt:x"), safeUrl("data:text/html,x"),
        safeUrl("//evil.example"), safeUrl("/\\evil.example"), safeUrl("https://ok.example/a"), safeUrl("/chat/abc")]),
      ["", "", "", "", "", "https://ok.example/a", "/chat/abc"]);
      assert.equal(await page.evaluate((p) => money(5, p), PAY), "5 Xim", "money() never echoes a raw currency");

      await page.goto(`${server.url}/chat/${token}`);
      await page.waitForSelector("#thread .msg");
      await assertClean(page, problems, "buyer chat");
      assert.ok((await page.textContent("#thread")).includes('onerror="window.__pwned=1"'), "payload is displayed as text");
    } finally { await context.close(); }
  });

  test(`admin dashboard renders hostile buyer/AI data inertly (${mode})`, { skip: !chromium && "playwright not available" }, async () => {
    const { context, page, problems } = await newPage({ bypassCSP });
    try {
      await page.goto(`${server.url}/admin`);
      await page.fill('#login-form input[name="password"]', server.password);
      await page.click('#login-form button[type="submit"]');
      await page.waitForSelector(`#items .card[data-id="${itemId}"]`);
      await assertClean(page, problems, "admin grid");

      await page.click(`#items .card[data-id="${itemId}"]`);
      await page.waitForSelector("#ai-panel table");               // AI suggestion with comparables
      await page.waitForSelector("#marketplace-panel .mp-card");   // marketplace versions
      await page.waitForSelector(".pz-panel #pz-check .pz-rec");   // price re-check
      await page.waitForSelector(".negotiation-panel");
      await assertClean(page, problems, "item editor");
      await page.keyboard.press("Escape");

      await page.click('nav .tab[data-view="inquiries"]');
      await page.waitForSelector("#inquiries .inq");
      await assertClean(page, problems, "inquiries");

      await page.click('nav .tab[data-view="chats"]');
      await page.click("#chat-list .chat-row");
      await page.waitForSelector("#chat-thread .msg");
      await page.click('#chat-thread [data-act="draft"]');
      await page.waitForSelector("#draft-info .draft-info:not(:has(.spinner))");
      await assertClean(page, problems, "chats + AI draft");

      await page.click('nav .tab[data-view="insights"]');
      await page.waitForSelector("#view-insights #pz-cat svg");
      await page.waitForSelector("#view-insights [data-recheck]");
      await page.hover("#view-insights #pz-cat .pz-hit");
      await assertClean(page, problems, "insights");
    } finally { await context.close(); }
  });
}
