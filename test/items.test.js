import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { startServer, api, login, createItem, makeImage } from "./helpers.js";

let server, cookie;
before(async () => {
  server = await startServer();
  cookie = await login(server);
});
after(async () => { await server?.stop(); });

const uploadPath = (filename) => path.join(server.dataDir, "uploads", filename);

test("create, read, list, update and delete an item", async () => {
  const item = await createItem(server, cookie, {
    title: "Desk lamp", description: "Works fine", brand: "IKEA", condition: "like_new",
    price: "25", seller_notes: "bought 2022", keywords: "lamp, desk , light",
  });
  assert.equal(item.title, "Desk lamp");
  assert.equal(item.price, 25);
  assert.equal(item.status, "draft");
  assert.equal(item.currency, "USD");
  assert.deepEqual(item.keywords, ["lamp", "desk", "light"]);
  assert.deepEqual(item.photos, []);
  assert.equal(item.run_id, null);

  const got = await api(server, `/api/items/${item.id}`, { cookie });
  assert.equal(got.status, 200);
  assert.equal(got.body.seller_notes, "bought 2022");
  assert.deepEqual(got.body.runs, []);
  assert.deepEqual(got.body.inquiries, []);

  const upd = await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { price: 30, keywords: ["a", "b"], title: "Lamp" } });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.price, 30);
  assert.equal(upd.body.title, "Lamp");
  assert.deepEqual(upd.body.keywords, ["a", "b"]);

  const cleared = await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { price: "" } });
  assert.equal(cleared.body.price, null);

  const list = await api(server, "/api/items?q=bought", { cookie });
  assert.ok(list.body.some((i) => i.id === item.id), "search matches seller notes");
  const drafts = await api(server, "/api/items?status=draft", { cookie });
  assert.ok(drafts.body.every((i) => i.status === "draft"));

  const del = await api(server, `/api/items/${item.id}`, { method: "DELETE", cookie });
  assert.equal(del.status, 200);
  assert.equal((await api(server, `/api/items/${item.id}`, { cookie })).status, 404);
});

test("validation errors return 400", async () => {
  const item = await createItem(server, cookie, { title: "Chair" });
  for (const body of [{ status: "gone" }, { condition: "broken" }, { price: "abc" }, { sold_price: "x" }]) {
    const r = await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.body.error);
  }
  const fd = new FormData();
  fd.append("status", "nope");
  const bad = await api(server, "/api/items", { method: "POST", cookie, body: fd });
  assert.equal(bad.status, 400, "invalid status on create is a client error");
  assert.match(bad.body.error, /status must be one of/);

  assert.equal((await api(server, "/api/items/99999", { method: "PATCH", cookie, body: { title: "x" } })).status, 404);
  assert.equal((await api(server, "/api/items/99999", { cookie })).status, 404);
});

test("photo upload resizes to max 1600px JPEG and serves it", async () => {
  const big = await makeImage({ width: 3200, height: 1200, format: "png" });
  const item = await createItem(server, cookie, { title: "Bike" }, { photos: [big] });
  assert.equal(item.photos.length, 1);
  const p = item.photos[0];
  assert.match(p.filename, new RegExp(`^${item.id}-.*\\.jpg$`));
  const meta = await sharp(uploadPath(p.filename)).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 1600);
  assert.equal(meta.height, 600);

  const r = await fetch(server.url + p.url);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/jpeg");

  // Small images are not enlarged; more photos are appended after existing ones.
  const fd = new FormData();
  fd.append("photos", new Blob([await makeImage({ width: 200, height: 100 })], { type: "image/jpeg" }), "s.jpg");
  fd.append("photos", new Blob([Buffer.from("not an image")], { type: "text/plain" }), "x.txt");
  const added = await api(server, `/api/items/${item.id}/photos`, { method: "POST", cookie, body: fd });
  assert.equal(added.status, 200);
  assert.equal(added.body.photos.length, 2, "non-image files are ignored");
  const small = added.body.photos[1];
  assert.equal(small.position, 1);
  assert.equal((await sharp(uploadPath(small.filename)).metadata()).width, 200);
});

