// AI pipeline tests against a fake Claude API (no real key or network needed).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  startServer, startFakeClaude, api, login, createItem, waitFor,
  fakeMessage, isResearchRequest, isListingRequest,
} from "./helpers.js";

const LISTING = {
  title: "Trek FX 3 Hybrid Bike, Medium, 2021",
  description: "Light hybrid bike.\nFrame: M\nCondition: good",
  category: "Bikes",
  brand: "Trek",
  model: "FX 3",
  condition: "good",
  currency: "USD",
  price_suggested: 450,
  price_low: 380,
  price_high: 520,
  quick_sale_price: 400,
  pricing_rationale: "Based on 3 sold listings.",
  confidence: "medium",
  keywords: ["trek", "fx3", "hybrid"],
  comparables: [{ title: "Trek FX 3 2021", price: 460, sold: true, source: "eBay", url: "https://example.com/1" }],
  questions_for_seller: ["Any service history?"], photo_tips: [], buyer_faq: [], shipping_note: "", social_caption: "",
};

const SEARCH_RESULTS = [
  { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "trek fx 3 used price" } },
  {
    type: "web_search_tool_result",
    tool_use_id: "srvtoolu_1",
    content: [
      { type: "web_search_result", title: "Trek FX 3 sold", url: "https://example.com/1", encrypted_content: "x", page_age: null },
      { type: "web_search_result", title: "Trek FX 3 listing", url: "https://example.com/2", encrypted_content: "y", page_age: null },
      { type: "web_search_result", title: "Duplicate", url: "https://example.com/1", encrypted_content: "z", page_age: null },
    ],
  },
];

const researchDone = (extra = []) => fakeMessage({
  content: [...extra, { type: "text", text: "## Identification\nTrek FX 3 (high confidence)\n## Price analysis\n$380-520" }],
  usage: { input_tokens: 1000, output_tokens: 200, server_tool_use: { web_search_requests: 2 } },
});
const listingDone = () => fakeMessage({
  content: [{ type: "text", text: JSON.stringify(LISTING) }],
  usage: { input_tokens: 500, output_tokens: 300 },
});

let claude, server, cookie;
let handler;
before(async () => {
  claude = await startFakeClaude((body, ctx) => handler(body, ctx));
  server = await startServer({ env: { ...claude.env, LOCATION_COUNTRY: "US", LOCATION_CITY: "Denver" } });
  cookie = await login(server);
});
after(async () => {
  await server?.stop();
  await claude?.stop();
});
beforeEach(() => { claude.requests.length = 0; });

const getRun = async (id) => (await api(server, `/api/runs/${id}`, { cookie })).body;
const waitRun = (id, statuses = ["done", "failed"]) =>
  waitFor(async () => { const r = await getRun(id); return statuses.includes(r.status) && r; }, { message: `run ${id} to reach ${statuses}` });
const startRun = async (itemId, extra) => {
  const r = await api(server, `/api/items/${itemId}/ai`, { method: "POST", cookie, body: extra ? { extra_notes: extra } : {} });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.id;
};
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

