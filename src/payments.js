// Online payments with Mercado Pago (Checkout Pro). A buyer either pays the listed price
// straight away, or pays the price the seller accepted in the chat. Every attempt is a row in
// `payments`, so the seller can follow it: created -> pending -> approved (or rejected...).
//
// API used (api.mercadopago.com, Authorization: Bearer <access token>):
//   POST /checkout/preferences     create the checkout; the buyer is sent to its init_point
//   GET  /v1/payments/:id          the payment itself: the only source of truth for its status
//   GET  /v1/payments/search       find payments by our external_reference
// Mercado Pago tells us about changes with a webhook (POST, ?data.id=<payment id>&type=payment)
// and by sending the buyer back to our return page. Both are only hints: the status is always
// read back from the API with our own token, so a forged call cannot mark anything as paid.
import crypto from "node:crypto";
import { db } from "./db.js";
import { tr } from "./i18n.js";
import {
  HttpError, getConv, getConvByToken, setStatus, startChatFromInquiry, publicPostLimit,
} from "./chat.js";

db.exec(`CREATE TABLE IF NOT EXISTS payments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id         INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL,              -- full (listed price) | offer (agreed price)
  amount          REAL NOT NULL,
  currency        TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'created', -- created, then Mercado Pago's own status
  status_detail   TEXT NOT NULL DEFAULT '',
  preference_id   TEXT,
  mp_payment_id   TEXT,
  paid_amount     REAL,
  net_amount      REAL,                       -- what the seller receives after fees
  method          TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at         TEXT
)`);
db.exec("CREATE INDEX IF NOT EXISTS idx_payments_conv ON payments(conversation_id, id)");

const TOKEN = () => process.env.MP_ACCESS_TOKEN || process.env.mercadopago || "";
const API = () => (process.env.MP_API_BASE || "https://api.mercadopago.com").replace(/\/$/, "");
export const paymentsEnabled = () => !!TOKEN();

const ref = (id) => `sellapp-${id}`;
const idFromRef = (r) => Number(/^sellapp-(\d+)$/.exec(String(r ?? ""))?.[1]) || null;

function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `${req.protocol}://${req.get("host")}`;
}

