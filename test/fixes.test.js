// Regression tests for issues found during the validation round (sold date, price validation,
// accepting offers, marketplace request validation).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, startFakeClaude, api, login, createItem, waitFor, fakeMessage } from "./helpers.js";

let claude, server, cookie;

before(async () => {
  // Answers marketplace-version requests with one short version per requested site.
  claude = await startFakeClaude((body) => {
    const found = JSON.stringify(body.output_config?.format?.schema ?? {}).match(/"enum":\[([^\]]*)\]/);
    const ids = found ? JSON.parse(`[${found[1]}]`) : [];
    const versions = ids.map((id) => ({ marketplace: id, title: "Bike", description: "A good bike.", hashtags: [], category_suggestion: "Bikes", notes: "" }));
    return fakeMessage({ content: [{ type: "text", text: JSON.stringify({ versions }) }] });
  });
  server = await startServer({ env: { ...claude.env, TRUST_PROXY: "true" } });
  cookie = await login(server);
});
after(async () => { await server?.stop(); await claude?.stop(); });

const patch = (id, body) => api(server, `/api/items/${id}`, { method: "PATCH", cookie, body });

test("editing a sold item keeps its original sale date", async () => {
  const item = await createItem(server, cookie, { title: "Lamp", price: 20, status: "listed" });
  const sold = (await patch(item.id, { status: "sold", sold_price: 18 })).body;
  assert.ok(sold.sold_at, "sale date is set when the item becomes sold");
  await new Promise((r) => setTimeout(r, 1100));
  const edited = (await patch(item.id, { status: "sold", description: "Sold to a neighbour" })).body;
  assert.equal(edited.sold_at, sold.sold_at, "the editor sends status=sold again; the date must not move");
});

test("prices cannot be negative; a minimum price of 0 means no minimum", async () => {
  const item = await createItem(server, cookie, { title: "Chair", price: 30 });
  for (const field of ["price", "sold_price", "min_price"]) {
    const r = await patch(item.id, { [field]: -5 });
    assert.equal(r.status, 400, field);
    assert.match(r.body.error, /cannot be negative/);
  }
  assert.equal((await patch(item.id, { min_price: 0 })).body.min_price, null);
  assert.equal((await patch(item.id, { min_price: 25 })).body.min_price, 25);
});

async function openChat(itemId, buyer, offer) {
  const r = await api(server, `/api/public/items/${itemId}/inquiries`, {
    method: "POST", headers: { "x-forwarded-for": `10.9.0.${Math.floor(Math.random() * 250) + 1}` },
    body: { name: buyer, contact: `${buyer}@example.com`, message: "Is it available?", offer },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const chats = (await api(server, `/api/chats?item_id=${itemId}`, { cookie })).body;
  return chats.find((c) => c.buyer_name === buyer);
}

test("accepting an offer: closed chats, invalid messages and string flags", async () => {
  const item = await createItem(server, cookie, { title: "Desk", price: 100, status: "listed" });
  await patch(item.id, { min_price: 80 });
  const accept = (chatId, body) => api(server, `/api/chats/${chatId}/accept`, { method: "POST", cookie, body });

  // A closed chat must be reopened first.
  const c1 = await openChat(item.id, "closer", 90);
  await api(server, `/api/chats/${c1.id}/status`, { method: "POST", cookie, body: { status: "closed" } });
  assert.equal((await accept(c1.id, { price: 90 })).status, 409);

  // An invalid message rolls the whole accept back.
  const c2 = await openChat(item.id, "atomic", 90);
  const bad = await accept(c2.id, { price: 90, message: "x".repeat(6000) });
  assert.equal(bad.status, 400);
  const after2 = (await api(server, `/api/chats/${c2.id}`, { cookie })).body;
  assert.equal((after2.conversation ?? after2).status, "open", "chat stays open when the accept fails");

  // "false" as a string is not a confirmation, and does not reserve the item.
  const c3 = await openChat(item.id, "strings", 50);
  assert.equal((await accept(c3.id, { price: 50, override_min: "false" })).status, 409);
  const ok = await accept(c3.id, { price: 50, override_min: true, reserve: "false" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.item_status, "listed");
});

test("marketplace requests: list required, posted must be a real yes/no", async () => {
  const item = await createItem(server, cookie, { title: "Bike", description: "Road bike", price: 200 });
  const gen = (marketplaces) => api(server, `/api/items/${item.id}/marketplaces/generate`, { method: "POST", cookie, body: { marketplaces } });
  assert.equal((await gen("ebay")).status, 400, "a bare string is not silently treated as 'all sites'");

  const run = await gen(["ebay"]);
  assert.equal(run.status, 202);
  const done = await waitFor(async () => { const r = (await api(server, `/api/marketplace-runs/${run.body.id}`, { cookie })).body; return ["done", "failed"].includes(r.status) && r; });
  assert.equal(done.status, "done", done.error);
  const [v] = (await api(server, `/api/items/${item.id}/marketplaces`, { cookie })).body.versions;
  const edit = (body) => api(server, `/api/marketplace-versions/${v.id}`, { method: "PATCH", cookie, body });

  assert.equal((await edit({ posted: true })).body.posted, true);
  assert.equal((await edit({ posted: "false" })).body.posted, false, '"false" means not posted');
  assert.equal((await edit({ posted: "maybe" })).status, 400);
});
