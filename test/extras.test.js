// Payment settings (private bank details), the white-background photo, and the Spanish interface.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { startServer, api, login } from "./helpers.js";

let server, cookie;
before(async () => { server = await startServer(); cookie = await login(server); });
after(async () => { await server?.stop(); });

async function listedItem() {
  const item = (await api(server, "/api/items", { method: "POST", cookie, body: { title: "Lamp", price: 500 } })).body;
  await api(server, `/api/items/${item.id}/publish`, { method: "POST", cookie });
  return item;
}

test("bank details are private until a price is agreed", async () => {
  assert.equal((await api(server, "/api/settings")).status, 401);
  const bad = await api(server, "/api/settings", { method: "PUT", cookie, body: { bank_clabe: "abc" } });
  assert.equal(bad.status, 400);
  const saved = await api(server, "/api/settings", { method: "PUT", cookie, body: { bank_name: "BBVA", bank_holder: "Ana P", bank_clabe: "0121 8000 1234 5678 90", cash_ok: false } });
  assert.equal(saved.body.bank_clabe, "012180001234567890");

  const item = await listedItem();
  const pub = (await api(server, `/api/public/items/${item.id}`)).body;
  assert.deepEqual(pub.payment, { transfer: true, link: false, cash: false, online: false, whatsapp: "", msi: true, pay_url: "", bundle_pct: 0 });
  assert.ok(!JSON.stringify(pub).includes("012180001234567890"), "the store page never shows the account");

  const inq = await api(server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name: "Luis", contact: "luis@example.com", message: "Hola", offer: 450 } });
  const token = inq.body.chat_url.split("/").pop();
  assert.equal((await api(server, `/api/public/chats/${token}`)).body.payment, null);

  const conv = (await api(server, "/api/chats", { cookie })).body.find((c) => c.item_id === item.id);
  const agreed = await api(server, `/api/chats/${conv.id}/accept`, { method: "POST", cookie, body: { price: 450 } });
  assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
  const chat = (await api(server, `/api/public/chats/${token}`)).body;
  assert.equal(chat.payment.bank_clabe, "012180001234567890");
  assert.equal(chat.conversation.agreed_price, 450);
});

test("white background: adds a clean square copy as the cover and keeps the original", async () => {
  // A dark object on a light textured background.
  const object = await sharp({ create: { width: 300, height: 380, channels: 3, background: "#1c2a44" } }).png().toBuffer();
  const photo = await sharp({ create: { width: 800, height: 800, channels: 3, background: "#d9c9a3" } })
    .composite([{ input: object, gravity: "centre" }]).jpeg().toBuffer();
  const fd = new FormData();
  fd.append("photos", new Blob([photo], { type: "image/jpeg" }), "p.jpg");
  const item = (await api(server, "/api/items", { method: "POST", cookie, body: fd })).body;
  const r = await api(server, `/api/photos/${item.photos[0].id}/pretty`, { method: "POST", cookie });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.photos.length, 2);
  assert.equal(r.body.photos[1].id, item.photos[0].id, "the original is kept, after the new cover");
  const img = Buffer.from(await (await fetch(server.url + r.body.photos[0].url)).arrayBuffer());
  const { data, info } = await sharp(img).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, info.height);
  assert.ok(data[0] > 240 && data[1] > 240 && data[2] > 240, "the corner is white");
  const mid = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 3;
  assert.ok(data[mid] < 90, "the object is still in the middle");
  assert.equal((await api(server, "/api/photos/1/pretty", { method: "POST" })).status, 401);
});

test("the interface follows the listing language", async () => {
  const en = await (await fetch(server.url + "/i18n.js")).text();
  assert.match(en, /"lang":"en"/);
  const es = await startServer({ env: { LISTING_LANGUAGE: "Spanish" } });
  try {
    const js = await (await fetch(es.url + "/i18n.js")).text();
    assert.match(js, /"lang":"es"/);
    assert.match(js, /"Take a photo":"Tomar foto"/);
  } finally { await es.stop(); }
});