test("cover photo moves to position 0", async () => {
  const item = await createItem(server, cookie, { title: "Camera" }, { photos: 3 });
  const third = item.photos[2];
  const r = await api(server, `/api/photos/${third.id}/cover`, { method: "POST", cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.photos[0].id, third.id);
  assert.deepEqual(r.body.photos.map((p) => p.position), [0, 1, 2]);
  assert.equal((await api(server, "/api/photos/99999/cover", { method: "POST", cookie })).status, 404);
});

test("deleting a photo or an item removes the files", async () => {
  const item = await createItem(server, cookie, { title: "Guitar" }, { photos: 2 });
  const files = item.photos.map((p) => uploadPath(p.filename));
  files.forEach((f) => assert.ok(fs.existsSync(f)));

  const del = await api(server, `/api/photos/${item.photos[0].id}`, { method: "DELETE", cookie });
  assert.equal(del.status, 200);
  assert.ok(!fs.existsSync(files[0]));
  assert.ok(fs.existsSync(files[1]));

  await api(server, `/api/items/${item.id}`, { method: "DELETE", cookie });
  assert.ok(!fs.existsSync(files[1]));
});

test("status sold sets sold_at; explicit sold_at is kept", async () => {
  const item = await createItem(server, cookie, { title: "Sofa", price: 100 });
  assert.equal(item.sold_at, null);
  const r = await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { status: "sold", sold_price: 90 } });
  assert.equal(r.body.status, "sold");
  assert.equal(r.body.sold_price, 90);
  assert.ok(Math.abs(Date.parse(r.body.sold_at) - Date.now()) < 60_000);

  const r2 = await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { status: "sold", sold_at: "2026-01-02T00:00:00.000Z" } });
  assert.equal(r2.body.sold_at, "2026-01-02T00:00:00.000Z");
});

test("public API shows only listed/reserved items and no private fields", async () => {
  const priv = { seller_notes: "SECRET-NOTE", price_low: 11, price_high: 99, keywords: "secretkw" };
  const ids = {};
  for (const status of ["draft", "listed", "reserved", "sold", "archived"]) {
    ids[status] = (await createItem(server, cookie, { title: `Public ${status}`, price: 50, status, ...priv }, { photos: 1 })).id;
  }
  const r = await api(server, "/api/public/items");
  assert.equal(r.status, 200);
  const mine = r.body.filter((i) => Object.values(ids).includes(i.id));
  assert.deepEqual(mine.map((i) => i.status).sort(), ["listed", "reserved"]);
  const raw = JSON.stringify(r.body);
  for (const leak of ["SECRET-NOTE", "secretkw", "seller_notes", "price_low", "price_high", "keywords", "sold_price"]) {
    assert.ok(!raw.includes(leak), `public list leaks ${leak}`);
  }
  assert.equal(mine[0].photos.length, 1);

  // Single item: sold items stay viewable (shared links), drafts/archived are hidden.
  for (const [status, code] of [["listed", 200], ["reserved", 200], ["sold", 200], ["draft", 404], ["archived", 404]]) {
    const one = await api(server, `/api/public/items/${ids[status]}`);
    assert.equal(one.status, code, status);
    if (code === 200) {
      const s = JSON.stringify(one.body);
      for (const leak of ["SECRET-NOTE", "secretkw", "price_low", "price_high", "keywords"]) assert.ok(!s.includes(leak));
    }
  }
});

test("stats summarize items and unread inquiries", async () => {
  const s = await startServer();
  try {
    const c = await login(s);
    await createItem(s, c, { title: "A", price: 10, status: "listed" });
    await createItem(s, c, { title: "B", price: 20, status: "reserved" });
    await createItem(s, c, { title: "C", price: 30, status: "draft" });
    const sold = await createItem(s, c, { title: "D", price: 40, status: "listed" });
    await api(s, `/api/items/${sold.id}`, { method: "PATCH", cookie: c, body: { status: "sold", sold_price: 35 } });
    await createItem(s, c, { title: "E", price: 15, status: "sold" }); // no sold_price -> uses price
    const listed = (await api(s, "/api/public/items")).body[0];
    await api(s, `/api/public/items/${listed.id}/inquiries`, { method: "POST", body: { name: "N", contact: "c", message: "m" } });

    const r = await api(s, "/api/stats", { cookie: c });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      byStatus: { listed: 1, reserved: 1, draft: 1, sold: 2 },
      listedValue: 30, soldTotal: 50, unread: 1, currency: "USD",
    });
  } finally { await s.stop(); }
});
