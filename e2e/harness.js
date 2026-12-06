// Shared setup for the browser end-to-end tests (npm run e2e).
//
// Each e2e file starts its own app server (fresh DATA_DIR, random port), a fake Claude API whose
// default handler answers every kind of AI request the app makes with canned JSON, and one
// headless Chromium. Pages opened with `env.page()` fail the test on any page error or
// unexpected console error (call `env.assertClean()` at the end of each test, or use
// `env.afterEachCheck()`).
//
//   const env = await setupE2E();
//   const page = await env.page();                  // desktop, 1280x900, deviceScaleFactor 1
//   const phone = await env.page({ device: "iPhone 13" });
//   await env.loginUI(page);
//   ...
//   await env.close();

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createRequire } from "node:module";
import {
  startServer, startFakeClaude, fakeMessage, isResearchRequest, isListingRequest,
  login, createItem, api, makeImage, sleep, waitFor,
} from "../test/helpers.js";

// Playwright is installed outside the project (not a package.json dependency), so load it
// through CommonJS resolution (NODE_PATH / global folders), which ESM imports do not use.
const { chromium, devices } = createRequire(import.meta.url)("playwright");

export { api, createItem, makeImage, sleep, waitFor, login, devices };

// Screenshots go outside the repo. Override with E2E_SHOTS_DIR.
export const SHOTS_DIR = process.env.E2E_SHOTS_DIR || path.join(os.tmpdir(), "sell-app-e2e-shots");
fs.mkdirSync(SHOTS_DIR, { recursive: true });

// ------------------------------------------------------------------ canned AI responses

export const LISTING = {
  title: "Sony WH-1000XM4 Wireless Noise Cancelling Headphones, Black",
  description: "Sony WH-1000XM4 over-ear headphones in black.\nIncludes case and USB-C cable.\nSmall scratch on the left cup.",
  category: "Headphones",
  brand: "Sony",
  model: "WH-1000XM4",
  condition: "good",
  currency: "USD",
  price_suggested: 180,
  price_low: 150,
  price_high: 220,
  quick_sale_price: 160,
  pricing_rationale: "Three sold listings between $150 and $220 in the last month.",
  confidence: "high",
  keywords: ["sony", "wh-1000xm4", "headphones", "noise cancelling"],
  comparables: [
    { title: "Sony WH-1000XM4 black, used", price: 175, sold: true, source: "eBay", url: "https://example.com/sold-1" },
    { title: "WH1000XM4 like new", price: 210, sold: false, source: "Facebook", url: "https://example.com/ask-1" },
  ],
  questions_for_seller: ["Does the battery still last 25+ hours?"], photo_tips: [], buyer_faq: [], shipping_note: "", social_caption: "",
};

export const RESEARCH_TEXT = "## Identification\nSony WH-1000XM4 (high confidence)\n## Price analysis\nSold: $150-220";

const SEARCH_BLOCKS = [
  { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "sony wh-1000xm4 used sold" } },
  {
    type: "web_search_tool_result",
    tool_use_id: "srvtoolu_1",
    content: [{ type: "web_search_result", title: "Sony XM4 sold listings", url: "https://example.com/sold-1", encrypted_content: "x", page_age: null }],
  },
];

const textMsg = (obj) => fakeMessage({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }], usage: { input_tokens: 100, output_tokens: 50 } });

function findEnum(schema, prop) {
  if (!schema || typeof schema !== "object") return null;
  if (schema.properties?.[prop]?.enum) return schema.properties[prop].enum;
  for (const v of Object.values(schema)) {
    const r = findEnum(v, prop);
    if (r) return r;
  }
  return null;
}

/** Which kind of AI request is this? research | listing | marketplaces | chat_draft | price_decision | unknown */
export function requestKind(body) {
  if (isResearchRequest(body)) return "research";
  if (!isListingRequest(body)) return "unknown";
  const schema = JSON.stringify(body.output_config.format);
  if (schema.includes("price_suggested")) return "listing";
  if (schema.includes("\"versions\"")) return "marketplaces";
  if (schema.includes("counter_price") && schema.includes("\"reply\"")) return "chat_draft";
  if (schema.includes("recommendation")) return "price_decision";
  return "unknown";
}

/**
 * Default fake-Claude behaviour. `overrides[kind]` (async (body) => message | object) replaces
 * the canned answer for one kind; returning a plain object sends it as the JSON text.
 * `gates[kind]` (a promise) delays that kind until the test resolves it.
 */
