// Selling helpers (src/extras.js): price drops, watchers, pickup, paid mark, video,
// checklist, sorting a pile of photos into items, weekly summary.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Database from "better-sqlite3";
import { startServer, startFakeClaude, fakeMessage, api, login, makeImage, waitFor } from "./helpers.js";

let server, cookie, claude;
before(async () => {
  // The fake AI answers the photo-sorting request; anything else gets a plain "ok".
  claude = await startFakeClaude((body) => {
    const sorting = typeof body?.system === "string" && body.system.includes("sort photos");
    return fakeMessage({ content: [{ type: "text", text: sorting ? 'Here: {"groups":[[1,3],[2,2,99]]}' : "ok" }] });
  });
  server = await startServer({ env: claude.env });
  cookie = await login(server);
});
after(async () => { await server?.stop(); await claude?.stop?.(); });

const sql = (fn) => { const db = new Database(path.join(server.dataDir, "app.db")); try { return fn(db); } finally { db.close(); } };

async function listedItem(fields = {}) {
  const item = (await api(server, "/api/items", { method: "POST", cookie, body: { title: "Lamp", price: 1000, min_price: 800, ...fields } })).body;
  await api(server, `/api/items/${item.id}/publish`, { method: "POST", cookie });
  return item;
}
const age = (id, days) => sql((db) => {
  db.prepare("UPDATE items SET listed_at=datetime('now', ?), created_at=datetime('now', ?) WHERE id=?").run(`-${days} days`, `-${days} days`, id);
  db.prepare("UPDATE price_history SET created_at=datetime('now', ?) WHERE item_id=?").run(`-${days} days`, id);
});

test("automatic price drop: only when switched on, never below the minimum, not after a recent offer", async () => {
  const quiet = await listedItem();
  const noFloor = await listedItem({ min_price: "" });
  const wanted = await listedItem();
  for (const i of [quiet, noFloor, wanted]) age(i.id, 10);
  await api(server, `/api/public/items/${wanted.id}/inquiries`, { method: "POST", body: { name: "Ana", contact: "ana@example.com", message: "Hola", offer: 900 } });

  assert.deepEqual((await api(server, "/api/price-drops/run", { method: "POST", cookie })).body.dropped, [], "off by default");
  assert.equal((await api(server, "/api/price-drops/run", { method: "POST" })).status, 401);
  assert.equal((await api(server, "/api/settings", { method: "PUT", cookie, body: { drop_pct: 80 } })).status, 400);
  await api(server, "/api/settings", { method: "PUT", cookie, body: { auto_drop: true, drop_days: 7, drop_pct: 10 } });

  const run = (await api(server, "/api/price-drops/run", { method: "POST", cookie })).body.dropped;
  assert.deepEqual(run.map((d) => [d.id, d.from, d.to]), [[quiet.id, 1000, 900]]);
  assert.deepEqual((await api(server, "/api/price-drops/run", { method: "POST", cookie })).body.dropped, [], "not twice in a row");

  const pub = (await api(server, `/api/public/items/${quiet.id}`)).body;
  assert.equal(pub.price, 900);
  assert.equal(pub.old_price, 1000);
  assert.equal((await api(server, "/api/public/items")).body.find((i) => i.id === quiet.id).old_price, 1000);
  assert.ok(!("min_price" in pub));

  // Two more rounds: 900 -> 810 -> the 800 floor, and it stops there.
  for (const expected of [810, 800]) {
    age(quiet.id, 10);
    assert.equal((await api(server, "/api/price-drops/run", { method: "POST", cookie })).body.dropped[0].to, expected);
  }
  age(quiet.id, 10);
  assert.deepEqual((await api(server, "/api/price-drops/run", { method: "POST", cookie })).body.dropped, []);
  await api(server, "/api/settings", { method: "PUT", cookie, body: { auto_drop: false } });
});

test("watchers: buyers join a list, a lower price flags them, the list is private", async () => {
  const item = await listedItem();
  assert.equal((await api(server, `/api/public/items/${item.id}/watch`, { method: "POST", body: { name: "Luz", contact: "nope" } })).status, 400);
  assert.equal((await api(server, `/api/public/items/999999/watch`, { method: "POST", body: { name: "Luz", contact: "3312345678" } })).status, 404);
  for (let i = 0; i < 2; i++) assert.equal((await api(server, `/api/public/items/${item.id}/watch`, { method: "POST", body: { name: "Luz", contact: "3312345678" } })).status, 201);
  assert.equal((await api(server, "/api/watchers")).status, 401);
  let mine = (await api(server, "/api/watchers", { cookie })).body.filter((w) => w.item_id === item.id);
  assert.equal(mine.length, 1, "same contact twice is one watcher");
  assert.equal(mine[0].pending, "");
  assert.ok(!JSON.stringify((await api(server, `/api/public/items/${item.id}`)).body).includes("3312345678"));

  await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { price: 1200 } });
  assert.equal((await api(server, "/api/watchers", { cookie })).body.find((w) => w.item_id === item.id).pending, "", "a higher price is not news");
  await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { price: 950 } });
  mine = (await api(server, "/api/watchers", { cookie })).body.filter((w) => w.item_id === item.id);
  assert.equal(mine[0].pending, "price");
  await api(server, `/api/watchers/${mine[0].id}/done`, { method: "POST", cookie });
  await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { status: "reserved" } });
  await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { status: "listed" } });
  assert.equal((await api(server, "/api/watchers", { cookie })).body.find((w) => w.item_id === item.id).pending, "available");
  await api(server, `/api/watchers/${mine[0].id}`, { method: "DELETE", cookie });
  assert.equal((await api(server, "/api/watchers", { cookie })).body.filter((w) => w.item_id === item.id).length, 0);
});

