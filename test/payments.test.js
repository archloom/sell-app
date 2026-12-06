// Mercado Pago: pay the listed price, or pay an accepted offer; the status is always read back
// from Mercado Pago's API, so forged webhooks or return URLs cannot mark anything as paid.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { startServer, api, login, freePort } from "./helpers.js";

let mpSrv, mpPort, server, cookie;
const prefs = [];
const payments = new Map(); // id -> payment as Mercado Pago would return it
const authSeen = [];

before(async () => {
  mpPort = await freePort();
  mpSrv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      authSeen.push(req.headers.authorization);
      const url = new URL(req.url, "http://x");
      const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== "Bearer TEST-token") return json(401, { message: "invalid token" });
      if (req.method === "POST" && url.pathname.startsWith("/checkout/preferences")) {
        const body = JSON.parse(raw);
        prefs.push(body);
        return json(201, { id: `pref-${prefs.length}`, init_point: `https://mp.example/checkout/${prefs.length}`, sandbox_init_point: `https://sandbox.mp.example/${prefs.length}` });
      }
      if (url.pathname === "/v1/payments/search") {
        return json(200, { results: [...payments.values()].filter((p) => p.external_reference === url.searchParams.get("external_reference")) });
      }
      const m = /^\/v1\/payments\/(\d+)$/.exec(url.pathname);
      if (m) return payments.has(m[1]) ? json(200, payments.get(m[1])) : json(404, { message: "not found" });
      json(404, { message: "not found" });
    });
  });
  await new Promise((r) => mpSrv.listen(mpPort, "127.0.0.1", r));
  server = await startServer({ env: { MP_ACCESS_TOKEN: "TEST-token", MP_API_BASE: `http://127.0.0.1:${mpPort}`, MP_WEBHOOK_SECRET: "whsec", CURRENCY: "MXN" } });
  cookie = await login(server);
});
after(async () => { await server?.stop(); await new Promise((r) => mpSrv.close(r)); });

async function listed(price = 1000) {
  const item = (await api(server, "/api/items", { method: "POST", cookie, body: { title: "Bici", price, currency: "MXN" } })).body;
  await api(server, `/api/items/${item.id}/publish`, { method: "POST", cookie });
  return item;
}
const mpPayment = (id, ref, status, amount) => payments.set(String(id), {
  id, status, status_detail: status === "approved" ? "accredited" : "pending_waiting_payment", external_reference: ref,
  transaction_amount: amount, currency_id: "MXN", payment_method_id: "debvisa", date_approved: status === "approved" ? "2026-12-06T12:00:00Z" : null,
  transaction_details: { net_received_amount: amount * 0.96 },
});
const webhook = (id, headers = {}) => api(server, `/api/mp/webhook?data.id=${id}&type=payment`, { method: "POST", headers, body: { type: "payment", action: "payment.updated", data: { id: String(id) } } });