export function makeHandler(state) {
  return async (body) => {
    const kind = requestKind(body);
    state.kinds.push(kind);
    if (state.gates[kind]) await state.gates[kind].promise;
    if (state.overrides[kind]) {
      const out = await state.overrides[kind](body);
      return out?.type === "message" || typeof out?.status === "number" ? out : textMsg(out);
    }
    switch (kind) {
      case "research":
        return fakeMessage({ content: [...SEARCH_BLOCKS, { type: "text", text: RESEARCH_TEXT }], usage: { input_tokens: 1000, output_tokens: 200, server_tool_use: { web_search_requests: 1 } } });
      case "listing":
        return textMsg(LISTING);
      case "marketplaces": {
        const ids = findEnum(body.output_config.format.schema ?? body.output_config.format, "marketplace") || [];
        return textMsg({
          versions: ids.map((id) => ({
            marketplace: id,
            title: `${id === "mercadolibre" || id === "wallapop" ? "Auriculares" : "Headphones"} Sony WH-1000XM4 ${id}`,
            description: `Version for ${id}.\nGood condition, includes case.`,
            hashtags: id === "wallapop" || id === "facebook" ? ["sony", "auriculares"] : [],
            category_suggestion: "Electronics > Audio",
            notes: `Post on ${id} in the evening.`,
          })),
        });
      }
      case "chat_draft":
        return textMsg({ reply: "Thanks for your offer! I can do 170, pickup only.", action: "counter", counter_price: 170, reasoning: "Offer is below the minimum; counter above it." });
      case "price_decision":
        return textMsg({ recommendation: "drop", new_price: 140, rationale: "Listed 12 days with no offers; comparables now sell around $140.", market_summary: "Sold comparables $130-150.", confidence: "medium" });
      default:
        return { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: `fake: unexpected request kind ${kind}` } } };
    }
  };
}

export function gate() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, open: () => resolve() };
}

// ------------------------------------------------------------------ setup

/**
 * Start fake Claude + app server + Chromium.
 *   env:            extra server env vars
 *   allowConsole:   regexes for console errors that are expected in this file
 */
export async function setupE2E({ env = {}, allowConsole = [] } = {}) {
  const ai = { overrides: {}, gates: {}, kinds: [] };
  const claude = await startFakeClaude(makeHandler(ai));
  const server = await startServer({ env: { ...claude.env, CURRENCY: "USD", LISTING_LANGUAGE: "English", ...env } });
  const browser = await chromium.launch();
  const contexts = [];
  let problems = [];
  let extraAllowed = [];

  const isAllowed = (text) => [...allowConsole, ...extraAllowed].some((re) => re.test(text));

  const self = {
    server, claude, browser, ai, url: server.url,

    /** New page in a new context. options: device (name in playwright devices), viewport, clipboard, loggedIn */
    async page({ device, viewport, clipboard = false, loggedIn = false } = {}) {
      const ctxOpts = device ? { ...devices[device] } : { viewport: viewport || { width: 1280, height: 900 }, deviceScaleFactor: 1 };
      if (clipboard) ctxOpts.permissions = ["clipboard-read", "clipboard-write"];
      const context = await browser.newContext({ ...ctxOpts, baseURL: server.url });
      contexts.push(context);
      if (loggedIn) {
        const cookie = await login(server);
        const [name, value] = cookie.split("=");
        await context.addCookies([{ name, value, url: server.url }]);
      }
      const page = await context.newPage();
      page.on("pageerror", (err) => problems.push(`pageerror on ${page.url()}: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() !== "error") return;
        const text = `${msg.text()} ${msg.location()?.url || ""}`;
        if (!isAllowed(text)) problems.push(`console error on ${page.url()}: ${text}`);
      });
      page.on("dialog", (d) => (self.onDialog ? self.onDialog(d) : d.accept()));
      return page;
    },

    /** Dialog handler (confirm/alert). Default accepts everything. */
    onDialog: null,

    /** Allow a console error pattern until the next assertClean(). */
    allowOnce(re) { extraAllowed.push(re); },

    /** Fail if there were page errors or unexpected console errors since the last call. */
    assertClean() {
      const p = problems;
      problems = [];
      extraAllowed = [];
      assert.deepEqual(p, [], `browser errors:\n${p.join("\n")}`);
    },

    /** Log in through the login form. */
    async loginUI(page, password = server.password) {
      await page.goto("/admin");
      await page.locator("#login-form input[name=password]").fill(password);
      await page.locator("#login-form button[type=submit]").click();
      await page.locator("#app").waitFor({ state: "visible" });
      await page.locator("#stats .stat").first().waitFor();
    },

    /** Cookie for direct API calls from the test. */
    cookie: null,
    async apiCookie() { return (self.cookie ||= await login(server)); },

    /** Open the app's SQLite database (WAL mode, safe alongside the server) for seeding. */
    db() { return new Database(path.join(server.dataDir, "app.db")); },

    async screenshot(page, name, opts = {}) {
      const file = path.join(SHOTS_DIR, `${name}.png`);
      await page.screenshot({ path: file, ...opts });
      return file;
    },

    async close() {
      for (const c of contexts) await c.close().catch(() => {});
      await browser?.close().catch(() => {});
      await server?.stop();
      await claude?.stop();
    },
  };
  return self;
}

// ------------------------------------------------------------------ layout checks

/** Horizontal overflow of the page (document wider than the viewport). */
export async function horizontalOverflow(page) {
  return page.evaluate(() => {
    const d = document.documentElement;
    const offenders = [];
    if (d.scrollWidth > d.clientWidth) {
      for (const el of document.querySelectorAll("body *")) {
        const r = el.getBoundingClientRect();
        if (r.width && r.right > d.clientWidth + 1 && getComputedStyle(el).position !== "fixed") {
          offenders.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : ""} right=${Math.round(r.right)}`);
          if (offenders.length > 8) break;
        }
      }
    }
    return { scrollWidth: d.scrollWidth, clientWidth: d.clientWidth, overflow: d.scrollWidth > d.clientWidth, offenders };
  });
}