test("pickup time and paid mark: after the deal, from the seller's list, then a receipt", async () => {
  await api(server, "/api/settings", { method: "PUT", cookie, body: { pickup_slots: "Sábado 10:00–13:00\n\n  Domingo 17:00  " } });
  const item = await listedItem();
  const inq = await api(server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name: "Luis", contact: "luis@example.com", message: "Hola", offer: 900 } });
  const token = inq.body.chat_url.split("/").pop();
  let chat = (await api(server, `/api/public/chats/${token}`)).body;
  assert.deepEqual(chat.pickup_slots, [], "no times before the deal");
  assert.equal((await api(server, `/api/public/chats/${token}/pickup`, { method: "POST", body: { slot: "Domingo 17:00" } })).status, 400);

  const conv = (await api(server, "/api/chats", { cookie })).body.find((c) => c.item_id === item.id);
  await api(server, `/api/chats/${conv.id}/accept`, { method: "POST", cookie, body: { price: 900 } });
  chat = (await api(server, `/api/public/chats/${token}`)).body;
  assert.deepEqual(chat.pickup_slots, ["Sábado 10:00–13:00", "Domingo 17:00"]);
  assert.equal((await api(server, `/api/public/chats/${token}/pickup`, { method: "POST", body: { slot: "Lunes 3am" } })).status, 400);
  assert.equal((await api(server, `/api/public/chats/${token}/pickup`, { method: "POST", body: { slot: "Domingo 17:00" } })).status, 200);
  assert.equal((await api(server, `/api/public/chats/badtoken/pickup`, { method: "POST", body: { slot: "Domingo 17:00" } })).status, 404);

  assert.equal((await api(server, `/api/chats/${conv.id}/paid`, { method: "POST", body: {} })).status, 401);
  assert.equal((await api(server, `/api/chats/${conv.id}/paid`, { method: "POST", cookie, body: {} })).status, 200);
  chat = (await api(server, `/api/public/chats/${token}`)).body;
  assert.equal(chat.pickup, "Domingo 17:00");
  assert.ok(chat.paid_at);
  assert.equal(chat.order_no, conv.id);
  const row = (await api(server, "/api/chats", { cookie })).body.find((c) => c.id === conv.id);
  assert.equal(row.pickup, "Domingo 17:00");
  assert.ok(row.paid_at);
  await api(server, `/api/chats/${conv.id}/paid`, { method: "POST", cookie, body: { paid: false } });
  assert.equal((await api(server, `/api/public/chats/${token}`)).body.paid_at, null);
});

test("checklist: only known values are kept and buyers see them", async () => {
  const item = await listedItem();
  const saved = await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { checklist: { works: "yes", cosmetic: "light", original_box: "<script>", extra: "x" } } });
  assert.deepEqual(saved.body.checklist, { works: "yes", cosmetic: "light" });
  assert.deepEqual((await api(server, `/api/public/items/${item.id}`)).body.checklist, { works: "yes", cosmetic: "light" });
});

test("video: a real video file is stored and shown; other files are refused", async () => {
  const item = await listedItem();
  const send = (bytes, type, name) => { const fd = new FormData(); fd.append("video", new Blob([bytes], { type }), name); return api(server, `/api/items/${item.id}/video`, { method: "POST", cookie, body: fd }); };
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypmp42"), Buffer.alloc(200)]);
  assert.equal((await send(Buffer.from("<html><script>alert(1)</script>"), "video/mp4", "x.mp4")).status, 400, "wrong content");
  assert.equal((await send(mp4, "text/html", "x.html")).status, 400, "wrong type");
  const anon = new FormData(); anon.append("video", new Blob([mp4], { type: "video/mp4" }), "a.mp4");
  assert.equal((await api(server, `/api/items/${item.id}/video`, { method: "POST", body: anon })).status, 401);
  const ok = await send(mp4, "video/mp4", "../../evil.html");
  assert.equal(ok.status, 200);
  assert.match(ok.body.video, /^\d+-\d+-[0-9a-f]{16}\.mp4$/);
  const pub = (await api(server, `/api/public/items/${item.id}`)).body;
  assert.equal(pub.video, `/uploads/${ok.body.video}`);
  const file = await fetch(server.url + pub.video);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-type"), /video\/mp4/);
  await api(server, `/api/items/${item.id}/video`, { method: "DELETE", cookie });
  assert.equal((await api(server, `/api/public/items/${item.id}`)).body.video, null);
  assert.equal((await fetch(server.url + pub.video)).status, 404);
});

