// Price tracking, AI price re-checks, the opt-in scheduler and the Insights endpoint.
// Timestamps (listed_at, sold_at, check dates) are seeded directly in SQLite, so nothing
// waits for real days. The Claude API is the local fake from helpers.js.
import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  ROOT, startServer, startFakeClaude, api, login, createItem, waitFor, tempDir,
  fakeMessage, isResearchRequest, isListingRequest,
} from "./helpers.js";

// ------------------------------------------------------------------ fixtures + helpers

const DAY = 86400000;
/** SQLite datetime('now')-style string, `days` ago (fractions allowed). */
const ago = (days) => new Date(Date.now() - days * DAY).toISOString().replace("T", " ").slice(0, 19);
const openDb = (server) => new Database(path.join(server.dataDir, "app.db"));
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

const RESEARCH_NOTES = "## Comparables\n- Similar sofa - 240 USD - sold\n## Price analysis\nRealistic: 240-280";
const researchDone = () => fakeMessage({
  content: [
    { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "sofa used price" } },
    { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [
      { type: "web_search_result", title: "Sofa sold", url: "https://example.com/sofa", encrypted_content: "x", page_age: null },
    ] },
    { type: "text", text: RESEARCH_NOTES },
  ],
  usage: { input_tokens: 800, output_tokens: 150, server_tool_use: { web_search_requests: 1 } },
});
const DROP = { recommendation: "drop", new_price: 260, rationale: "Comparables sell for 240-280.", market_summary: "Several at ~250.", confidence: "medium" };
const KEEP = { recommendation: "keep", new_price: null, rationale: "Price is fine.", market_summary: "In line.", confidence: "high" };
const decisionDone = (result = DROP) => fakeMessage({ content: [{ type: "text", text: JSON.stringify(result) }], usage: { input_tokens: 300, output_tokens: 80 } });
const isDecisionRequest = (body) => isListingRequest(body) && /decide whether to change the asking price/.test(JSON.stringify(body.system));
const isListingAgentRequest = (body) => isListingRequest(body) && /You write listings/.test(JSON.stringify(body.system));

const LISTING = {
  title: "Sofa", description: "Nice sofa", category: "Furniture", brand: "", model: "", condition: "good",
  currency: "USD", price_suggested: 450, price_low: 380, price_high: 520, quick_sale_price: 400,
  pricing_rationale: "x", confidence: "medium", keywords: ["sofa"], comparables: [], questions_for_seller: [], photo_tips: [], buyer_faq: [], shipping_note: "", social_caption: "",
};

/** Run a snippet of ESM code in a child node process (cwd = repo root). Async, so the fake Claude server keeps answering. */
function runNode(code, env, { timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, NODE_ENV: "test", ...env };
    for (const [k, v] of Object.entries(childEnv)) if (v === undefined) delete childEnv[k];
    const p = spawn(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    const t = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(`child timed out\n${out}`)); }, timeout);
    p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

let claude, server, cookie, sql;
let handler = () => { throw new Error("no handler set"); };

before(async () => {
  claude = await startFakeClaude((body, ctx) => handler(body, ctx));
  server = await startServer({ env: { ...claude.env, PRICE_CHECK_DAYS: "5" } });
  cookie = await login(server);
  sql = openDb(server);
});
after(async () => {
  sql?.close();
  await server?.stop();
  await claude?.stop();
});
beforeEach(() => { claude.requests.length = 0; });

const pricing = async (id) => (await api(server, `/api/items/${id}/pricing`, { cookie })).body;
const history = (id) => sql.prepare("SELECT price, currency, source FROM price_history WHERE item_id=? ORDER BY id").all(id);
const patch = (id, body) => api(server, `/api/items/${id}`, { method: "PATCH", cookie, body });
const getCheck = async (id) => (await api(server, `/api/price-checks/${id}`, { cookie })).body;
const waitCheck = (id, statuses = ["done", "failed"], timeout = 10000) =>
  waitFor(async () => { const c = await getCheck(id); return statuses.includes(c.status) && c; }, { timeout, message: `check ${id} to reach ${statuses}` });
const startCheck = async (itemId) => {
  const r = await api(server, `/api/items/${itemId}/price-check`, { method: "POST", cookie });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body;
};
const okHandler = (result = DROP) => (body) => {
  if (isResearchRequest(body)) return researchDone();
  if (isDecisionRequest(body)) return decisionDone(result);
  throw new Error("unexpected request");
};

// ------------------------------------------------------------------ auth

test("every pricing route requires login", async () => {
  const item = await createItem(server, cookie, { title: "x", price: 10, status: "listed" });
  const routes = [
    ["GET", `/api/items/${item.id}/pricing`],
    ["POST", `/api/items/${item.id}/price-check`],
    ["GET", "/api/price-checks/1"],
    ["POST", "/api/price-checks/1/apply"],
    ["GET", "/api/pricing/stale"],
    ["GET", "/api/insights"],
  ];
  for (const [method, p] of routes) {
    const r = await api(server, p, { method, body: method === "POST" ? {} : undefined });
    assert.equal(r.status, 401, `${method} ${p}`);
    const bad = await api(server, p, { method, cookie: "session=forged", body: method === "POST" ? {} : undefined });
    assert.equal(bad.status, 401, `${method} ${p} with a forged cookie`);
  }
  assert.equal(claude.requests.length, 0, "no re-check was started");
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM price_checks WHERE item_id=?").get(item.id).n, 0);
});

