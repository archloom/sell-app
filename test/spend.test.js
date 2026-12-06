// AI spending: models limited to Sonnet/Haiku, every call recorded, new work refused once
// AI_BUDGET_USD is spent, and the API key read from ANTHROPIC_API_KEY or `key`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, startFakeClaude, api, login, createItem, waitFor, fakeMessage } from "./helpers.js";

let claude;
before(async () => {
  // One short marketplace version per requested site.
  claude = await startFakeClaude((body) => {
    const found = JSON.stringify(body.output_config?.format?.schema ?? {}).match(/"enum":\[([^\]]*)\]/);
    const ids = found ? JSON.parse(`[${found[1]}]`) : [];
    const versions = ids.map((id) => ({ marketplace: id, title: "Bike", description: "A good bike.", hashtags: [], category_suggestion: "Bikes", notes: "" }));
    return fakeMessage({ model: body.model, usage: { input_tokens: 1000, output_tokens: 500 }, content: [{ type: "text", text: JSON.stringify({ versions }) }] });
  });
});
after(async () => { await claude?.stop(); });

async function generate(server, cookie, itemId) {
  return api(server, `/api/items/${itemId}/marketplaces/generate`, { method: "POST", cookie, body: { marketplaces: ["ebay"] } });
}
async function finish(server, cookie, runId) {
  return waitFor(async () => {
    const r = (await api(server, `/api/marketplace-runs/${runId}`, { cookie })).body;
    return ["done", "failed"].includes(r.status) && r;
  });
}

test("defaults: Sonnet for research, Haiku for rewrites; spend is recorded and capped", async () => {
  // Haiku: 1000 in + 500 out = $0.00035 per call; the cap is reached after one call.
  const server = await startServer({ env: { ...claude.env, AI_BUDGET_USD: "0.0003" } });
  try {
    const cookie = await login(server);
    const me = (await api(server, "/api/me", { cookie })).body.config;
    assert.equal(me.model, "claude-sonnet-5-5");
    assert.equal(me.light_model, "claude-haiku-5-5");
    assert.deepEqual([me.spend.budget_usd, me.spend.spent_usd], [0.0003, 0]);

    const item = await createItem(server, cookie, { title: "Bike", price: 100 });
    const run = await generate(server, cookie, item.id);
    assert.equal(run.status, 202);
    assert.equal((await finish(server, cookie, run.body.id)).status, "done");
    assert.equal(claude.requests.at(-1).body.model, "claude-haiku-5-5");

    const spend = (await api(server, "/api/ai-spend", { cookie })).body;
    assert.equal(spend.spent_usd, 0.00035, JSON.stringify(spend));
    assert.deepEqual(spend.by_feature.map((f) => [f.feature, f.model, f.calls]), [["marketplaces", "claude-haiku-5-5", 1]]);

    // Over budget: every AI route refuses before calling Claude.
    const calls = claude.requests.length;
    const blocked = await generate(server, cookie, item.id);
    assert.equal(blocked.status, 402);
    assert.match(blocked.body.error, /AI budget reached/);
    assert.equal((await api(server, `/api/items/${item.id}/ai`, { method: "POST", cookie, body: {} })).status, 402);
    assert.equal((await api(server, `/api/items/${item.id}/price-check`, { method: "POST", cookie })).status, 402);
    assert.equal(claude.requests.length, calls, "no Claude call once the budget is spent");

    assert.equal((await api(server, "/api/ai-spend")).status, 401, "spend is admin-only");
  } finally { await server.stop(); }
});

test("AI_BUDGET_USD=0 means no cap", async () => {
  const server = await startServer({ env: { ...claude.env, AI_BUDGET_USD: "0" } });
  try {
    const cookie = await login(server);
    assert.equal((await api(server, "/api/ai-spend", { cookie })).body.budget_usd, null);
  } finally { await server.stop(); }
});

test("the API key can come from an environment variable named key", async () => {
  const server = await startServer({ env: { ANTHROPIC_BASE_URL: claude.url, ANTHROPIC_API_KEY: undefined, key: "sk-from-key-variable" } });
  try {
    const cookie = await login(server);
    const item = await createItem(server, cookie, { title: "Lamp", price: 10 });
    const run = await generate(server, cookie, item.id);
    assert.equal((await finish(server, cookie, run.body.id)).status, "done");
    const h = claude.requests.at(-1).headers;
    assert.ok(h["x-api-key"] === "sk-from-key-variable" || h.authorization === "Bearer sk-from-key-variable", JSON.stringify(h));
  } finally { await server.stop(); }
});

test("Opus and other expensive models are refused unless explicitly allowed", async () => {
  for (const env of [{ CLAUDE_MODEL: "claude-opus-5-5" }, { CLAUDE_LIGHT_MODEL: "claude-fable-5-2" }]) {
    await assert.rejects(startServer({ env }), /not a Sonnet or Haiku model/);
  }
  const server = await startServer({ env: { CLAUDE_MODEL: "claude-opus-5-5", ALLOW_EXPENSIVE_MODELS: "true" } });
  try {
    const cookie = await login(server);
    assert.equal((await api(server, "/api/me", { cookie })).body.config.model, "claude-opus-5-5");
  } finally { await server.stop(); }
});