test("full run: researching -> writing -> done, stores result, sources and usage", async () => {
  const item = await createItem(server, cookie, { seller_notes: "Trek bike, size M" }, { photos: 2 });
  const researchGate = gate(), listingGate = gate();
  handler = async (body) => {
    if (isResearchRequest(body)) { await researchGate.p; return researchDone(SEARCH_RESULTS); }
    if (isListingRequest(body)) { await listingGate.p; return listingDone(); }
    throw new Error("unexpected request");
  };

  const runId = await startRun(item.id, "price to sell fast");
  await waitRun(runId, ["researching"]);
  researchGate.open();
  const writing = await waitRun(runId, ["writing"]);
  assert.match(writing.research, /Trek FX 3/);
  listingGate.open();
  const run = await waitRun(runId);

  assert.equal(run.status, "done", run.error);
  assert.deepEqual(run.result, LISTING);
  assert.deepEqual(run.sources, [
    { title: "Trek FX 3 sold", url: "https://example.com/1" },
    { title: "Trek FX 3 listing", url: "https://example.com/2" },
  ]);
  assert.deepEqual(run.usage, {
    model: "claude-sonnet-5-5",
    research: { input_tokens: 1000, output_tokens: 200, web_searches: 2 },
    listing: { input_tokens: 500, output_tokens: 300 },
  });
  assert.ok(run.finished_at);
  assert.equal(run.extra_notes, "price to sell fast");

  // The run shows up on the item and in the item list.
  const detail = (await api(server, `/api/items/${item.id}`, { cookie })).body;
  assert.equal(detail.runs[0].id, runId);
  const listed = (await api(server, "/api/items", { cookie })).body.find((i) => i.id === item.id);
  assert.equal(listed.ai_status, "done");

  // ---- what the app sent
  assert.equal(claude.requests.length, 2);
  const [research, listing] = claude.requests;
  for (const req of [research, listing]) {
    assert.equal(req.path.split("?")[0], "/v1/messages");
    // SDK 1.x sends the key as a bearer token (older versions used x-api-key).
    assert.ok(req.headers.authorization === "Bearer test" || req.headers["x-api-key"] === "test");
    assert.equal(req.body.model, "claude-sonnet-5-5");
    const raw = JSON.stringify(req.body);
    assert.ok(!("thinking" in req.body) || req.body.thinking?.type !== "disabled", "must not send thinking: disabled");
    assert.doesNotMatch(raw, /budget_tokens/);
    assert.ok(!("temperature" in req.body));
    const images = req.body.messages[0].content.filter((b) => b.type === "image");
    assert.equal(images.length, 2);
    for (const img of images) {
      assert.equal(img.source.type, "base64");
      assert.equal(img.source.media_type, "image/jpeg");
      const bytes = Buffer.from(img.source.data, "base64");
      assert.equal(bytes.subarray(0, 3).toString("hex"), "ffd8ff", "valid JPEG data");
    }
    assert.match(req.body.messages[0].content.at(-1).text, /Trek bike, size M/);
    assert.match(req.body.messages[0].content.at(-1).text, /price to sell fast/);
  }
  assert.ok(isResearchRequest(research.body));
  const tool = research.body.tools[0];
  assert.equal(tool.max_uses, 8);
  assert.deepEqual(tool.user_location, { type: "approximate", country: "US", city: "Denver" });
  assert.match(research.headers["anthropic-beta"] ?? "", /server-side-fallback-2026-07-01/);
  assert.ok(isListingRequest(listing.body));
  assert.equal(listing.body.output_config.format.type, "json_schema");
  assert.match(listing.body.messages[0].content.at(-1).text, /<research_notes>[\s\S]*Trek FX 3/);
});

test("pause_turn is continued with the paused assistant content", async () => {
  const item = await createItem(server, cookie, { seller_notes: "Trek bike" });
  let researchCalls = 0;
  handler = (body) => {
    if (isResearchRequest(body)) {
      researchCalls++;
      if (researchCalls === 1) return fakeMessage({ content: SEARCH_RESULTS, stop_reason: "pause_turn", usage: { server_tool_use: { web_search_requests: 1 } } });
      return researchDone();
    }
    return listingDone();
  };
  const run = await waitRun(await startRun(item.id));
  assert.equal(run.status, "done", run.error);
  assert.equal(researchCalls, 2);

  const second = claude.requests.filter((r) => isResearchRequest(r.body))[1].body;
  assert.equal(second.messages.length, 2);
  assert.equal(second.messages[1].role, "assistant");
  assert.deepEqual(second.messages[1].content, SEARCH_RESULTS);
  // Sources from the paused turn are kept; usage adds up over both calls.
  assert.equal(run.sources.length, 2);
  assert.deepEqual(run.usage.research, { input_tokens: 1010, output_tokens: 210, web_searches: 3 });
});

test("a refusal fails the run with a readable error", async () => {
  const item = await createItem(server, cookie, { seller_notes: "something" });
  handler = () => fakeMessage({
    content: [], stop_reason: "refusal",
    stop_details: { type: "refusal", category: "cyber", explanation: "This request is not allowed." },
  });
  const run = await waitRun(await startRun(item.id));
  assert.equal(run.status, "failed");
  assert.equal(run.error, "Research agent declined: This request is not allowed.");
  assert.equal(run.result, null);
  assert.equal(claude.requests.length, 1, "listing agent is not called after a refusal");
});

test("a refusal from the listing agent also fails the run", async () => {
  const item = await createItem(server, cookie, { seller_notes: "something" });
  handler = (body) => isResearchRequest(body)
    ? researchDone()
    : fakeMessage({ content: [], stop_reason: "refusal", stop_details: { type: "refusal", explanation: null } });
  const run = await waitRun(await startRun(item.id));
  assert.equal(run.status, "failed");
  assert.equal(run.error, "Listing agent declined: no reason given");
});

