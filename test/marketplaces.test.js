// Marketplace versions: config, generate runs (against the fake Claude API), limits,
// editing, posted state and failure handling.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  startServer, startFakeClaude, api, login, createItem, waitFor, tempDir,
  fakeMessage, isResearchRequest, isListingRequest,
} from "./helpers.js";

const LIMITS = { facebook: 100, ebay: 80, mercadolibre: 60, wallapop: 50 };
const ALL_IDS = Object.keys(LIMITS);

// ---------------------------------------------------------------- feature helpers

/** One structured-output entry for a marketplace. */
const version = (marketplace, over = {}) => ({
  marketplace,
  title: `${marketplace} title for Trek FX 3`,
  description: `${marketplace} description.\nCondition: good`,
  hashtags: ["trek", "bike"],
  category_suggestion: "Bikes",
  notes: `${marketplace} tip`,
  ...over,
});

/** A fake Claude reply carrying versions for the marketplaces listed in the request schema. */
const versionsReply = (body, over = {}) => {
  const ids = requestedIds(body);
  return fakeMessage({
    content: [{ type: "text", text: JSON.stringify({ versions: ids.map((id) => version(id, over[id])) }) }],
    usage: { input_tokens: 700, output_tokens: 400 },
  });
};

/** Marketplace ids the app asked for, read from the JSON schema enum in the request. */
function requestedIds(body) {
  const schema = body.output_config.format.schema;
  const found = JSON.stringify(schema).match(/"enum":\[([^\]]*)\]/);
  return found ? JSON.parse(`[${found[1]}]`) : [];
}

const userText = (body) => {
  const c = body.messages[0].content;
  return typeof c === "string" ? c : c.map((b) => b.text ?? "").join("\n");
};

const isMarketplaceRequest = (body) => isListingRequest(body) && userText(body).includes("<marketplace id=");

const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

const apiError = (status, type, message = "boom") => ({ status, body: { type: "error", error: { type, message } } });

// ---------------------------------------------------------------- shared server

let claude, server, cookie, handler;
before(async () => {
  claude = await startFakeClaude((body, ctx) => handler(body, ctx));
  server = await startServer({ env: { ...claude.env, MARKETPLACES: undefined } });
  cookie = await login(server);
});
after(async () => {
  await server?.stop();
  await claude?.stop();
});
beforeEach(() => {
  claude.requests.length = 0;
  handler = (body) => versionsReply(body);
});

const mpRun = async (id, s = server, c = cookie) => (await api(s, `/api/marketplace-runs/${id}`, { cookie: c })).body;
const waitMpRun = (id, s = server, c = cookie) =>
  waitFor(async () => { const r = await mpRun(id, s, c); return ["done", "failed"].includes(r.status) && r; },
    { message: `marketplace run ${id} to finish` });
const generate = (itemId, marketplaces, s = server, c = cookie) =>
  api(s, `/api/items/${itemId}/marketplaces/generate`, { method: "POST", cookie: c, body: marketplaces ? { marketplaces } : {} });
async function generateDone(itemId, marketplaces) {
  const r = await generate(itemId, marketplaces);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const run = await waitMpRun(r.body.id);
  assert.equal(run.status, "done", run.error);
  return run;
}
const versionsOf = async (itemId) => (await api(server, `/api/items/${itemId}/marketplaces`, { cookie })).body.versions;
const byMarket = (versions) => Object.fromEntries(versions.map((v) => [v.marketplace, v]));
const newItem = (fields = {}) => createItem(server, cookie, { title: "Trek FX 3 hybrid bike", price: 450, seller_notes: "size M", ...fields });

// ---------------------------------------------------------------- tests

test("every marketplace route requires login", async () => {
  const item = await newItem();
  const routes = [
    ["GET", "/api/marketplaces"],
    ["GET", "/api/marketplaces/posted"],
    ["GET", `/api/items/${item.id}/marketplaces`],
    ["POST", `/api/items/${item.id}/marketplaces/generate`],
    ["GET", "/api/marketplace-runs/1"],
    ["PATCH", "/api/marketplace-versions/1"],
    ["DELETE", "/api/marketplace-versions/1"],
  ];
  for (const [method, path] of routes) {
    const r = await api(server, path, { method, body: method === "GET" || method === "DELETE" ? undefined : {} });
    assert.equal(r.status, 401, `${method} ${path}`);
    const bad = await api(server, path, { method, cookie: "session=forged", body: method === "GET" || method === "DELETE" ? undefined : {} });
    assert.equal(bad.status, 401, `${method} ${path} with a forged cookie`);
  }
  assert.equal(claude.requests.length, 0);
});