/** Cards/panels whose content is wider than the box (clipped or spilling out). */
export async function boxOverflow(page, root = "body") {
  return page.evaluate((rootSel) => [...document.querySelectorAll(`${rootSel} :is(.stat, .card, .panel, .mp-card, .pz-card, .msg .bubble, .chat-row)`)]
    .filter((el) => el.getBoundingClientRect().width > 0 && el.scrollWidth > el.clientWidth + 1)
    .map((el) => `${el.className} content ${el.scrollWidth}px in a ${el.clientWidth}px box`).slice(0, 8), root);
}

export async function assertNoOverflow(page, label) {
  const o = await horizontalOverflow(page);
  assert.ok(!o.overflow, `${label}: page is ${o.scrollWidth}px wide in a ${o.clientWidth}px viewport. Wide elements: ${o.offenders.join(", ")}`);
}

/**
 * Visible buttons inside `root` that are clipped by the viewport (or by an ancestor that
 * hides overflow) or that overlap each other.
 */
export async function buttonProblems(page, root = "body") {
  return page.evaluate((rootSel) => {
    const vw = document.documentElement.clientWidth;
    const out = [];
    const btns = [...document.querySelectorAll(`${rootSel} button, ${rootSel} a.btn`)].filter((b) => {
      const r = b.getBoundingClientRect();
      const s = getComputedStyle(b);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && !b.closest("[hidden]");
    });
    const name = (b) => (b.textContent.trim() || b.getAttribute("aria-label") || b.title || b.tagName).slice(0, 30);
    for (const b of btns) {
      const r = b.getBoundingClientRect();
      if (r.left < -1 || r.right > vw + 1) out.push(`"${name(b)}" outside viewport (${Math.round(r.left)}..${Math.round(r.right)} of ${vw})`);
      for (let p = b.parentElement; p && p !== document.body; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (/(hidden|auto|scroll|clip)/.test(s.overflowX)) {
          const pr = p.getBoundingClientRect();
          if (r.right > pr.right + 1 || r.left < pr.left - 1) out.push(`"${name(b)}" clipped by ${p.tagName.toLowerCase()}.${p.className}`);
          break;
        }
      }
      // Text overflowing the button itself.
      if (b.scrollWidth > b.clientWidth + 2) out.push(`"${name(b)}" text overflows the button`);
    }
    for (let i = 0; i < btns.length; i++) {
      for (let j = i + 1; j < btns.length; j++) {
        const a = btns[i].getBoundingClientRect(), c = btns[j].getBoundingClientRect();
        if (btns[i].contains(btns[j]) || btns[j].contains(btns[i])) continue;
        const ox = Math.min(a.right, c.right) - Math.max(a.left, c.left);
        const oy = Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top);
        if (ox > 2 && oy > 2) out.push(`"${name(btns[i])}" overlaps "${name(btns[j])}"`);
      }
    }
    return out;
  }, root);
}

export async function assertButtonsOk(page, label, root = "body") {
  const p = await buttonProblems(page, root);
  assert.deepEqual(p, [], `${label}: button layout problems:\n${p.join("\n")}`);
}

/** Wait until the toast with this text appears. */
export async function expectToast(page, text) {
  await page.locator(".toast", { hasText: text }).first().waitFor();
}