test("several items at once: the AI's grouping is checked before items are made", async () => {
  const fd = new FormData();
  for (const color of [{ r: 255, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 0, b: 255 }, { r: 9, g: 9, b: 9 }]) {
    fd.append("photos", new Blob([await makeImage({ color })], { type: "image/jpeg" }), "p.jpg");
  }
  assert.equal((await api(server, "/api/items/bulk", { method: "POST", body: new FormData() })).status, 401);
  const r = await api(server, "/api/items/bulk", { method: "POST", cookie, body: fd });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  // The fake answer was {"groups":[[1,3],[2,2,99]]}: duplicates and unknown numbers are dropped,
  // and the photo it forgot (4) becomes its own item.
  assert.deepEqual(r.body.items.map((i) => i.photos.length), [2, 1, 1]);
  assert.ok(r.body.items.every((i) => i.status === "draft"));
  await waitFor(() => claude.requests.length >= 1, { message: "the sorting request" });
  const first = claude.requests[0].body;
  assert.match(first.model, /haiku/, "the cheap model sorts the photos");
});

test("weekly summary lists sales and is private", async () => {
  const item = await listedItem({ title: "Silla vendida" });
  await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { status: "sold", sold_price: 750 } });
  assert.equal((await api(server, "/api/summary/weekly")).status, 401);
  const w = (await api(server, "/api/summary/weekly", { cookie })).body;
  assert.ok(w.sold.some((s) => s.id === item.id && s.price === 750));
  assert.ok(w.sold_total >= 750);
  assert.match(w.text, /Silla vendida/);
});

test("the store only gets the WhatsApp number and the bundle discount", async () => {
  await api(server, "/api/settings", { method: "PUT", cookie, body: { bundle_pct: 10, whatsapp: "5213312345678", bank_clabe: "012180001234567897" } });
  assert.deepEqual((await api(server, "/api/public/store")).body, { wa: "5213312345678", pct: 10 });
});

test("a pickup time is only a request until the seller confirms it", async () => {
  await api(server, "/api/settings", { method: "PUT", cookie, body: { pickup_slots: "Sábado 10:00\nDomingo 17:00" } });
  const item = await listedItem();
  const inq = await api(server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name: "Eva", contact: "3311112222", message: "Hola", offer: 900 } });
  const token = inq.body.chat_url.split("/").pop();
  const conv = (await api(server, "/api/chats", { cookie })).body.find((c) => c.item_id === item.id);
  await api(server, `/api/chats/${conv.id}/accept`, { method: "POST", cookie, body: { price: 900 } });
  const chat = async () => (await api(server, `/api/public/chats/${token}`)).body;

  assert.equal((await api(server, `/api/chats/${conv.id}/pickup`, { method: "POST", cookie, body: {} })).status, 400, "nothing to confirm yet");
  await api(server, `/api/public/chats/${token}/pickup`, { method: "POST", body: { slot: "Sábado 10:00" } });
  assert.equal((await chat()).pickup_ok, false);
  assert.equal((await api(server, `/api/chats/${conv.id}/pickup`, { method: "POST", body: {} })).status, 401, "only the seller confirms");
  assert.equal((await api(server, `/api/public/chats/${token}/pickup`, { method: "POST", body: { slot: "Sábado 10:00", confirm: true, pickup_ok: 1 } })).body.pickup_ok, false, "the buyer cannot confirm it");

  await api(server, `/api/chats/${conv.id}/pickup`, { method: "POST", cookie, body: {} });
  assert.equal((await chat()).pickup_ok, true);
  assert.equal((await api(server, "/api/chats", { cookie })).body.find((c) => c.id === conv.id).pickup_ok, 1);
  await api(server, `/api/public/chats/${token}/pickup`, { method: "POST", body: { slot: "Sábado 10:00" } });
  assert.equal((await chat()).pickup_ok, true, "choosing the same time again keeps the confirmation");
  await api(server, `/api/public/chats/${token}/pickup`, { method: "POST", body: { slot: "Domingo 17:00" } });
  assert.equal((await chat()).pickup_ok, false, "a changed time needs a new confirmation");

  await api(server, `/api/chats/${conv.id}/pickup`, { method: "POST", cookie, body: { confirm: false } });
  const after = await chat();
  assert.equal(after.pickup, null, "turned down: the buyer picks again");
  assert.equal(after.pickup_ok, false);
});