test("a listing refusal with partial text is reported as a refusal, not a JSON error", async () => {
  const item = await createItem(server, cookie, { seller_notes: "something" });
  handler = (body) => isResearchRequest(body)
    ? researchDone()
    : fakeMessage({ content: [{ type: "text", text: '{"title": "Half a lis' }], stop_reason: "refusal",
        stop_details: { type: "refusal", explanation: "Declined." } });
  const run = await waitRun(await startRun(item.id));
  assert.equal(run.status, "failed");
  assert.equal(run.error, "Listing agent declined: Declined.");
});

test("a listing cut off by max_tokens fails with a readable error", async () => {
  const item = await createItem(server, cookie, { seller_notes: "something" });
  handler = (body) => isResearchRequest(body)
    ? researchDone()
    : fakeMessage({ content: [{ type: "text", text: '{"title": "Half' }], stop_reason: "max_tokens" });
  const run = await waitRun(await startRun(item.id));
  assert.equal(run.status, "failed");
  assert.match(run.error, /^Listing agent returned no valid listing \(stop_reason: max_tokens\)/);
});

test("a 401 from the API gives the credentials error", async () => {
  const item = await createItem(server, cookie, { seller_notes: "something" });
  handler = () => ({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } });
  const run = await waitRun(await startRun(item.id));
  assert.equal(run.status, "failed");
  assert.match(run.error, /credentials are missing or invalid/);
});

test("no API key configured gives the credentials error", async () => {
  const s = await startServer({ env: { ANTHROPIC_API_KEY: undefined } });
  try {
    const c = await login(s);
    const item = await createItem(s, c, { seller_notes: "x" });
    const runId = (await api(s, `/api/items/${item.id}/ai`, { method: "POST", cookie: c, body: {} })).body.id;
    const run = await waitFor(async () => {
      const r = (await api(s, `/api/runs/${runId}`, { cookie: c })).body;
      return r.status === "failed" && r;
    });
    assert.match(run.error, /credentials/i);
  } finally { await s.stop(); }
});

test("AI run needs a photo or notes; run_ai on create starts a run", async () => {
  const empty = await createItem(server, cookie, {});
  const r = await api(server, `/api/items/${empty.id}/ai`, { method: "POST", cookie, body: {} });
  assert.equal(r.status, 400);
  assert.equal((await api(server, "/api/items/99999/ai", { method: "POST", cookie, body: {} })).status, 404);
  assert.equal((await api(server, "/api/runs/99999", { cookie })).status, 404);

  handler = (body) => (isResearchRequest(body) ? researchDone() : listingDone());
  const item = await createItem(server, cookie, { seller_notes: "Trek", run_ai: "true" });
  assert.ok(item.run_id);
  const run = await waitRun(item.run_id);
  assert.equal(run.status, "done", run.error);
});

test("apply: only some fields, then all fields", async () => {
  const item = await createItem(server, cookie, { title: "old title", description: "old desc", seller_notes: "Trek", price: 1 });
  handler = (body) => (isResearchRequest(body) ? researchDone() : listingDone());
  const runId = await startRun(item.id);
  await waitRun(runId);

  const partial = await api(server, `/api/runs/${runId}/apply`, { method: "POST", cookie, body: { fields: ["price", "price_low", "price_high"] } });
  assert.equal(partial.status, 200);
  assert.equal(partial.body.price, 450);
  assert.equal(partial.body.price_low, 380);
  assert.equal(partial.body.price_high, 520);
  assert.equal(partial.body.title, "old title");
  assert.equal(partial.body.description, "old desc");
  assert.equal((await getRun(runId)).applied, true);

  const all = await api(server, `/api/runs/${runId}/apply`, { method: "POST", cookie, body: {} });
  assert.equal(all.status, 200);
  assert.equal(all.body.title, LISTING.title);
  assert.equal(all.body.description, LISTING.description);
  assert.equal(all.body.brand, "Trek");
  assert.equal(all.body.model, "FX 3");
  assert.equal(all.body.category, "Bikes");
  assert.equal(all.body.condition, "good");
  assert.deepEqual(all.body.keywords, LISTING.keywords);
  assert.equal(all.body.seller_notes, "Trek", "seller notes are never overwritten");
  assert.equal(all.body.status, "draft", "status is not changed by apply");

  // A failed run has nothing to apply.
  handler = () => ({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "bad" } } });
  const failedId = await startRun(item.id);
  await waitRun(failedId);
  const bad = await api(server, `/api/runs/${failedId}/apply`, { method: "POST", cookie, body: {} });
  assert.equal(bad.status, 400);
});