// ------------------------------------------------------------------ price history

describe("price history", () => {
  test("manual price changes are recorded; unchanged price and other fields are not", async () => {
    const item = await createItem(server, cookie, { title: "Lamp", price: 100 });
    // Created with a price: history shows the starting price even before any change.
    let h = (await pricing(item.id)).history;
    assert.deepEqual(h.map((x) => [x.price, x.currency, x.source]), [[100, "USD", "manual"]]);

    assert.equal((await patch(item.id, { price: 120 })).status, 200);
    assert.deepEqual(history(item.id), [
      { price: 100, currency: "USD", source: "manual" }, // starting price kept
      { price: 120, currency: "USD", source: "manual" },
    ]);
    const start = sql.prepare("SELECT created_at FROM price_history WHERE item_id=? ORDER BY id LIMIT 1").get(item.id).created_at;
    assert.equal(start, sql.prepare("SELECT created_at FROM items WHERE id=?").get(item.id).created_at, "starting price dated at creation");

    // Same price (number or string from a form), other fields, empty patch: no new rows.
    await patch(item.id, { price: 120 });
    await patch(item.id, { price: "120" });
    await patch(item.id, { title: "Lamp 2", description: "d", status: "listed" });
    await patch(item.id, {});
    await patch(item.id, { price: "" }); // clearing the price is not a price point
    assert.equal(history(item.id).length, 2);

    // Currency is recorded with the new price.
    await patch(item.id, { price: 99.5, currency: "EUR" });
    assert.deepEqual(history(item.id).at(-1), { price: 99.5, currency: "EUR", source: "manual" });
    h = (await pricing(item.id)).history;
    assert.deepEqual(h.map((x) => x.price), [100, 120, 99.5]);
    assert.ok(h.every((x) => x.created_at));

    // An invalid price is rejected and nothing is recorded.
    assert.equal((await patch(item.id, { price: "abc" })).status, 400);
    assert.equal(history(item.id).length, 3);
  });

  test("item created without a price: first price is the only row", async () => {
    const item = await createItem(server, cookie, { title: "No price" });
    assert.deepEqual((await pricing(item.id)).history, []);
    await patch(item.id, { price: 50 });
    assert.deepEqual(history(item.id), [{ price: 50, currency: "USD", source: "manual" }]);
  });

  test("applying an AI listing suggestion records source ai", async () => {
    const item = await createItem(server, cookie, { title: "Sofa", seller_notes: "sofa", price: 300 });
    handler = (body) => {
      if (isResearchRequest(body)) return researchDone();
      if (isListingAgentRequest(body)) return fakeMessage({ content: [{ type: "text", text: JSON.stringify(LISTING) }] });
      throw new Error("unexpected");
    };
    const runId = (await api(server, `/api/items/${item.id}/ai`, { method: "POST", cookie, body: {} })).body.id;
    await waitFor(async () => (await api(server, `/api/runs/${runId}`, { cookie })).body.status === "done");
    const r = await api(server, `/api/runs/${runId}/apply`, { method: "POST", cookie, body: {} });
    assert.equal(r.status, 200);
    assert.deepEqual(history(item.id), [
      { price: 300, currency: "USD", source: "manual" },
      { price: 450, currency: "USD", source: "ai" },
    ]);
    // Applying only text fields does not touch the price history.
    await api(server, `/api/runs/${runId}/apply`, { method: "POST", cookie, body: { fields: ["title", "description"] } });
    // Applying the same price again is not a change.
    await api(server, `/api/runs/${runId}/apply`, { method: "POST", cookie, body: {} });
    assert.equal(history(item.id).length, 2);
  });
});

// ------------------------------------------------------------------ listed_at