test("GET /api/marketplaces lists all sites with limits by default", async () => {
  const r = await api(server, "/api/marketplaces", { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map((m) => m.id), ALL_IDS);
  for (const m of r.body) {
    assert.equal(m.titleLimit, LIMITS[m.id]);
    assert.ok(m.name && m.short);
    assert.equal(typeof m.hashtags, "boolean");
  }
  const w = r.body.find((m) => m.id === "wallapop");
  assert.equal(w.descriptionLimit, 640);
  assert.equal(w.language, "Spanish");
  assert.equal(r.body.find((m) => m.id === "ebay").hashtags, false);
  assert.equal(r.body.find((m) => m.id === "ebay").language, "English");
});

test("MARKETPLACES env filters the sites and ignores unknown ids", async () => {
  const s = await startServer({ env: { ...claude.env, MARKETPLACES: " eBay, wallapop ,bogus,," } });
  try {
    const c = await login(s);
    const list = (await api(s, "/api/marketplaces", { cookie: c })).body;
    assert.deepEqual(list.map((m) => m.id), ["ebay", "wallapop"]);
    assert.match(s.logs, /unknown id\(s\) ignored: bogus/);

    const item = await createItem(s, c, { title: "Lamp" });
    // A site that exists but is not enabled is not accepted.
    assert.equal((await generate(item.id, ["facebook"], s, c)).status, 400);
    // Default selection = enabled sites only.
    const r = await generate(item.id, undefined, s, c);
    assert.equal(r.status, 202);
    assert.deepEqual(r.body.marketplaces, ["ebay", "wallapop"]);
    assert.equal((await waitMpRun(r.body.id, s, c)).status, "done");
    const versions = (await api(s, `/api/items/${item.id}/marketplaces`, { cookie: c })).body.versions;
    assert.deepEqual(versions.map((v) => v.marketplace).sort(), ["ebay", "wallapop"]);
  } finally { await s.stop(); }
});

test("generate: 202 + run, polling reaches done, versions stored for exactly the selected sites", async () => {
  const item = await newItem();
  const g = gate();
  handler = async (body) => { await g.p; return versionsReply(body); };

  const r = await generate(item.id, ["ebay", "wallapop", "ebay"]);
  assert.equal(r.status, 202);
  assert.equal(r.body.status, "running");
  assert.equal(r.body.item_id, item.id);
  assert.deepEqual(r.body.marketplaces, ["ebay", "wallapop"], "duplicates removed");

  const during = (await api(server, `/api/items/${item.id}/marketplaces`, { cookie })).body;
  assert.equal(during.run.id, r.body.id);
  assert.equal(during.run.status, "running");
  assert.deepEqual(during.versions, []);

  g.open();
  const run = await waitMpRun(r.body.id);
  assert.equal(run.status, "done", run.error);
  assert.ok(run.finished_at);
  assert.deepEqual(run.usage, { model: "claude-haiku-5-5", input_tokens: 700, output_tokens: 400 });

  const versions = await versionsOf(item.id);
  assert.deepEqual(versions.map((v) => v.marketplace).sort(), ["ebay", "wallapop"]);
  const v = byMarket(versions);
  assert.equal(v.ebay.title, "ebay title for Trek FX 3");
  assert.equal(v.ebay.description, "ebay description.\nCondition: good");
  assert.equal(v.ebay.price, 450, "price copied from the item");
  assert.equal(v.ebay.posted, false);
  assert.equal(v.ebay.posted_url, "");
  assert.deepEqual(v.ebay.extra, { hashtags: [], category_suggestion: "Bikes", notes: "ebay tip" });
  assert.deepEqual(v.wallapop.extra.hashtags, ["trek", "bike"]);

  // Only the selected sites were asked for, in one call.
  assert.equal(claude.requests.length, 1);
  assert.deepEqual(requestedIds(claude.requests[0].body), ["ebay", "wallapop"]);
  const text = userText(claude.requests[0].body);
  assert.match(text, /<marketplace id="ebay">/);
  assert.match(text, /<marketplace id="wallapop">/);
  assert.doesNotMatch(text, /<marketplace id="facebook">/);
  assert.match(text, /Trek FX 3 hybrid bike/);

  // Default selection (no body) = all enabled sites.
  const all = await generateDone(item.id);
  assert.deepEqual(all.marketplaces, ALL_IDS);
  assert.deepEqual((await versionsOf(item.id)).map((x) => x.marketplace).sort(), [...ALL_IDS].sort());
});

test("generate: bad selection 400, missing item 404, empty item 400, concurrent 409", async () => {
  const item = await newItem();
  for (const marketplaces of [[], ["bogus"], ["", "nope"]]) {
    const r = await generate(item.id, marketplaces);
    assert.equal(r.status, 400, JSON.stringify(marketplaces));
    assert.match(r.body.error, /at least one marketplace/);
  }
  assert.equal((await generate(999999, ["ebay"])).status, 404);
  assert.equal((await api(server, "/api/items/999999/marketplaces", { cookie })).status, 404);
  assert.equal((await api(server, "/api/marketplace-runs/999999", { cookie })).status, 404);

  const empty = await createItem(server, cookie, {});
  assert.equal((await generate(empty.id, ["ebay"])).status, 400);
  assert.equal(claude.requests.length, 0, "nothing sent to Claude for rejected requests");

  const g = gate();
  handler = async (body) => { await g.p; return versionsReply(body); };
  const first = await generate(item.id, ["ebay"]);
  assert.equal(first.status, 202);
  const second = await generate(item.id, ["facebook"]);
  assert.equal(second.status, 409);
  // A different item is not blocked.
  const other = await newItem();
  const third = await generate(other.id, ["ebay"]);
  assert.equal(third.status, 202);
  g.open();
  assert.equal((await waitMpRun(first.body.id)).status, "done");
  assert.equal((await waitMpRun(third.body.id)).status, "done");
  // Once finished, a new run is allowed.
  await generateDone(item.id, ["facebook"]);
});

test("limits are enforced in code: titles/descriptions truncated at word boundaries, hashtags cleared", async () => {
  const item = await newItem();
  const longTitle = "Trek FX3 hybrid bicycle medium frame aluminium carbon fork disc brakes 2021 model great shape " +
    "barely ridden commuter bike with lights and fenders included";
  const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
  handler = (body) => versionsReply(body, Object.fromEntries(ALL_IDS.map((id) => [id, {
    title: longTitle, description: words, hashtags: ["#trek", "road bike", "trek", ""],
  }])));
  await generateDone(item.id, ALL_IDS);
  const v = byMarket(await versionsOf(item.id));

  const normalized = longTitle.replace(/\s+/g, " ");
  const longWords = new Set(longTitle.split(/\s+/));
  for (const id of ALL_IDS) {
    const t = v[id].title;
    assert.ok(t.length <= LIMITS[id], `${id} title ${t.length} > ${LIMITS[id]}`);
    assert.ok(t.length >= LIMITS[id] * 0.6, `${id} title not cut too short`);
    assert.ok(normalized.startsWith(t), `${id} title is a prefix`);
    assert.ok(longWords.has(t.split(" ").at(-1)), `${id} title ends on a whole word: "${t}"`);
  }

  // Wallapop has a description limit and hashtags: room is left for "\n\n#trek #roadbike".
  const w = v.wallapop;
  assert.deepEqual(w.extra.hashtags, ["trek", "roadbike"], "deduped, '#' and spaces stripped, empty dropped");
  const tagText = "\n\n" + w.extra.hashtags.map((h) => "#" + h).join(" ");
  assert.ok(w.description.length + tagText.length <= 640, `wallapop description ${w.description.length}`);
  assert.ok(w.description.length >= 640 * 0.6 - tagText.length);
  assert.ok(words.startsWith(w.description));
  assert.match(w.description, /word\d+$/, "description ends on a whole word");
  assert.ok(words.split(" ").includes(w.description.split(" ").at(-1)), `last word intact: ${w.description.slice(-20)}`);

  // Sites without a description limit keep the full text.
  assert.equal(v.ebay.description, words);
  // Hashtags only for sites that allow them.
  assert.deepEqual(v.ebay.extra.hashtags, []);
  assert.deepEqual(v.mercadolibre.extra.hashtags, []);
  assert.deepEqual(v.facebook.extra.hashtags, ["trek", "roadbike"]);
});

test("a description over the limit is cut at a sentence or line break when there is one", async () => {
  const item = await newItem();
  const sentence = "This bike is in good shape. ";
  const desc = sentence.repeat(40).trim(); // > 640
  handler = (body) => versionsReply(body, { wallapop: { description: desc, hashtags: [] } });
  await generateDone(item.id, ["wallapop"]);
  const w = byMarket(await versionsOf(item.id)).wallapop;
  assert.ok(w.description.length <= 640);
  assert.ok(w.description.length > 600);
  assert.match(w.description, /shape\.$/);
});

test("the request: model, structured output, no forbidden sampling params, research notes when available", async () => {
  const item = await newItem({ title: "Trek FX 3", seller_notes: "small scratch on top tube" });
  await generateDone(item.id, ["ebay"]);
  assert.equal(claude.requests.length, 1);
  const req = claude.requests[0];
  assert.equal(req.path.split("?")[0], "/v1/messages");
  assert.ok(req.headers.authorization === "Bearer test" || req.headers["x-api-key"] === "test");
  const body = req.body;
  assert.equal(body.model, "claude-haiku-5-5");
  assert.ok(isListingRequest(body));
  assert.equal(body.output_config.format.type, "json_schema");
  assert.ok(!("thinking" in body) || body.thinking?.type !== "disabled", "must not send thinking: disabled");
  const raw = JSON.stringify(body);
  assert.doesNotMatch(raw, /budget_tokens/);
  for (const k of ["temperature", "top_p", "top_k"]) assert.ok(!(k in body), `must not send ${k}`);
  assert.ok(!isResearchRequest(body), "no web search in the marketplace call");
  const text = userText(body);
  assert.match(text, /small scratch on top tube/);
  assert.match(text, /Title limit: 80 characters/);
  assert.doesNotMatch(text, /<research_notes>/, "no research notes before an AI run");

  // Seed a completed AI listing run through the normal pipeline, then generate again.
  handler = (b) => {
    if (isResearchRequest(b)) return fakeMessage({ content: [{ type: "text", text: "## Identification\nTrek FX 3 2021 RESEARCH-MARKER" }] });
    if (isListingRequest(b) && !isMarketplaceRequest(b)) {
      return fakeMessage({ content: [{ type: "text", text: JSON.stringify({
        title: "Trek FX 3", description: "d", category: "Bikes", brand: "Trek", model: "FX 3", condition: "good",
        currency: "USD", price_suggested: 450, price_low: 400, price_high: 500, quick_sale_price: 420,
        pricing_rationale: "r", confidence: "medium", keywords: [], comparables: [], questions_for_seller: [], photo_tips: [], buyer_faq: [], shipping_note: "", social_caption: "",
      }) }] });
    }
    return versionsReply(b);
  };
  const ai = await api(server, `/api/items/${item.id}/ai`, { method: "POST", cookie, body: {} });
  assert.equal(ai.status, 202);
  const aiRun = await waitFor(async () => {
    const r = (await api(server, `/api/runs/${ai.body.id}`, { cookie })).body;
    return ["done", "failed"].includes(r.status) && r;
  });
  assert.equal(aiRun.status, "done", aiRun.error);

  claude.requests.length = 0;
  await generateDone(item.id, ["ebay"]);
  assert.match(userText(claude.requests[0].body), /<research_notes>[\s\S]*RESEARCH-MARKER[\s\S]*<\/research_notes>/);

  // A later failed AI run does not hide the notes of the completed one.
  handler = (b) => (isResearchRequest(b) ? apiError(400, "invalid_request_error") : versionsReply(b));
  const ai2 = await api(server, `/api/items/${item.id}/ai`, { method: "POST", cookie, body: {} });
  await waitFor(async () => (await api(server, `/api/runs/${ai2.body.id}`, { cookie })).body.status === "failed");
  claude.requests.length = 0;
  await generateDone(item.id, ["ebay"]);
  assert.match(userText(claude.requests[0].body), /RESEARCH-MARKER/);
});

test("regenerate keeps price, posted and posted_url but replaces title and description", async () => {
  const item = await newItem();
  await generateDone(item.id, ["ebay"]);
  const v = byMarket(await versionsOf(item.id)).ebay;
  const p = await api(server, `/api/marketplace-versions/${v.id}`, {
    method: "PATCH", cookie, body: { price: 399.5, posted: true, posted_url: "https://www.ebay.com/itm/123" },
  });
  assert.equal(p.status, 200, JSON.stringify(p.body));

  handler = (body) => versionsReply(body, { ebay: { title: "New eBay title", description: "New description" } });
  await generateDone(item.id, ["ebay"]);
  const after = await versionsOf(item.id);
  assert.equal(after.length, 1);
  assert.equal(after[0].id, v.id, "same row is updated");
  assert.equal(after[0].title, "New eBay title");
  assert.equal(after[0].description, "New description");
  assert.equal(after[0].price, 399.5);
  assert.equal(after[0].posted, true);
  assert.equal(after[0].posted_url, "https://www.ebay.com/itm/123");
  assert.equal(after[0].posted_at, p.body.posted_at);
});

test("PATCH / DELETE a version, posted list, cascade on item delete", async () => {
  const item = await newItem();
  await generateDone(item.id, ["ebay", "wallapop"]);
  const v = byMarket(await versionsOf(item.id));
  const patch = (id, body) => api(server, `/api/marketplace-versions/${id}`, { method: "PATCH", cookie, body });

  const ok = await patch(v.ebay.id, { title: "  Edited title  ", description: "Edited", price: "120" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.title, "Edited title");
  assert.equal(ok.body.description, "Edited");
  assert.equal(ok.body.price, 120);
  assert.equal((await patch(v.ebay.id, { price: "" })).body.price, null);
  assert.equal((await patch(v.ebay.id, { title: "x".repeat(80) })).status, 200, "exactly at the limit is fine");

  const long = await patch(v.ebay.id, { title: "x".repeat(81) });
  assert.equal(long.status, 400);
  assert.match(long.body.error, /81 characters; eBay allows 80/);
  assert.equal((await patch(v.wallapop.id, { title: "y".repeat(51) })).status, 400);
  assert.equal((await patch(v.wallapop.id, { description: "z".repeat(641) })).status, 400);
  assert.equal((await patch(v.ebay.id, { price: -1 })).status, 400);
  assert.equal((await patch(v.ebay.id, { price: "abc" })).status, 400);
  for (const url of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,x", "ftp://x", "//evil.com", " javascript:alert(1)"]) {
    const r = await patch(v.ebay.id, { posted_url: url });
    assert.equal(r.status, 400, url);
  }
  assert.equal((await patch(999999, { title: "x" })).status, 404);
  // Rejected edits changed nothing.
  const unchanged = byMarket(await versionsOf(item.id)).ebay;
  assert.equal(unchanged.title, "x".repeat(80));
  assert.equal(unchanged.posted_url, "");

  // Posted toggle.
  assert.deepEqual((await api(server, "/api/marketplaces/posted", { cookie })).body[item.id], undefined);
  const posted = await patch(v.ebay.id, { posted: true, posted_url: "https://ebay.com/itm/1" });
  assert.equal(posted.status, 200);
  assert.equal(posted.body.posted, true);
  assert.ok(posted.body.posted_at);
  assert.equal(posted.body.posted_url, "https://ebay.com/itm/1");
  const again = await patch(v.ebay.id, { posted: true });
  assert.equal(again.body.posted_at, posted.body.posted_at, "posted_at kept when already posted");
  await patch(v.wallapop.id, { posted: true });
  assert.deepEqual((await api(server, "/api/marketplaces/posted", { cookie })).body[item.id], ["ebay", "wallapop"]);

  const unposted = await patch(v.ebay.id, { posted: false });
  assert.equal(unposted.body.posted, false);
  assert.equal(unposted.body.posted_at, null);
  assert.deepEqual((await api(server, "/api/marketplaces/posted", { cookie })).body[item.id], ["wallapop"]);
  assert.equal((await patch(v.ebay.id, { posted_url: "" })).body.posted_url, "", "URL can be cleared");

  // DELETE
  const del = await api(server, `/api/marketplace-versions/${v.ebay.id}`, { method: "DELETE", cookie });
  assert.equal(del.status, 200);
  assert.deepEqual((await versionsOf(item.id)).map((x) => x.marketplace), ["wallapop"]);
  assert.equal((await patch(v.ebay.id, { title: "x" })).status, 404);

  // Deleting the item removes its versions and runs (FK cascade).
  assert.equal((await api(server, `/api/items/${item.id}`, { method: "DELETE", cookie })).status, 200);
  assert.equal((await patch(v.wallapop.id, { title: "x" })).status, 404);
  assert.equal((await api(server, "/api/marketplaces/posted", { cookie })).body[item.id], undefined);
});

test("failure paths end the run as failed with a readable error, and the server keeps working", async () => {
  const item = await newItem();
  const cases = [
    {
      name: "refusal",
      reply: () => fakeMessage({ content: [], stop_reason: "refusal", stop_details: { type: "refusal", explanation: "Not allowed." } }),
      error: /^Marketplace agent declined: Not allowed\.$/,
    },
    {
      name: "refusal without reason",
      reply: () => fakeMessage({ content: [], stop_reason: "refusal", stop_details: null }),
      error: /^Marketplace agent declined: no reason given$/,
    },
    {
      name: "refusal with partial text",
      reply: () => fakeMessage({ content: [{ type: "text", text: '{"versions": [' }], stop_reason: "refusal", stop_details: { type: "refusal", explanation: "Not allowed." } }),
      error: /^Marketplace agent declined: Not allowed\.$/,
    },
    {
      name: "invalid JSON",
      reply: () => fakeMessage({ content: [{ type: "text", text: "Sure! Here are your versions: {not json" }] }),
      error: /Failed to parse structured output/,
    },
    {
      name: "JSON not matching the schema",
      reply: () => fakeMessage({ content: [{ type: "text", text: JSON.stringify({ versions: [{ marketplace: "ebay" }] }) }] }),
      error: /Failed to parse structured output/,
    },
    {
      name: "max_tokens with no text",
      reply: () => fakeMessage({ content: [], stop_reason: "max_tokens" }),
      error: /no valid output \(stop_reason: max_tokens\)/,
    },
    {
      name: "max_tokens with partial JSON",
      reply: () => fakeMessage({ content: [{ type: "text", text: '{"versions": [{"marketplace": "ebay", "tit' }], stop_reason: "max_tokens" }),
      error: /no valid output \(stop_reason: max_tokens\)/,
    },
    { name: "HTTP 401", reply: () => apiError(401, "authentication_error", "invalid x-api-key"), error: /credentials are missing or invalid/ },
    { name: "HTTP 429", reply: () => apiError(429, "rate_limit_error"), error: /Rate limited/, retried: true },
    { name: "HTTP 500", reply: () => apiError(500, "api_error", "internal"), error: /^Claude API error 500/, retried: true },
    { name: "HTTP 529", reply: () => apiError(529, "overloaded_error", "Overloaded"), error: /^Claude API error 529/, retried: true },
  ];
  for (const c of cases) {
    claude.requests.length = 0;
    handler = c.reply;
    const r = await generate(item.id, ["ebay"]);
    assert.equal(r.status, 202, c.name);
    const run = await waitFor(async () => { const x = await mpRun(r.body.id); return ["done", "failed"].includes(x.status) && x; },
      { timeout: 20000, message: c.name });
    assert.equal(run.status, "failed", c.name);
    assert.match(run.error, c.error, `${c.name}: ${run.error}`);
    assert.ok(run.error.length <= 301, `${c.name}: short error`);
    assert.ok(run.finished_at);
    if (c.retried) assert.ok(claude.requests.length > 1, `${c.name}: SDK retried`);
    assert.deepEqual(await versionsOf(item.id), [], `${c.name}: no versions stored`);
    assert.equal((await api(server, "/api/health")).status, 200);
  }
  // The item can be generated again after failures.
  handler = (body) => versionsReply(body);
  await generateDone(item.id, ["ebay"]);
  assert.equal((await versionsOf(item.id)).length, 1);
});

test("a run in progress when the server stops is marked failed at next start", async () => {
  const dataDir = tempDir();
  const hang = gate();
  const fake = await startFakeClaude(async () => { await hang.p; return fakeMessage(); });
  let s;
  try {
    s = await startServer({ env: fake.env, dataDir });
    let c = await login(s);
    const item = await createItem(s, c, { title: "Lamp" });
    const r = await generate(item.id, ["ebay"], s, c);
    assert.equal(r.status, 202);
    await waitFor(() => fake.requests.length === 1, { message: "request to reach the fake API" });
    await s.stop();

    s = await startServer({ env: fake.env, dataDir });
    c = await login(s);
    const run = await mpRun(r.body.id, s, c);
    assert.equal(run.status, "failed");
    assert.equal(run.error, "Interrupted by server restart");
    assert.ok(run.finished_at);
    // Not stuck: a new run can start.
    assert.equal((await generate(item.id, ["ebay"], s, c)).status, 202);
  } finally {
    hang.open();
    await s?.stop();
    await fake.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