test("buy now: full price checkout, pending then approved by webhook, item reserved", async () => {
  const item = await listed(1000);
  assert.equal((await api(server, `/api/public/items/${item.id}`)).body.payment.online, true);
  const start = await api(server, `/api/public/items/${item.id}/pay`, { method: "POST", body: { name: "Luis", contact: "luis@example.com" } });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  assert.match(start.body.checkout_url, /^https:\/\/mp\.example\/checkout\//);
  const pref = prefs.at(-1);
  assert.deepEqual([pref.items[0].unit_price, pref.items[0].currency_id, pref.items[0].quantity, pref.payer.email], [1000, "MXN", 1, "luis@example.com"]);
  const ref = pref.external_reference;
  const token = start.body.chat_url.split("/").pop();

  mpPayment(9001, ref, "pending", 1000);
  assert.equal((await webhook(9001)).status, 200);
  let chat = (await api(server, `/api/public/chats/${token}`)).body;
  assert.equal(chat.payments[0].status, "pending");
  assert.equal((await api(server, `/api/items/${item.id}`, { cookie })).body.status, "listed");

  mpPayment(9001, ref, "approved", 1000);
  assert.equal((await webhook(9001)).status, 200);
  chat = (await api(server, `/api/public/chats/${token}`)).body;
  assert.equal(chat.payments[0].status, "approved");
  assert.deepEqual([chat.conversation.status, chat.conversation.agreed_price], ["agreed", 1000]);
  assert.equal((await api(server, `/api/items/${item.id}`, { cookie })).body.status, "reserved");

  const seller = (await api(server, "/api/payments", { cookie })).body;
  assert.equal(seller.enabled, true);
  assert.deepEqual([seller.payments[0].status, seller.payments[0].net_amount, seller.payments[0].kind, seller.payments[0].buyer_name], ["approved", 960, "full", "Luis"]);
  assert.equal((await api(server, "/api/chats", { cookie })).body.find((c) => c.item_id === item.id).payment_status, "approved");
  // A late "pending" notification must not undo the approval.
  mpPayment(9001, ref, "pending", 1000);
  await webhook(9001);
  assert.equal((await api(server, "/api/payments", { cookie })).body.payments[0].status, "approved");
  assert.equal((await api(server, `/api/public/items/${item.id}/pay`, { method: "POST", body: { name: "Ana", contact: "ana@example.com" } })).status, 404, "a reserved item cannot be bought again");
});

test("offer: the buyer can only pay after the seller accepts, and pays the agreed price", async () => {
  const item = await listed(2000);
  const inq = await api(server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name: "Eva", contact: "eva@example.com", message: "Hola", offer: 1500 } });
  const token = inq.body.chat_url.split("/").pop();
  assert.equal((await api(server, `/api/public/chats/${token}/pay`, { method: "POST" })).status, 409);
  assert.equal((await api(server, `/api/public/chats/${token}`)).body.can_pay_online, false);

  const conv = (await api(server, "/api/chats", { cookie })).body.find((c) => c.item_id === item.id);
  await api(server, `/api/chats/${conv.id}/accept`, { method: "POST", cookie, body: { price: 1500 } });
  assert.equal((await api(server, `/api/public/chats/${token}`)).body.can_pay_online, true);
  const start = await api(server, `/api/public/chats/${token}/pay`, { method: "POST" });
  assert.equal(start.status, 201);
  assert.equal(prefs.at(-1).items[0].unit_price, 1500);
  const ref = prefs.at(-1).external_reference;

  // Paying less than agreed is not accepted as payment.
  mpPayment(9101, ref, "approved", 100);
  await webhook(9101);
  assert.equal((await api(server, `/api/public/chats/${token}`)).body.payments[0].status, "amount_mismatch");
  assert.equal((await api(server, `/api/items/${item.id}`, { cookie })).body.status, "listed");

  // Return page: the status in the URL is ignored; the API says approved for the right amount.
  mpPayment(9102, ref, "approved", 1500);
  const back = await fetch(`${server.url}/pago?ref=${ref}&payment_id=9102&status=rejected`, { redirect: "manual" });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), `/chat/${token}`);
  const chat = (await api(server, `/api/public/chats/${token}`)).body;
  assert.deepEqual([chat.payments[0].status, chat.can_pay_online], ["approved", false]);
  assert.equal((await api(server, `/api/public/chats/${token}/pay`, { method: "POST" })).status, 409, "already paid");
});

test("forged notifications change nothing; signatures are checked; refresh asks Mercado Pago", async () => {
  const item = await listed(800);
  const start = await api(server, `/api/public/items/${item.id}/pay`, { method: "POST", body: { name: "Rex", contact: "rex@example.com" } });
  const ref = prefs.at(-1).external_reference;
  // Unknown payment id: Mercado Pago does not know it, so nothing is marked paid.
  assert.notEqual((await webhook(424242)).status, 200);
  assert.equal((await api(server, "/api/payments", { cookie })).body.payments[0].status, "created");
  // A wrong signature is refused; a right one is accepted.
  mpPayment(9201, ref, "approved", 800);
  assert.equal((await webhook(9201, { "x-signature": "ts=1,v1=bad", "x-request-id": "r1" })).status, 401);
  const v1 = crypto.createHmac("sha256", "whsec").update("id:9201;request-id:r1;ts:1700000000;").digest("hex");
  payments.delete("9201");
  mpPayment(9202, ref, "approved", 800);
  assert.equal((await api(server, "/api/payments", { cookie })).body.payments[0].status, "created");
  // Seller's "check now" finds it by reference even though no webhook arrived.
  assert.equal((await api(server, "/api/payments/refresh", { method: "POST" })).status, 401);
  const r = await api(server, "/api/payments/refresh", { method: "POST", cookie });
  assert.equal(r.status, 200);
  assert.equal((await api(server, "/api/payments", { cookie })).body.payments[0].status, "approved");
  assert.equal((await webhook(9202, { "x-signature": `ts=1700000000,v1=${crypto.createHmac("sha256", "whsec").update("id:9202;request-id:r1;ts:1700000000;").digest("hex")}`, "x-request-id": "r1" })).status, 200, "a correctly signed notification is accepted");
  assert.equal(v1.length, 64);
  assert.ok(authSeen.every((a) => a === "Bearer TEST-token"));
  assert.ok(start.body.payment_id);
});

test("without a token online payment is off", async () => {
  const off = await startServer();
  try {
    const c = await login(off);
    const item = (await api(off, "/api/items", { method: "POST", cookie: c, body: { title: "Lamp", price: 100 } })).body;
    await api(off, `/api/items/${item.id}/publish`, { method: "POST", cookie: c });
    assert.equal((await api(off, `/api/public/items/${item.id}`)).body.payment.online, false);
    assert.equal((await api(off, `/api/public/items/${item.id}/pay`, { method: "POST", body: { name: "A", contact: "a@b.co" } })).status, 503);
    assert.equal((await api(off, "/api/payments", { cookie: c })).body.enabled, false);
  } finally { await off.stop(); }
});