describe("listed_at", () => {
  const listedAt = (id) => sql.prepare("SELECT listed_at FROM items WHERE id=?").get(id).listed_at;

  test("set the first time the item becomes listed, never reset afterwards", async () => {
    const item = await createItem(server, cookie, { title: "Chair", price: 40 });
    assert.equal(listedAt(item.id), null);
    await patch(item.id, { status: "reserved" });
    assert.equal(listedAt(item.id), null, "only `listed` sets it (README: first time set to listed)");
    await patch(item.id, { status: "listed" });
    const first = listedAt(item.id);
    assert.ok(first, "listed_at set");
    const t = Date.parse(first.replace(" ", "T") + "Z");
    assert.ok(Math.abs(Date.now() - t) < 60000, `listed_at is now (${first})`);
    assert.equal((await pricing(item.id)).listed_at, first);

    // Move it into the past so a reset would be visible.
    const past = ago(12);
    sql.prepare("UPDATE items SET listed_at=? WHERE id=?").run(past, item.id);
    await patch(item.id, { price: 35 });
    await patch(item.id, { title: "Chair!", status: "listed" });
    await patch(item.id, { status: "reserved" });
    await patch(item.id, { status: "draft" });
    await patch(item.id, { status: "listed" }); // re-listing
    assert.equal(listedAt(item.id), past);
    assert.equal((await pricing(item.id)).days_listed, 12, "edits do not reset days listed");
  });

  test("an item created directly as listed gets listed_at", async () => {
    const item = await createItem(server, cookie, { title: "Desk", price: 80, status: "listed" });
    assert.ok(listedAt(item.id), "listed_at set on create");
    // Editing it later must not move the listing date (days listed would otherwise restart).
    const past = ago(9);
    sql.prepare("UPDATE items SET listed_at=? WHERE id=?").run(past, item.id);
    await patch(item.id, { price: 70 });
    assert.equal(listedAt(item.id), past);
    const draft = await createItem(server, cookie, { title: "Draft desk", price: 80 });
    assert.equal(listedAt(draft.id), null);
  });

  test("startup backfills listed_at and price history; interrupted checks fail", async () => {
    const dir = tempDir();
    try {
      let s = await startServer({ dataDir: dir });
      const c = await login(s);
      const listed = await createItem(s, c, { title: "L", price: 10, status: "listed" });
      const reserved = await createItem(s, c, { title: "R", price: 20, status: "reserved" });
      const draft = await createItem(s, c, { title: "D", price: 30 });
      const noPrice = await createItem(s, c, { title: "N", status: "listed" });
      await s.stop();

      // Simulate a database from before the feature, plus a check that was running at shutdown.
      let db = new Database(path.join(dir, "app.db"));
      db.prepare("UPDATE items SET listed_at=NULL, updated_at=?").run("2026-01-02 03:04:05");
      db.prepare("DELETE FROM price_history").run();
      const { lastInsertRowid: running } = db.prepare("INSERT INTO price_checks (item_id, status) VALUES (?, 'researching')").run(listed.id);
      const { lastInsertRowid: queued } = db.prepare("INSERT INTO price_checks (item_id, status) VALUES (?, 'queued')").run(listed.id);
      const { lastInsertRowid: done } = db.prepare("INSERT INTO price_checks (item_id, status, result) VALUES (?, 'done', '{}')").run(listed.id);
      db.close();

      s = await startServer({ dataDir: dir });
      await s.stop();
      db = new Database(path.join(dir, "app.db"));
      const la = (id) => db.prepare("SELECT listed_at FROM items WHERE id=?").get(id).listed_at;
      assert.equal(la(listed.id), "2026-01-02 03:04:05");
      assert.equal(la(reserved.id), "2026-01-02 03:04:05");
      assert.equal(la(noPrice.id), "2026-01-02 03:04:05");
      assert.equal(la(draft.id), null);
      const h = db.prepare("SELECT item_id, price, currency, source FROM price_history ORDER BY item_id").all();
      assert.deepEqual(h, [
        { item_id: listed.id, price: 10, currency: "USD", source: "manual" },
        { item_id: reserved.id, price: 20, currency: "USD", source: "manual" },
        { item_id: draft.id, price: 30, currency: "USD", source: "manual" },
      ]);
      const st = (id) => db.prepare("SELECT status, error, finished_at FROM price_checks WHERE id=?").get(id);
      for (const id of [running, queued]) {
        assert.equal(st(id).status, "failed");
        assert.equal(st(id).error, "Interrupted by server restart");
        assert.ok(st(id).finished_at);
      }
      assert.equal(st(done).status, "done");
      db.close();

      // A second restart does not duplicate the backfill.
      s = await startServer({ dataDir: dir });
      await s.stop();
      db = new Database(path.join(dir, "app.db"));
      assert.equal(db.prepare("SELECT COUNT(*) n FROM price_history").get().n, 3);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ stale detection

describe("stale items (PRICE_CHECK_DAYS=5)", () => {
  test("lists listed/reserved items older than N days with days listed and inquiries", async () => {
    const mk = async (title, status, days) => {
      const it = await createItem(server, cookie, { title, price: 100, status });
      sql.prepare("UPDATE items SET listed_at=? WHERE id=?").run(ago(days), it.id);
      return it;
    };
    const old = await mk("stale listed", "listed", 10.2);
    const res = await mk("stale reserved", "reserved", 6.5);
    const edge = await mk("just over", "listed", 5.5);
    const fresh = await mk("fresh", "listed", 3);
    const sold = await mk("sold", "sold", 20);
    const draft = await mk("draft", "draft", 20);
    const archived = await mk("archived", "archived", 20);
    const insq = sql.prepare("INSERT INTO inquiries (item_id, name, contact, message, offer) VALUES (?, 'b', 'b@x', 'hi', ?)");
    insq.run(old.id, null); insq.run(old.id, 70); insq.run(old.id, 85);
    insq.run(fresh.id, null);

    const r = await api(server, "/api/pricing/stale", { cookie });
    assert.equal(r.status, 200);
    assert.equal(r.body.price_check_days, 5);
    assert.equal(r.body.auto_price_check, false);
    const mine = new Set([old, res, edge, fresh, sold, draft, archived].map((i) => i.id));
    const got = r.body.items.filter((i) => mine.has(i.id));
    assert.deepEqual(got.map((i) => i.id), [old.id, res.id, edge.id], "sorted by days listed, only stale listed/reserved");
    assert.deepEqual(got.map((i) => i.days_listed), [10, 6, 5]);
    assert.deepEqual(got.map((i) => i.inquiries), [3, 0, 0]);
    assert.deepEqual(got.map((i) => i.offers), [2, 0, 0]);
    assert.equal(got[0].latest_check, null);

    // The item panel agrees with the stale list.
    const p = await pricing(old.id);
    assert.equal(p.days_listed, 10);
    assert.equal(p.inquiries, 3);
    assert.equal(p.offers, 2);
    assert.equal(p.best_offer, 85);
    assert.equal(p.price_check_days, 5);
    for (const it of [old, res, edge]) assert.equal((await pricing(it.id)).stale, true, `${it.title} stale in panel`);
    for (const it of [fresh, sold, draft, archived]) assert.equal((await pricing(it.id)).stale, false, `${it.title} not stale`);

    // Insights uses the same list.
    const ins = (await api(server, "/api/insights", { cookie })).body;
    assert.deepEqual(ins.stale.filter((i) => mine.has(i.id)).map((i) => i.id), [old.id, res.id, edge.id]);
  });

  test("404 for unknown items", async () => {
    assert.equal((await api(server, "/api/items/999999/pricing", { cookie })).status, 404);
    assert.equal((await api(server, "/api/items/999999/price-check", { method: "POST", cookie })).status, 404);
    assert.equal((await api(server, "/api/price-checks/999999", { cookie })).status, 404);
  });
});

// ------------------------------------------------------------------ re-check runs

describe("price re-check", () => {
  test("full run: researching -> deciding -> done, request content, apply", async () => {
    const item = await createItem(server, cookie, { title: "Grey sofa", seller_notes: "3 seats", price: 350, status: "listed" });
    await patch(item.id, { price: 300 });
    sql.prepare("UPDATE items SET listed_at=? WHERE id=?").run(ago(10.1), item.id);
    const insq = sql.prepare("INSERT INTO inquiries (item_id, name, contact, message, offer) VALUES (?, 'b', 'b@x', 'hi', ?)");
    insq.run(item.id, null); insq.run(item.id, 250);

    const rg = gate(), dg = gate();
    handler = async (body) => {
      if (isResearchRequest(body)) { await rg.p; return researchDone(); }
      if (isDecisionRequest(body)) { await dg.p; return decisionDone(); }
      throw new Error("unexpected request");
    };
    const started = await startCheck(item.id);
    assert.equal(started.item_id, item.id);
    assert.equal(started.trigger, "manual");
    assert.ok(["queued", "researching"].includes(started.status));
    await waitCheck(started.id, ["researching"]);

    // A second request while running returns the running check; no new row, no new API call.
    const again = await startCheck(item.id);
    assert.equal(again.id, started.id);
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM price_checks WHERE item_id=?").get(item.id).n, 1);

    rg.open();
    const deciding = await waitCheck(started.id, ["deciding"]);
    assert.equal(deciding.research, RESEARCH_NOTES);
    assert.deepEqual(deciding.sources, [{ title: "Sofa sold", url: "https://example.com/sofa" }]);
    assert.equal((await startCheck(item.id)).id, started.id, "still deduplicated while deciding");
    dg.open();
    const check = await waitCheck(started.id);
    assert.equal(check.status, "done", check.error);
    assert.deepEqual(check.result, DROP);
    assert.equal(check.applied, false);
    assert.ok(check.finished_at);
    assert.deepEqual(check.usage, {
      model: "claude-sonnet-5-5",
      research: { input_tokens: 800, output_tokens: 150, web_searches: 1 },
      decision: { input_tokens: 300, output_tokens: 80 },
    });
    assert.deepEqual(check.context.offers.map((o) => o.offer), [250]);
    assert.equal(check.context.current_price, 300);
    assert.equal(check.context.days_listed, 10);
    assert.equal(check.context.inquiries, 2);
    assert.deepEqual(check.context.price_history.map((h) => [h.price, h.source]), [[350, "manual"], [300, "manual"]]);
    // Shows up in the item panel and the stale list.
    assert.equal((await pricing(item.id)).checks[0].id, check.id);
    const stale = (await api(server, "/api/pricing/stale", { cookie })).body.items.find((i) => i.id === item.id);
    assert.equal(stale.latest_check.id, check.id);

    // ---- what the app sent
    assert.equal(claude.requests.length, 2);
    const [research, decision] = claude.requests.map((r) => r.body);
    assert.ok(isResearchRequest(research), "research uses web search");
    const rText = research.messages[0].content.at(-1).text;
    assert.match(rText, /PRICE RE-CHECK/);
    assert.match(rText, /Current asking price: 300 USD/);
    assert.match(rText, /listed for 10 days/);
    assert.match(rText, /Buyer messages so far: 2/);
    assert.match(rText, /Offers: 250 \(\d{4}-\d{2}-\d{2}\)/);
    assert.match(rText, /Price history: \d{4}-\d{2}-\d{2}: 350 \(manual\); \d{4}-\d{2}-\d{2}: 300 \(manual\)/);
    assert.match(rText, /Grey sofa/);
    assert.ok(isListingRequest(decision));
    assert.equal(decision.output_config.format.type, "json_schema");
    assert.deepEqual(Object.keys(decision.output_config.format.schema.properties).sort(),
      ["confidence", "market_summary", "new_price", "rationale", "recommendation"]);
    assert.ok(!decision.tools?.length, "decision call does not search");
    const dText = JSON.stringify(decision.messages);
    assert.match(dText, /<research_notes>/);
    assert.match(dText, /Similar sofa - 240 USD/);
    assert.match(dText, /Current asking price: 300 USD/);
    for (const body of [research, decision]) {
      assert.equal(body.model, "claude-sonnet-5-5");
      assert.ok(!("thinking" in body) || body.thinking?.type !== "disabled", "must not send thinking: disabled");
      assert.doesNotMatch(JSON.stringify(body), /budget_tokens/);
      assert.ok(!("temperature" in body));
    }

    // ---- prices never change by themselves
    assert.equal((await api(server, `/api/items/${item.id}`, { cookie })).body.price, 300);

    // ---- apply the suggested price
    let r = await api(server, `/api/price-checks/${check.id}/apply`, { method: "POST", cookie, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.price, 260);
    assert.equal(r.body.status, "listed");
    assert.equal((await getCheck(check.id)).applied, true);
    assert.deepEqual(history(item.id).at(-1), { price: 260, currency: "USD", source: "recheck" });

    // ---- apply with an edited amount (number or string)
    r = await api(server, `/api/price-checks/${check.id}/apply`, { method: "POST", cookie, body: { price: "255.5" } });
    assert.equal(r.status, 200);
    assert.equal(r.body.price, 255.5);
    assert.deepEqual(history(item.id).at(-1), { price: 255.5, currency: "USD", source: "recheck" });
    for (const bad of [-1, "abc"]) {
      r = await api(server, `/api/price-checks/${check.id}/apply`, { method: "POST", cookie, body: { price: bad } });
      assert.equal(r.status, 400, `price ${bad}`);
    }
    assert.equal(history(item.id).length, 4, "rejected applies record nothing");
  });

  test("keep recommendation (new_price null): apply needs an explicit price", async () => {
    const item = await createItem(server, cookie, { title: "Table", price: 90, status: "listed" });
    handler = okHandler(KEEP);
    const check = await waitCheck((await startCheck(item.id)).id);
    assert.equal(check.status, "done", check.error);
    assert.deepEqual(check.result, KEEP);
    let r = await api(server, `/api/price-checks/${check.id}/apply`, { method: "POST", cookie, body: {} });
    assert.equal(r.status, 400);
    r = await api(server, `/api/price-checks/${check.id}/apply`, { method: "POST", cookie, body: { price: "" } });
    assert.equal(r.status, 400);
    assert.equal((await getCheck(check.id)).applied, false);
    assert.equal((await api(server, `/api/items/${item.id}`, { cookie })).body.price, 90);
    r = await api(server, `/api/price-checks/${check.id}/apply`, { method: "POST", cookie, body: { price: 85 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.price, 85);
    assert.equal(history(item.id).at(-1).source, "recheck");
  });

  test("refused for sold and archived items; drafts and reserved are allowed", async () => {
    for (const status of ["sold", "archived"]) {
      const item = await createItem(server, cookie, { title: status, price: 10, status });
      const r = await api(server, `/api/items/${item.id}/price-check`, { method: "POST", cookie });
      assert.equal(r.status, 400);
      assert.match(r.body.error, new RegExp(status));
    }
    assert.equal(claude.requests.length, 0);
    handler = okHandler();
    for (const status of ["draft", "reserved"]) {
      const item = await createItem(server, cookie, { title: status, price: 10, status });
      const c = await waitCheck((await startCheck(item.id)).id);
      assert.equal(c.status, "done", c.error);
    }
  });

  test("apply without a result -> 400; applying to a deleted item -> 404", async () => {
    assert.equal((await api(server, "/api/price-checks/999999/apply", { method: "POST", cookie, body: {} })).status, 400);
    const item = await createItem(server, cookie, { title: "gone", price: 10, status: "listed" });
    const rg = gate();
    handler = async (body) => { if (isResearchRequest(body)) { await rg.p; return researchDone(); } return decisionDone(); };
    const running = await startCheck(item.id);
    const r = await api(server, `/api/price-checks/${running.id}/apply`, { method: "POST", cookie, body: { price: 5 } });
    assert.equal(r.status, 400, "a running check has no result yet");
    rg.open();
    await waitCheck(running.id);
    // Deleting the item cascades its checks.
    await api(server, `/api/items/${item.id}`, { method: "DELETE", cookie });
    assert.equal((await api(server, `/api/price-checks/${running.id}`, { cookie })).status, 404);
  });
});

// ------------------------------------------------------------------ failure paths

describe("re-check failures", () => {
  const failWith = async (h, timeout) => {
    const item = await createItem(server, cookie, { title: "Bike", price: 100, status: "listed" });
    handler = h;
    const c = await waitCheck((await startCheck(item.id)).id, ["done", "failed"], timeout);
    assert.equal(c.status, "failed");
    assert.equal(c.result, null);
    assert.ok(c.finished_at);
    // Nothing to apply, price untouched, and a new check may be started.
    assert.equal((await api(server, `/api/price-checks/${c.id}/apply`, { method: "POST", cookie, body: {} })).status, 400);
    assert.equal((await api(server, `/api/items/${item.id}`, { cookie })).body.price, 100);
    return c;
  };

  test("research refusal", async () => {
    const c = await failWith(() => fakeMessage({ content: [], stop_reason: "refusal", stop_details: { type: "refusal", explanation: "Not allowed." } }));
    assert.equal(c.error, "Research agent declined: Not allowed.");
    assert.equal(claude.requests.length, 1, "no decision call after a research refusal");
  });

  test("decision refusal", async () => {
    const c = await failWith((body) => isResearchRequest(body) ? researchDone()
      : fakeMessage({ content: [], stop_reason: "refusal", stop_details: { type: "refusal", explanation: null } }));
    assert.equal(c.error, "Price agent declined: no reason given");
    assert.equal(c.research, RESEARCH_NOTES, "research notes are kept");
  });

  test("decision refusal with partial JSON text still reads as declined", async () => {
    const c = await failWith((body) => isResearchRequest(body) ? researchDone()
      : fakeMessage({ content: [{ type: "text", text: '{"recommendation": "dr' }], stop_reason: "refusal",
        stop_details: { type: "refusal", explanation: "Cannot help with this." } }));
    assert.equal(c.error, "Price agent declined: Cannot help with this.");
  });

  test("decision cut off by max_tokens gives a readable error", async () => {
    const c = await failWith((body) => isResearchRequest(body) ? researchDone()
      : fakeMessage({ content: [{ type: "text", text: '{"recommendation": "drop", "new_price": 2' }], stop_reason: "max_tokens" }));
    assert.match(c.error, /max_tokens/);
    assert.doesNotMatch(c.error, /AnthropicError/);
  });

  test("invalid JSON from the decision call", async () => {
    const c = await failWith((body) => isResearchRequest(body) ? researchDone()
      : fakeMessage({ content: [{ type: "text", text: "{not json" }] }));
    assert.ok(c.error && c.error.length < 500, `readable error: ${c.error}`);
    assert.match(c.error, /pars|JSON|valid/i);
  });

  test("JSON that does not match the schema", async () => {
    const c = await failWith((body) => isResearchRequest(body) ? researchDone()
      : fakeMessage({ content: [{ type: "text", text: JSON.stringify({ recommendation: "sell now" }) }] }));
    assert.ok(c.error);
  });

  test("HTTP 401 gives the credentials error", async () => {
    const c = await failWith(() => ({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } }));
    assert.match(c.error, /credentials are missing or invalid/);
  });

  test("HTTP 500 (after the SDK's retries) gives an API error", async () => {
    const c = await failWith(() => ({ status: 500, body: { type: "error", error: { type: "api_error", message: "Internal server error" } } }), 30000);
    assert.match(c.error, /^Claude API error 500/);
    assert.ok(claude.requests.length >= 1);
  });
});

// ------------------------------------------------------------------ scheduler

describe("automatic re-checks (scheduler)", () => {
  let dir, s;
  before(async () => {
    dir = tempDir();
    s = await startServer({ dataDir: dir }); // creates the schema
    await s.stop();
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const RUN = `const m = await import("./src/pricing.js"); await m.runScheduledChecks(); process.exit(0);`;
  const env = () => ({ ...claude.env, DATA_DIR: dir, PRICE_CHECK_DAYS: "7", AUTO_PRICE_CHECK: "true" });

  test("checks only stale items not checked recently, respects the daily cap, never changes prices", async () => {
    const db = new Database(path.join(dir, "app.db"));
    try {
      const ins = db.prepare("INSERT INTO items (title, price, status, listed_at) VALUES (?, ?, ?, ?)");
      const addCheck = db.prepare("INSERT INTO price_checks (item_id, status, trigger, result, created_at) VALUES (?, 'done', ?, '{}', ?)");
      const id = (title, price, status, days) => Number(ins.run(title, price, status, ago(days)).lastInsertRowid);
      const due = [];
      due.push(id("old check", 500, "listed", 30));
      addCheck.run(due[0], "manual", ago(10)); // checked 10 days ago: due again
      for (let i = 1; i <= 12; i++) due.push(id(`stale ${i}`, 100 + i, i % 2 ? "listed" : "reserved", 20));
      const recent = id("checked 2 days ago", 300, "listed", 25);
      addCheck.run(recent, "manual", ago(2));
      const autoToday = [];
      for (let i = 0; i < 4; i++) {
        autoToday.push(id(`auto today ${i}`, 50, "listed", 25));
        addCheck.run(autoToday.at(-1), "auto", ago(0.05)); // an earlier run today (e.g. before a restart)
      }
      const notDue = [
        id("fresh", 10, "listed", 3), id("sold", 10, "sold", 40), id("draft", 10, "draft", 40), id("archived", 10, "archived", 40),
      ];
      const before = db.prepare("SELECT id, price, updated_at FROM items ORDER BY id").all();
      const histBefore = db.prepare("SELECT COUNT(*) n FROM price_history").get().n;

      handler = okHandler(DROP);
      const newChecks = () => db.prepare("SELECT * FROM price_checks WHERE trigger='auto' AND item_id NOT IN (" + autoToday.join(",") + ") ORDER BY id").all();

      let r = await runNode(RUN, env());
      assert.equal(r.code, 0, r.out);
      let checks = newChecks();
      assert.equal(checks.length, 10 - autoToday.length, "at most 10 automatic checks per day, counting earlier runs today");
      assert.equal(checks[0].item_id, due[0], "longest-listed first");
      for (const c of checks) {
        assert.ok(due.includes(c.item_id), `item ${c.item_id} was due`);
        assert.equal(c.status, "done", c.error);
        assert.deepEqual(JSON.parse(c.result), DROP);
      }
      assert.equal(new Set(checks.map((c) => c.item_id)).size, checks.length, "each item once");
      assert.equal(claude.requests.length, checks.length * 2);

      // Never changes a price by itself, even with a "drop" recommendation.
      assert.deepEqual(db.prepare("SELECT id, price, updated_at FROM items ORDER BY id").all(), before);
      // (Importing pricing.js runs the startup backfill, which records each item's current price once.)
      assert.equal(db.prepare("SELECT COUNT(*) n FROM price_history h JOIN items i ON i.id=h.item_id WHERE h.source<>'manual' OR h.price<>i.price").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM price_history").get().n, histBefore + before.length);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM price_checks WHERE applied=1").get().n, 0);

      // Same day again: the cap is used up.
      r = await runNode(RUN, env());
      assert.equal(r.code, 0, r.out);
      assert.equal(newChecks().length, checks.length);

      // Next day: the remaining due items are checked; those checked yesterday are not (once per N days).
      db.prepare("UPDATE price_checks SET created_at=datetime(created_at, '-25 hours')").run();
      const firstBatch = new Set(checks.map((c) => c.item_id));
      r = await runNode(RUN, env());
      assert.equal(r.code, 0, r.out);
      checks = newChecks();
      const second = checks.filter((c) => !firstBatch.has(c.item_id));
      assert.equal(checks.length, due.length, "every due item checked exactly once over two days");
      assert.equal(second.length, due.length - firstBatch.size);
      for (const c of checks) assert.ok(!notDue.includes(c.item_id) && c.item_id !== recent);
      assert.deepEqual(db.prepare("SELECT id, price, updated_at FROM items ORDER BY id").all(), before);
    } finally {
      db.close();
    }
  });

  test("the scheduler starts only with AUTO_PRICE_CHECK=true", async () => {
    const START = `const m = await import("./src/pricing.js"); m.startScheduler(); console.log("started");`;
    // Off: startScheduler is a no-op, so no timers keep the process alive and it exits by itself.
    const off = await runNode(START, { ...env(), AUTO_PRICE_CHECK: undefined }, { timeout: 10000 });
    assert.equal(off.code, 0);
    assert.doesNotMatch(off.out, /Auto price checks: on/);
    // On: the log line appears and timers keep it running (we stop it).
    const on = await new Promise((resolve) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", START], { cwd: ROOT, env: { ...process.env, ...env() }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout.on("data", (d) => { out += d; if (/started/.test(out)) p.kill("SIGTERM"); });
      p.on("exit", (code, signal) => resolve({ out, code, signal }));
    });
    assert.match(on.out, /Auto price checks: on \(daily, stale after 7 days, max 10\/day\)/);
    assert.equal(on.signal, "SIGTERM", "still running until stopped");
    assert.equal(claude.requests.length, 0, "nothing runs at startup");

    // The real server reports the flag (default off).
    assert.equal((await api(server, "/api/pricing/stale", { cookie })).body.auto_price_check, false);
    assert.doesNotMatch(server.logs, /Auto price checks: on/);
  });
});

// ------------------------------------------------------------------ insights

describe("insights", () => {
  let s, c, db;
  before(async () => {
    s = await startServer();
    c = await login(s);
    db = openDb(s);
  });
  after(async () => { db?.close(); await s?.stop(); });

  const now = new Date();
  const monthKey = (k) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  };
  const insights = async () => (await api(s, "/api/insights", { cookie: c })).body;
  const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`);

  test("no sales at all", async () => {
    const r = await api(s, "/api/insights", { cookie: c });
    assert.equal(r.status, 200);
    const i = r.body;
    assert.equal(i.currency, "USD");
    assert.equal(i.sold_count, 0);
    assert.equal(i.revenue_total, 0);
    assert.equal(i.revenue_by_month.length, 6, "at least 6 months shown");
    assert.equal(i.revenue_by_month.at(-1).month, monthKey(0));
    assert.equal(i.revenue_by_month[0].month, monthKey(5));
    assert.ok(i.revenue_by_month.every((m) => m.revenue === 0 && m.count === 0));
    assert.equal(i.avg_days_to_sell, null);
    assert.equal(i.days_to_sell_n, 0);
    assert.deepEqual(i.sold_vs_asking, { ratio: null, n: 0 });
    assert.deepEqual(i.sold_vs_first_asking, { ratio: null, n: 0 });
    assert.deepEqual(i.sales_by_category, []);
    assert.equal(i.listed_value, 0);
    assert.equal(i.listed_count, 0);
    assert.deepEqual(i.stale, []);
  });

  test("revenue by month, days to sell, sold/asking, categories, listed value", async () => {
    const ins = db.prepare(`INSERT INTO items (title, category, price, sold_price, currency, status, listed_at, sold_at)
      VALUES (@title, @category, @price, @sold_price, @currency, @status, @listed_at, @sold_at)`);
    // sold_at in month k (k months ago), listed `days` earlier.
    const sale = (title, category, price, sold_price, k, days, currency = "USD") => {
      const soldAt = new Date(`${monthKey(k)}-${k === 0 ? "01T00:00:01" : "15T12:00:00"}.000Z`);
      const listedAt = new Date(soldAt.getTime() - days * DAY).toISOString().replace("T", " ").slice(0, 19);
      return Number(ins.run({ title, category, price, sold_price, currency, status: "sold", listed_at: listedAt, sold_at: soldAt.toISOString() }).lastInsertRowid);
    };
    sale("A", "Bikes", 100, 80, 0, 10);
    const b = sale("B", "Bikes", 200, 150, 1, 20);
    sale("C no sold_price", "Books", 50, null, 1, 5);
    sale("D no price", "Books", null, 30, 3, 3);
    sale("E uncategorized, 13 months ago", "  ", 40, 40, 13, 7);
    sale("G in EUR", "Bikes", 1000, 900, 0, 30, "EUR");
    // B's first asking price was 250, then dropped to 200.
    const h = db.prepare("INSERT INTO price_history (item_id, price, source, created_at) VALUES (?, ?, 'manual', ?)");
    h.run(b, 250, "2020-01-01 00:00:00"); h.run(b, 200, "2020-01-02 00:00:00");
    // Sold without sold_at: not counted anywhere (status sold, unknown date).
    ins.run({ title: "F", category: "Bikes", price: 999, sold_price: 999, currency: "USD", status: "sold", listed_at: null, sold_at: null });
    // Sold, no sold_price and no price: counted as a sale with revenue 0.
    sale("H nothing", "Toys", null, null, 2, 1);
    // Current listings.
    const lst = db.prepare("INSERT INTO items (title, price, currency, status, listed_at) VALUES (?, ?, ?, ?, ?)");
    lst.run("L1", 120, "USD", "listed", ago(1));
    lst.run("L2", 80, "USD", "reserved", ago(1));
    lst.run("L3 no price", null, "USD", "listed", ago(1));
    lst.run("L4 draft", 500, "USD", "draft", null);
    lst.run("L5 EUR", 60, "EUR", "listed", ago(1));

    const i = await insights();
    assert.equal(i.sold_count, 7);
    // Revenue = sold_price, falling back to price. NOTE: EUR and USD are summed as-is (see report).
    assert.equal(i.revenue_total, 80 + 150 + 50 + 30 + 40 + 900 + 0);

    // 14 months since the first sale -> capped at 12 months; E (13 months ago) is outside the chart.
    assert.equal(i.revenue_by_month.length, 12);
    assert.equal(i.revenue_by_month[0].month, monthKey(11));
    const byMonth = Object.fromEntries(i.revenue_by_month.map((m) => [m.month, m]));
    assert.deepEqual(byMonth[monthKey(0)], { month: monthKey(0), revenue: 980, count: 2 });
    assert.deepEqual(byMonth[monthKey(1)], { month: monthKey(1), revenue: 200, count: 2 });
    assert.deepEqual(byMonth[monthKey(2)], { month: monthKey(2), revenue: 0, count: 1 });
    assert.deepEqual(byMonth[monthKey(3)], { month: monthKey(3), revenue: 30, count: 1 });
    assert.equal(i.revenue_by_month.reduce((s2, m) => s2 + m.revenue, 0), i.revenue_total - 40);

    close(i.avg_days_to_sell, (10 + 20 + 5 + 3 + 7 + 30 + 1) / 7, "average days to sell");
    assert.equal(i.days_to_sell_n, 7);

    // Only sales with both a sold price and an asking price: A, B, E, G.
    assert.equal(i.sold_vs_asking.n, 4);
    close(i.sold_vs_asking.ratio, (80 + 150 + 40 + 900) / (100 + 200 + 40 + 1000), "sold vs asking");
    // vs the first recorded asking price: B started at 250; items whose price never changed use their price.
    assert.equal(i.sold_vs_first_asking.n, 4);
    close(i.sold_vs_first_asking.ratio, (80 + 150 + 40 + 900) / (100 + 250 + 40 + 1000), "sold vs first asking");

    assert.deepEqual(i.sales_by_category, [
      { category: "Bikes", count: 3, revenue: 1130 },
      { category: "Books", count: 2, revenue: 80 },
      { category: "Uncategorized", count: 1, revenue: 40 },
      { category: "Toys", count: 1, revenue: 0 },
    ]);
    assert.equal(i.sales_by_category.reduce((s2, x) => s2 + x.revenue, 0), i.revenue_total);
    assert.equal(i.sales_by_category.reduce((s2, x) => s2 + x.count, 0), i.sold_count);

    assert.equal(i.listed_count, 4);
    assert.equal(i.listed_value, 120 + 80 + 60, "null prices ignored; EUR summed with USD (see report)");
  });

  test("more than 8 categories: top 7 plus Other", async () => {
    const ins = db.prepare("INSERT INTO items (title, category, price, sold_price, status, listed_at, sold_at) VALUES (?, ?, ?, ?, 'sold', ?, ?)");
    const soldAt = new Date(`${monthKey(0)}-01T00:00:02.000Z`).toISOString();
    for (let k = 1; k <= 6; k++) ins.run(`cat ${k}`, `Cat ${k}`, k, k, ago(40), soldAt);
    // Categories now: Bikes 1130, Books 80, Uncategorized 40, Toys 0, Cat1..6 (1..6) = 10 categories.
    const i = await insights();
    assert.equal(i.sales_by_category.length, 8);
    assert.deepEqual(i.sales_by_category.slice(0, 7).map((x) => x.category), ["Bikes", "Books", "Uncategorized", "Cat 6", "Cat 5", "Cat 4", "Cat 3"]);
    assert.deepEqual(i.sales_by_category[7], { category: "Other (3)", count: 3, revenue: 2 + 1 + 0 });
    assert.equal(i.sales_by_category.reduce((s2, x) => s2 + x.revenue, 0), i.revenue_total);
  });
});