test("WhatsApp number: saved with country code and handed to the store and the buyer's page", async () => {
  assert.equal((await api(server, "/api/settings", { method: "PUT", cookie, body: { whatsapp: "12345" } })).status, 400);
  const saved = await api(server, "/api/settings", { method: "PUT", cookie, body: { whatsapp: "+52 55 1234 5678" } });
  assert.equal(saved.body.whatsapp, "525512345678");
  assert.equal((await api(server, "/api/settings", { method: "PUT", cookie, body: { whatsapp: "55 1234 5678" } })).body.whatsapp, "525512345678");
  const item = await listedItem();
  assert.equal((await api(server, `/api/public/items/${item.id}`)).body.payment.whatsapp, "525512345678");
  const inq = await api(server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name: "Luis", contact: "5598765432", message: "Hola", offer: 400 } });
  assert.equal((await api(server, `/api/public/chats/${inq.body.chat_url.split("/").pop()}`)).body.whatsapp, "525512345678");
  const tok = inq.body.chat_url.split("/").pop();
  assert.equal((await api(server, `/api/public/chats/${tok}/messages`, { method: "POST", body: { body: "hola" } })).status, 403, "the website chat is off");
  await api(server, "/api/settings", { method: "PUT", cookie, body: { whatsapp: "" } });
  assert.equal((await api(server, `/api/public/chats/${tok}/messages`, { method: "POST", body: { body: "hola" } })).status, 201, "and back on without a number");
});

test("interest is counted once per visitor: views and WhatsApp taps show on the seller's list only", async () => {
  const item = await listedItem();
  for (let n = 0; n < 3; n++) assert.equal((await api(server, `/api/public/items/${item.id}/interest?kind=view`, { method: "POST" })).status, 204);
  await api(server, `/api/public/items/${item.id}/interest`, { method: "POST", body: { kind: "whatsapp" } });
  assert.equal((await api(server, `/api/public/items/${item.id}/interest?kind=nope`, { method: "POST" })).status, 400);
  const mine = (await api(server, "/api/items", { cookie })).body.find((i) => i.id === item.id);
  assert.deepEqual([mine.views, mine.wa_clicks], [1, 1]);
  assert.equal((await api(server, `/api/public/items/${item.id}`)).body.views, undefined);
});

test("the item page shows the latest offers: amount and date, never the buyer", async () => {
  const item = await listedItem();
  for (const [name, offer] of [["Zoe Secret", 300], ["Max Hidden", 420]]) {
    await api(server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name, contact: `${offer}@example.com`, message: "Hola", offer } });
  }
  await api(server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name: "No Offer", contact: "n@example.com", message: "Hola" } });
  const pub = (await api(server, `/api/public/items/${item.id}`)).body;
  assert.deepEqual(pub.offers.map((o) => o.amount), [420, 300]);
  assert.deepEqual(Object.keys(pub.offers[0]).sort(), ["amount", "created_at"]);
  assert.ok(!/Secret|Hidden|example\.com/.test(JSON.stringify(pub)));
  await api(server, `/api/public/items/${item.id}/interest?kind=buy`, { method: "POST" });
  assert.equal((await api(server, "/api/items", { cookie })).body.find((i) => i.id === item.id).buy_clicks, 1);
  await api(server, "/api/settings", { method: "PUT", cookie, body: { show_offers: false } });
  assert.deepEqual((await api(server, `/api/public/items/${item.id}`)).body.offers, []);
  await api(server, "/api/settings", { method: "PUT", cookie, body: { show_offers: true } });
});

test("the pay link is public on the item page, the bank account is not", async () => {
  await api(server, "/api/settings", { method: "PUT", cookie, body: { payment_link: "https://link.mercadopago.com.mx/example", bank_clabe: "012180001234567890" } });
  const item = await listedItem();
  const pub = (await api(server, `/api/public/items/${item.id}`)).body;
  assert.equal(pub.payment.pay_url, "https://link.mercadopago.com.mx/example");
  assert.ok(!JSON.stringify(pub).includes("012180001234567890"));
  await api(server, "/api/settings", { method: "PUT", cookie, body: { payment_link: "" } });
});

test("an item link carries a preview (title, price, photo) and escapes the title", async () => {
  const item = await listedItem();
  await api(server, `/api/items/${item.id}`, { method: "PATCH", cookie, body: { title: 'Mesa "roble" <b>' } });
  const html = (await api(server, `/?item=${item.id}`)).body;
  assert.match(html, /og:title" content="Mesa &#34;roble&#34; &#60;b&#62;/);
  assert.match((await api(server, "/")).body, /og:site_name/);
  assert.match((await api(server, "/?item=999999")).body, /og:title/);
});