async function mp(path, { method = "GET", body, idempotencyKey } = {}) {
  const res = await fetch(API() + path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN()}`,
      ...(body && { "Content-Type": "application/json" }),
      ...(idempotencyKey && { "X-Idempotency-Key": idempotencyKey }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`[mercadopago] ${method} ${path.split("?")[0]} -> ${res.status} ${data.message || ""}`);
    throw new HttpError(502, res.status === 401 || res.status === 403
      ? "Mercado Pago rejected the access token. Check MP_ACCESS_TOKEN."
      : "Mercado Pago is not answering right now. Try again in a moment.");
  }
  return data;
}

const getPayment = (id) => db.prepare("SELECT * FROM payments WHERE id=?").get(id);
export const paymentsFor = (convId) => db.prepare("SELECT * FROM payments WHERE conversation_id=? ORDER BY id DESC").all(convId);
const isPaid = (convId) => !!db.prepare("SELECT 1 FROM payments WHERE conversation_id=? AND status='approved'").get(convId);

// What the buyer may see about their own payments.
export const publicPayment = (p) => ({ id: p.id, amount: p.amount, currency: p.currency, status: p.status, created_at: p.created_at, paid_at: p.paid_at });

// ---- start a checkout
async function startCheckout(req, { item, conv, kind, amount }) {
  if (!paymentsEnabled()) throw new HttpError(503, "Online payment is not set up");
  if (!(amount > 0)) throw new HttpError(400, "There is no price to pay yet");
  if (isPaid(conv.id)) throw new HttpError(409, "This item is already paid");
  const { lastInsertRowid: id } = db.prepare(
    "INSERT INTO payments (item_id, conversation_id, kind, amount, currency) VALUES (?, ?, ?, ?, ?)"
  ).run(item.id, conv.id, kind, amount, item.currency);
  const base = baseUrl(req);
  const back = `${base}/pago?ref=${ref(id)}`;
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(conv.buyer_contact) ? conv.buyer_contact : undefined;
  let pref;
  try {
    pref = await mp("/checkout/preferences", {
      method: "POST",
      idempotencyKey: `${ref(id)}-${crypto.randomBytes(6).toString("hex")}`,
      body: {
        items: [{ id: String(item.id), title: String(item.title || `Item ${item.id}`).slice(0, 250), quantity: 1, unit_price: amount, currency_id: item.currency }],
        external_reference: ref(id),
        payer: { name: conv.buyer_name, ...(email && { email }) },
        back_urls: { success: back, pending: back, failure: back },
        ...(base.startsWith("https://") && { auto_return: "approved", notification_url: `${base}/api/mp/webhook` }),
        metadata: { sellapp_payment: id },
      },
    });
  } catch (e) {
    db.prepare("UPDATE payments SET status='failed', updated_at=datetime('now') WHERE id=?").run(id);
    throw e;
  }
  const url = (process.env.MP_SANDBOX === "true" && pref.sandbox_init_point) || pref.init_point;
  if (!url) throw new HttpError(502, "Mercado Pago is not answering right now. Try again in a moment.");
  db.prepare("UPDATE payments SET preference_id=?, updated_at=datetime('now') WHERE id=?").run(String(pref.id ?? ""), id);
  return { payment_id: id, checkout_url: url };
}

// ---- read the real status back from Mercado Pago and apply it
function applyStatus(row, pay, ctx) {
  const amountOk = Number(pay.transaction_amount) >= row.amount - 0.005 && String(pay.currency_id || row.currency) === row.currency;
  // "approved" for less money than asked (or another currency) is not a payment of this item.
  const status = pay.status === "approved" && !amountOk ? "amount_mismatch" : String(pay.status || "pending");
  // Never go back from approved to an earlier state because of an older, late notification.
  const final = ["approved", "refunded", "charged_back"];
  if (row.status === "approved" && !final.includes(status)) return row;
  db.prepare(`UPDATE payments SET status=?, status_detail=?, mp_payment_id=?, paid_amount=?, net_amount=?, method=?,
      paid_at=COALESCE(paid_at, ?), updated_at=datetime('now') WHERE id=?`).run(
    status, String(pay.status_detail || ""), String(pay.id), pay.transaction_amount ?? null,
    pay.transaction_details?.net_received_amount ?? null, String(pay.payment_method_id || pay.payment_type_id || ""),
    status === "approved" ? (pay.date_approved || new Date().toISOString()) : null, row.id);
  if (status === "approved" && row.status !== "approved") {
    // Paid: the deal is closed at that price and the item is held for this buyer.
    const conv = row.conversation_id && getConv(row.conversation_id);
    if (conv && conv.status !== "agreed") setStatus(conv, "agreed", row.amount);
    const item = ctx.getItem(row.item_id);
    if (item && ["listed", "draft"].includes(item.status)) ctx.updateItem(item.id, { status: "reserved" });
  }
  return getPayment(row.id);
}

async function syncByMpId(mpId, ctx) {
  if (!/^\d{1,30}$/.test(String(mpId ?? ""))) return null;
  const pay = await mp(`/v1/payments/${mpId}`);
  const row = getPayment(idFromRef(pay.external_reference));
  return row ? applyStatus(row, pay, ctx) : null;
}

// Ask Mercado Pago for the payments made for one of our rows (used by "refresh").
async function syncRow(row, ctx) {
  const found = await mp(`/v1/payments/search?external_reference=${encodeURIComponent(ref(row.id))}&sort=date_created&criteria=desc&limit=10`);
  const results = Array.isArray(found.results) ? found.results : [];
  const best = results.find((p) => p.status === "approved") || results[0];
  return best ? applyStatus(row, best, ctx) : row;
}

// x-signature: "ts=<ts>,v1=<hex>"; v1 = HMAC-SHA256(secret, "id:<data.id>;request-id:<x-request-id>;ts:<ts>;")
export function validSignature(header, requestId, dataId, secret) {
  const parts = Object.fromEntries(String(header || "").split(",").map((p) => p.trim().split("=", 2)));
  if (!parts.ts || !parts.v1) return false;
  const manifest = `${dataId ? `id:${dataId};` : ""}${requestId ? `request-id:${requestId};` : ""}ts:${parts.ts};`;
  const mine = crypto.createHmac("sha256", secret).update(manifest).digest("hex");
  return mine.length === parts.v1.length && crypto.timingSafeEqual(Buffer.from(mine), Buffer.from(parts.v1));
}

export function register(app, { requireAdmin, wrap, getItem, updateItem }) {
  const ctx = { getItem, updateItem };
  const send = (res, e) => {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    throw e;
  };

  // Buyer pays the listed price now: name + contact open a chat (so both sides can talk), then checkout.
  app.post("/api/public/items/:id/pay", publicPostLimit, wrap(async (req, res) => {
    const item = getItem(req.params.id);
    if (!item || item.status !== "listed") return res.status(404).json({ error: "Item not available" });
    try {
      if (!paymentsEnabled()) throw new HttpError(503, "Online payment is not set up");
      if (!(item.price > 0)) throw new HttpError(400, "There is no price to pay yet");
      const { chat_url } = startChatFromInquiry(item.id, {
        name: req.body?.name, contact: req.body?.contact, offer: item.price,
        message: tr("I want to buy it at the listed price and pay online."),
      });
      const conv = getConvByToken(chat_url.split("/").pop());
      res.status(201).json({ ...(await startCheckout(req, { item, conv, kind: "full", amount: item.price })), chat_url });
    } catch (e) { send(res, e); }
  }));

  // Buyer pays the price the seller accepted in their chat.
  app.post("/api/public/chats/:token/pay", publicPostLimit, wrap(async (req, res) => {
    const conv = getConvByToken(req.params.token);
    if (!conv) return res.status(404).json({ error: "Chat not found" });
    try {
      if (conv.status !== "agreed" || conv.agreed_price == null) throw new HttpError(409, "The seller has not accepted a price yet");
      const item = getItem(conv.item_id);
      if (!item || ["sold", "archived"].includes(item.status)) throw new HttpError(404, "Item not available");
      res.status(201).json(await startCheckout(req, { item, conv, kind: "offer", amount: conv.agreed_price }));
    } catch (e) { send(res, e); }
  }));

  // Mercado Pago sends the buyer back here. The status in the URL is not trusted: it is read from the API.
  app.get("/pago", wrap(async (req, res) => {
    const row = getPayment(idFromRef(req.query.ref ?? req.query.external_reference));
    if (!row) return res.redirect("/");
    try {
      if (paymentsEnabled()) await (req.query.payment_id ? syncByMpId(req.query.payment_id, ctx) : syncRow(row, ctx));
    } catch (e) { console.warn(`[mercadopago] return sync failed: ${e.message}`); }
    const conv = row.conversation_id && getConv(row.conversation_id);
    res.redirect(conv ? `/chat/${conv.token}` : "/");
  }));

  // Webhook: a hint that a payment changed. Answer fast (Mercado Pago waits 22 s and retries).
  app.post("/api/mp/webhook", wrap(async (req, res) => {
    const dataId = req.query["data.id"] ?? req.body?.data?.id ?? (req.query.topic === "payment" ? req.query.id : undefined);
    const type = req.query.type ?? req.body?.type ?? req.query.topic;
    const secret = process.env.MP_WEBHOOK_SECRET;
    if (secret && req.get("x-signature") && !validSignature(req.get("x-signature"), req.get("x-request-id"), req.query["data.id"], secret)) {
      return res.status(401).json({ error: "Invalid signature" });
    }
    if (type === "payment" && dataId && paymentsEnabled()) {
      try { await syncByMpId(dataId, ctx); }
      catch (e) { console.warn(`[mercadopago] webhook sync failed: ${e.message}`); return res.status(500).json({ error: "retry" }); }
    }
    res.status(200).json({ ok: true });
  }));

  // ---- seller
  app.get("/api/payments", requireAdmin, (req, res) => {
    res.json({
      enabled: paymentsEnabled(),
      payments: db.prepare(`SELECT p.*, i.title AS item_title, c.buyer_name, c.buyer_contact
        FROM payments p JOIN items i ON i.id=p.item_id LEFT JOIN conversations c ON c.id=p.conversation_id
        ORDER BY p.id DESC LIMIT 100`).all(),
    });
  });

  // Ask Mercado Pago again about the payments that are not finished (or one of them).
  app.post("/api/payments/refresh", requireAdmin, wrap(async (req, res) => {
    if (!paymentsEnabled()) return res.status(503).json({ error: "Online payment is not set up" });
    const rows = req.body?.id ? [getPayment(req.body.id)].filter(Boolean)
      : db.prepare("SELECT * FROM payments WHERE status NOT IN ('approved','refunded','failed') AND created_at > datetime('now','-30 days') ORDER BY id DESC LIMIT 25").all();
    try { for (const r of rows) await syncRow(r, ctx); }
    catch (e) { return send(res, e); }
    res.json({ ok: true, checked: rows.length });
  }));
}
