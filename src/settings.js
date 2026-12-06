// Seller settings kept in the database (edited from the dashboard): how buyers can pay.
// Bank details are private: they are only shown to a buyer inside their own chat once a
// price has been agreed. The store page only says which payment methods exist.
import { db } from "./db.js";

db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");

const FIELDS = {
  bank_name: 80,      // e.g. BBVA
  bank_holder: 120,   // account holder name
  bank_clabe: 40,     // CLABE (18 digits) or account/card number
  payment_notes: 500, // e.g. "Send the receipt in this chat"
  payment_link: 300,  // optional payment link (e.g. a Mercado Pago link)
  cash_ok: 5,         // "1" = cash on pickup accepted
  msi: 5,             // "1" = tell buyers they can pay with Mercado Pago in months without interest
  show_offers: 5,     // "1" = show the latest offers (amount and date) on the item page
  auto_drop: 5,       // "1" = lower the price by itself when nobody makes an offer
  drop_days: 3,       // days without an offer before a drop
  drop_pct: 3,        // percent per drop (never below the item's private minimum)
  bundle_pct: 3,      // percent off for buying two or more items ("" or 0 = no bundle offer)
  pickup_slots: 600,  // pickup times the buyer can choose from, one per line
  whatsapp: 20,       // seller's WhatsApp number with country code, digits only (e.g. 5215512345678)
};

const BOOLS = ["cash_ok", "msi", "show_offers", "auto_drop"];
const DEFAULTS = { cash_ok: "1", msi: "1", show_offers: "1", auto_drop: "0", drop_days: "7", drop_pct: "10" };

export function getSettings() {
  const rows = Object.fromEntries(db.prepare("SELECT key, value FROM settings").all().map((r) => [r.key, r.value]));
  return Object.fromEntries(Object.keys(FIELDS).map((k) => [k, rows[k] ?? DEFAULTS[k] ?? ""]));
}

export function saveSettings(body) {
  const put = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  const clean = {};
  for (const [k, max] of Object.entries(FIELDS)) {
    if (body?.[k] === undefined) continue;
    let v = String(body[k] ?? "").trim().slice(0, max);
    if (k === "pickup_slots") v = String(body[k] ?? "").split(/\r?\n/).map((l) => l.trim().slice(0, 60)).filter(Boolean).slice(0, 20).join("\n");
    if (["drop_days", "drop_pct", "bundle_pct"].includes(k)) {
      const n = Math.round(Number(v || 0));
      const [lo, hi] = k === "drop_days" ? [1, 90] : k === "drop_pct" ? [1, 50] : [0, 50];
      if (!(n >= lo && n <= hi)) throw bad(k === "drop_days" ? "Days must be between 1 and 90" : "The percentage must be between 1 and 50");
      v = String(n);
    }
    if (BOOLS.includes(k)) v = body[k] === true || body[k] === "1" || body[k] === "true" || body[k] === "on" ? "1" : "0";
    if (k === "bank_clabe") {
      v = v.replace(/[\s-]/g, "");
      if (v && !/^\d{10,18}$/.test(v)) throw bad("The CLABE or account number must be 10 to 18 digits");
    }
    if (k === "whatsapp") {
      v = v.replace(/\D/g, "");
      // A 10-digit number is taken as a Mexican one (country code 52).
      if (v.length === 10 && /^(MX|)$/i.test(process.env.LOCATION_COUNTRY || "")) v = `52${v}`;
      if (v && !/^\d{11,15}$/.test(v)) throw bad("Write the WhatsApp number with its country code, digits only");
    }
    if (k === "payment_link" && v && !/^https:\/\/[^\s"'<>]+$/i.test(v)) throw bad("The payment link must start with https://");
    clean[k] = v;
  }
  db.transaction(() => { for (const [k, v] of Object.entries(clean)) put.run(k, v); })();
  return getSettings();
}

// What the store page may show: which methods exist, never the account details.
export function publicPaymentMethods() {
  const s = getSettings();
  return { transfer: !!s.bank_clabe, link: !!s.payment_link, cash: s.cash_ok === "1", whatsapp: s.whatsapp, msi: s.msi === "1",
    pay_url: s.payment_link || "", bundle_pct: Number(s.bundle_pct) || 0 }; // the seller's public pay link; bank details stay private
}

// Shown to one buyer, in their chat, after a price is agreed.
export function paymentInstructions() {
  const s = getSettings();
  return {
    bank_name: s.bank_name, bank_holder: s.bank_holder, bank_clabe: s.bank_clabe,
    payment_notes: s.payment_notes, payment_link: s.payment_link, cash: s.cash_ok === "1",
  };
}

export function register(app, { requireAdmin }) {
  app.get("/api/settings", requireAdmin, (req, res) => res.json(getSettings()));
  app.put("/api/settings", requireAdmin, (req, res) => {
    try { res.json(saveSettings(req.body)); }
    catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });
}
