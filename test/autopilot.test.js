// Autopilot: photos only -> the AI fills in the item and writes the marketplace versions;
// the seller reviews and publishes in one step.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  startServer, startFakeClaude, api, login, waitFor, makeImage, fakeMessage, isResearchRequest, isListingRequest,
} from "./helpers.js";

const LISTING = {
  title: "Trek FX 2 hybrid bike, size M, blue", description: "Hybrid bike in good condition, as seen in the photos.\nPickup, or shipping on request.",
  category: "Bikes", brand: "Trek", model: "FX 2", condition: "good", currency: "USD",
  price_suggested: 320, price_low: 280, price_high: 380, quick_sale_price: 290,
  pricing_rationale: "Similar bikes sold for 280-380.", confidence: "medium", keywords: ["trek", "hybrid bike"],
  comparables: [], questions_for_seller: [], photo_tips: ["The serial number under the frame"],
  buyer_faq: [{ question: "What size is it?", answer: "Medium." }], shipping_note: "Large: pickup is best.",
  social_caption: "Trek FX 2 hybrid bike for 320 USD.",
};

let claude, server, cookie;
before(async () => {
  claude = await startFakeClaude((body) => {
    if (isResearchRequest(body)) return fakeMessage({ content: [{ type: "text", text: "## Identification\nTrek FX 2" }] });
    const schema = JSON.stringify(body.output_config?.format?.schema ?? {});
    if (isListingRequest(body) && schema.includes("price_suggested")) return fakeMessage({ content: [{ type: "text", text: JSON.stringify(LISTING) }] });
    const found = schema.match(/"enum":\[([^\]]*)\]/);
    const ids = found ? JSON.parse(`[${found[1]}]`) : [];
    const versions = ids.map((id) => ({ marketplace: id, title: `Trek FX 2 (${id})`, description: "A good bike.", hashtags: [], category_suggestion: "Bikes", notes: "" }));
    return fakeMessage({ content: [{ type: "text", text: JSON.stringify({ versions }) }] });
  });
  server = await startServer({ env: claude.env });
  cookie = await login(server);
});
after(async () => { await server?.stop(); await claude?.stop(); });

async function createFromPhoto(extra = {}) {
  const fd = new FormData();
  fd.append("photos", new Blob([await makeImage()], { type: "image/jpeg" }), "bike.jpg");
  fd.append("run_ai", "true");
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const r = await api(server, "/api/items", { method: "POST", cookie, body: fd });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const getItem = async (id) => (await api(server, `/api/items/${id}`, { cookie })).body;

test("photos only: the item is filled in, marketplace versions are written, one call publishes", async () => {
  const created = await createFromPhoto();
  assert.equal(created.title, "");
  assert.ok(created.run_id);

  const item = await waitFor(async () => { const i = await getItem(created.id); return i.title && i; });
  assert.equal(item.title, LISTING.title);
  assert.match(item.description, /as seen in the photos/);
  assert.deepEqual([item.price, item.price_low, item.price_high], [320, 280, 380]);
  assert.deepEqual([item.brand, item.model, item.category, item.condition], ["Trek", "FX 2", "Bikes", "good"]);
  assert.equal(item.status, "draft", "nothing is published without the seller");
  assert.deepEqual([item.runs[0].auto, item.runs[0].applied, item.runs[0].status], [1, true, "done"]);
  assert.equal(item.runs[0].result.buyer_faq[0].answer, "Medium.");

  const mp = await waitFor(async () => {
    const d = (await api(server, `/api/items/${created.id}/marketplaces`, { cookie })).body;
    if (d.run?.status === "failed") throw new Error(`marketplace run failed: ${d.run.error}`);
    return d.versions.length === d.marketplaces.length && d;
  });
  assert.ok(mp.versions.length >= 1);
  assert.ok(mp.versions.every((v) => v.title.startsWith("Trek FX 2")));

  assert.equal((await api(server, "/api/public/items")).body.length, 0);
  const pub = await api(server, `/api/items/${created.id}/publish`, { method: "POST", cookie });
  assert.equal(pub.status, 200);
  assert.equal(pub.body.status, "listed");
  assert.equal((await api(server, "/api/public/items")).body[0].title, LISTING.title);
});

test("autopilot keeps what the seller already typed", async () => {
  const created = await createFromPhoto({ title: "My own title", price: "500" });
  const item = await waitFor(async () => { const i = await getItem(created.id); return i.runs[0]?.status === "done" && i.description && i; });
  assert.equal(item.title, "My own title");
  assert.equal(item.price, 500);
  assert.equal(item.brand, "Trek", "empty fields are still filled");
});

test("a manual re-run waits for review; publishing needs a title and a price", async () => {
  const blank = (await api(server, "/api/items", { method: "POST", cookie, body: { seller_notes: "old lamp" } })).body;
  const bad = await api(server, `/api/items/${blank.id}/publish`, { method: "POST", cookie });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /title and a price/);

  const run = await api(server, `/api/items/${blank.id}/ai`, { method: "POST", cookie, body: {} });
  assert.equal(run.status, 202);
  const done = await waitFor(async () => { const r = (await api(server, `/api/runs/${run.body.id}`, { cookie })).body; return r.status === "done" && r; });
  assert.deepEqual([done.auto, done.applied], [0, false]);
  assert.equal((await getItem(blank.id)).title, "", "a manual run does not change the item until applied");
  assert.equal((await api(server, `/api/items/${blank.id}/publish`, { method: "POST" })).status, 401);
});

test("answers to the AI's questions are saved and the listing is rewritten; the quick-sale price becomes the private floor", async () => {
  const created = await createFromPhoto();
  const first = await waitFor(async () => { const i = await getItem(created.id); return i.title && i; });
  assert.equal(first.min_price, 290);
  await api(server, `/api/items/${created.id}`, { method: "PATCH", cookie, body: { title: "Old title", min_price: 250 } });

  const run = await api(server, `/api/items/${created.id}/ai`, { method: "POST", cookie, body: { answers: "Does it have lights? Yes, front and rear.", auto: "replace" } });
  assert.equal(run.status, 202);
  const item = await waitFor(async () => { const i = await getItem(created.id); return i.runs[0].id === run.body.id && i.runs[0].status === "done" && i; });
  assert.equal(item.runs[0].auto, 2);
  assert.equal(item.title, LISTING.title, "the rewritten listing replaces the old text");
  assert.match(item.seller_notes, /front and rear/);
  assert.equal(item.min_price, 250, "a floor the seller set is kept");
  assert.equal((await api(server, `/api/public/items/${created.id}`)).body.min_price, undefined);
});
