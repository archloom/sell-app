// Selling helpers added on top of the core app:
//   - automatic price drops (down to the item's private minimum)
//   - "tell me if the price drops" list per item (watchers)
//   - pickup time chosen by the buyer after a price is agreed
//   - "paid" mark and a simple receipt on the buyer's order page
//   - one short video per item
//   - a fixed condition checklist per item
//   - several items at once: the AI sorts a pile of photos into items
//   - a weekly summary for the seller
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import multer from "multer";
import sharp from "sharp";
import { db, addColumn, UPLOAD_DIR } from "./db.js";
import { getSettings } from "./settings.js";
import { tr } from "./i18n.js";
import { callClaude, LIGHT_MODEL, startAgentRun } from "./agents.js";
import { assertBudget } from "./spend.js";
import { publicPostLimit, getConvByToken } from "./chat.js";

addColumn("items", "video", "TEXT");
addColumn("items", "checklist", "TEXT NOT NULL DEFAULT '{}'");
addColumn("conversations", "pickup", "TEXT");
addColumn("conversations", "paid_at", "TEXT");
addColumn("conversations", "pickup_ok", "INTEGER NOT NULL DEFAULT 0"); // 1 = the seller confirmed the pickup time
db.exec(`CREATE TABLE IF NOT EXISTS watchers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  contact    TEXT NOT NULL,
  pending    TEXT NOT NULL DEFAULT '',  -- '' | price | available : something to tell this person
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (item_id, contact)
)`);

// ---------------------------------------------------------------- condition checklist
// Fixed lines, so every item answers the same questions. "" means not known (not shown).
export const CHECKLIST = {
  works: ["yes", "no"],
  original_box: ["yes", "no"],
  accessories: ["yes", "no"],
  cosmetic: ["none", "light", "visible"],
};
export function cleanChecklist(v) {
  let o = v;
  if (typeof v === "string") { try { o = JSON.parse(v); } catch { o = {}; } }
  const out = {};
  for (const [k, allowed] of Object.entries(CHECKLIST)) if (allowed.includes(o?.[k])) out[k] = o[k];
  return JSON.stringify(out);
}
const parseChecklist = (s) => JSON.parse(cleanChecklist(s));

// ---------------------------------------------------------------- what the store may show
// old_price: the price before the latest reduction (only for a few weeks, to mark it "reduced").
export function publicExtras(itemId) {
  const row = db.prepare("SELECT video, checklist, price FROM items WHERE id=?").get(itemId);
  if (!row) return {};
  const [last, prev] = db.prepare(
    "SELECT price, created_at, (created_at >= datetime('now','-21 days')) AS recent FROM price_history WHERE item_id=? ORDER BY id DESC LIMIT 2"
  ).all(itemId);
  const reduced = last && prev && last.recent && prev.price > last.price && last.price === row.price;
  return {
    old_price: reduced ? prev.price : null,
    video: row.video ? `/uploads/${row.video}` : null,
    checklist: parseChecklist(row.checklist),
  };
}

// ---------------------------------------------------------------- watchers
// Called by updateItem() with the row before the change: a lower price or an item that is
// available again leaves a note on each watcher, for the seller to tell them.
export function noteItemChange(before, fields) {
  if (!before) return;
  const flag = (reason) => db.prepare("UPDATE watchers SET pending=? WHERE item_id=?").run(reason, before.id);
  if (fields.price != null && before.price != null && Number(fields.price) < before.price) flag("price");
  else if (before.status === "reserved" && fields.status === "listed") flag("available");
}

// ---------------------------------------------------------------- automatic price drops
const niceRound = (v) => { const step = v >= 1000 ? 50 : v >= 200 ? 10 : 5; return Math.max(step, Math.round(v / step) * step); };

/** Lowers the price of items nobody made an offer on. Returns the items it changed. */
export function runPriceDrops(updateItem) {
  const s = getSettings();
  if (s.auto_drop !== "1") return [];
  const days = Math.min(90, Math.max(1, Number(s.drop_days) || 7));
  const pct = Math.min(50, Math.max(1, Number(s.drop_pct) || 10));
  const since = `-${days} days`;
  const rows = db.prepare(`
    SELECT i.id, i.title, i.price, i.min_price, i.currency FROM items i
    WHERE i.status='listed' AND i.price > 0 AND i.min_price IS NOT NULL AND i.price > i.min_price
      AND COALESCE(i.listed_at, i.created_at) <= datetime('now', @since)
      AND COALESCE((SELECT MAX(h.created_at) FROM price_history h WHERE h.item_id=i.id), i.created_at) <= datetime('now', @since)
      AND NOT EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id=m.conversation_id
        WHERE c.item_id=i.id AND m.sender='buyer' AND m.created_at > datetime('now', @since))
  `).all({ since });
  const dropped = [];
  for (const r of rows) {
    const next = Math.max(r.min_price, niceRound(r.price * (1 - pct / 100)));
    if (!(next < r.price)) continue;
    updateItem(r.id, { price: next }, "auto");
    dropped.push({ id: r.id, title: r.title, from: r.price, to: next, currency: r.currency });
  }
  return dropped;
}

// ---------------------------------------------------------------- several items from one pile of photos
const GROUP_SYSTEM = `You sort photos for a person selling used things. Each photo shows one item for sale; several photos can show the same item from different sides.
Group the photos so that each group is one item. When unsure whether two photos show the same item, keep them in separate groups.
Answer with JSON only, in this form: {"groups":[[1,2],[3]]} where the numbers are the photo numbers. Every photo number appears exactly once.`;

/** Returns groups of photo indexes (0-based). Falls back to one photo per item. */
export async function groupPhotos(jpegs) {
  const single = jpegs.map((_, i) => [i]);
  if (jpegs.length < 2) return single;
  const content = [];
  for (let i = 0; i < jpegs.length; i++) {
    const thumb = await sharp(jpegs[i]).resize({ width: 512, height: 512, fit: "inside" }).jpeg({ quality: 70 }).toBuffer();
    content.push({ type: "text", text: `Photo ${i + 1}:` },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: thumb.toString("base64") } });
  }
  content.push({ type: "text", text: `Group these ${jpegs.length} photos by item. JSON only.` });
  let text = "";
  try {
    const r = await callClaude("grouping", { model: LIGHT_MODEL, max_tokens: 2000, system: GROUP_SYSTEM, messages: [{ role: "user", content }] });
    text = (r.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  } catch (err) {
    if (err?.status === 402) throw err; // budget spent: say so instead of guessing
    console.warn(`[bulk] grouping failed, one item per photo: ${err?.message || err}`);
    return single;
  }
  // The answer is untrusted: accept it only when it is a clean partition of the photos.
  try {
    const groups = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)).groups;
    const seen = new Set();
    const out = [];
    for (const g of groups) {
      const idx = [...new Set(g.map((n) => Number(n) - 1))].filter((n) => Number.isInteger(n) && n >= 0 && n < jpegs.length && !seen.has(n));
      idx.forEach((n) => seen.add(n));
      if (idx.length) out.push(idx.slice(0, 12));
    }
    for (let i = 0; i < jpegs.length; i++) if (!seen.has(i)) out.push([i]);
    return out;
  } catch { return single; }
}

// ---------------------------------------------------------------- weekly summary
export function weeklySummary(currency) {
  const money = (v, c) => `$${Number(v).toLocaleString("en-US")}${c && c !== "MXN" ? ` ${c}` : ""}`;
  const sold = db.prepare(`SELECT id, title, COALESCE(sold_price, price) AS price, currency FROM items
    WHERE status='sold' AND sold_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days') ORDER BY sold_at DESC`).all();
  const offers = db.prepare(`SELECT COUNT(*) n FROM messages WHERE sender='buyer' AND offer IS NOT NULL AND created_at >= datetime('now','-7 days')`).get().n;
  const noOffers = db.prepare(`SELECT i.id, i.title, i.views, i.price, i.currency FROM items i
    WHERE i.status='listed' AND i.views > 0 AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.item_id=i.id)
    ORDER BY i.views DESC LIMIT 5`).all();
  const stale = db.prepare(`SELECT i.id, i.title, i.price, i.currency,
      CAST(julianday('now') - julianday(COALESCE(i.listed_at, i.created_at)) AS INTEGER) AS days FROM items i
    WHERE i.status='listed' AND COALESCE(i.listed_at, i.created_at) <= datetime('now','-14 days')
      AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.item_id=i.id)
    ORDER BY days DESC LIMIT 5`).all();
  const drops = db.prepare(`SELECT i.id, i.title, h.price, i.currency FROM price_history h JOIN items i ON i.id=h.item_id
    WHERE h.source='auto' AND h.created_at >= datetime('now','-7 days') ORDER BY h.id DESC LIMIT 10`).all();
  const watchers = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(pending <> ''),0) p FROM watchers").get();
  const soldTotal = sold.reduce((n, r) => n + (r.price || 0), 0);
  const lines = [
    `*${tr("Your week")}*`,
    sold.length ? tr("Sold: {n} ({total})", { n: sold.length, total: money(soldTotal, currency) }) : tr("Nothing sold this week."),
    ...sold.map((r) => `  • ${r.title} · ${money(r.price, r.currency)}`),
    tr("New offers: {n}", { n: offers }),
    watchers.n ? tr("People waiting for a price drop: {n} ({p} to tell)", { n: watchers.n, p: watchers.p }) : "",
    drops.length ? tr("Prices lowered automatically:") : "",
    ...drops.map((r) => `  • ${r.title} → ${money(r.price, r.currency)}`),
    noOffers.length ? tr("Seen but no offers yet:") : "",
    ...noOffers.map((r) => `  • ${r.title} · ${tr("{n} views", { n: r.views })}`),
    stale.length ? tr("Listed a long time, consider a lower price:") : "",
    ...stale.map((r) => `  • ${r.title} · ${tr("{n} days", { n: r.days })}`),
  ].filter(Boolean);
  return { sold, sold_total: soldTotal, offers, no_offers: noOffers, stale, drops, watchers: watchers.n, watchers_pending: watchers.p, text: lines.join("\n") };
}

// ---------------------------------------------------------------- routes
const VIDEO_TYPES = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };
const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 60 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, file.mimetype in VIDEO_TYPES),
});
// The first bytes must be a real MP4/MOV ("ftyp" box) or WebM (EBML) file, whatever the name says.
const looksLikeVideo = (buf) => buf.length > 12 && (buf.toString("latin1", 4, 8) === "ftyp" || buf.readUInt32BE(0) === 0x1a45dfa3);
const bulkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 30 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});
const validContact = (c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c) || /^\+?[\d\s()-]{10,20}$/.test(c);

export function register(app, { requireAdmin, wrap, getItem, updateItem, processPhotos, savePhotos, currency }) {
  // ---- what the store page needs before any item is opened
  app.get("/api/public/store", (req, res) => { const s = getSettings(); res.json({ wa: s.whatsapp, pct: Number(s.bundle_pct) || 0 }); });

  // ---- watchers
  app.post("/api/public/items/:id/watch", publicPostLimit, (req, res) => {
    const item = db.prepare("SELECT id FROM items WHERE id=? AND status IN ('listed','reserved')").get(req.params.id);
    if (!item) return res.status(404).json({ error: "Item not available" });
    const name = String(req.body?.name ?? "").trim().slice(0, 100);
    const contact = String(req.body?.contact ?? "").trim().slice(0, 200);
    if (!name || !validContact(contact)) return res.status(400).json({ error: "Write your name and a WhatsApp number or email" });
    if (db.prepare("SELECT COUNT(*) n FROM watchers WHERE item_id=?").get(item.id).n >= 300) return res.status(429).json({ error: "Too many requests, try again later" });
    db.prepare("INSERT INTO watchers (item_id, name, contact) VALUES (?, ?, ?) ON CONFLICT(item_id, contact) DO UPDATE SET name=excluded.name").run(item.id, name, contact);
    res.status(201).json({ ok: true });
  });
  app.get("/api/watchers", requireAdmin, (req, res) => {
    res.json(db.prepare(`SELECT w.*, i.title AS item_title, i.price AS item_price, i.currency, i.status AS item_status
      FROM watchers w JOIN items i ON i.id=w.item_id ORDER BY (w.pending <> '') DESC, w.id DESC`).all());
  });
  app.post("/api/watchers/:id/done", requireAdmin, (req, res) => {
    db.prepare("UPDATE watchers SET pending='' WHERE id=?").run(req.params.id);
    res.json({ ok: true });
  });
  app.delete("/api/watchers/:id", requireAdmin, (req, res) => {
    db.prepare("DELETE FROM watchers WHERE id=?").run(req.params.id);
    res.json({ ok: true });
  });

  // ---- automatic price drops
  app.post("/api/price-drops/run", requireAdmin, (req, res) => res.json({ dropped: runPriceDrops(updateItem) }));
  if (process.env.NODE_ENV !== "test") {
    const tick = () => { try { const d = runPriceDrops(updateItem); if (d.length) console.log(`[price drops] lowered ${d.length} item(s)`); } catch (e) { console.error("[price drops]", e.message); } };
    setTimeout(tick, 60_000).unref();
    setInterval(tick, 6 * 3600 * 1000).unref();
  }

  // ---- weekly summary
  app.get("/api/summary/weekly", requireAdmin, (req, res) => res.json(weeklySummary(currency)));

  // ---- pickup time (buyer, after a price is agreed)
  app.post("/api/public/chats/:token/pickup", publicPostLimit, (req, res) => {
    const conv = getConvByToken(req.params.token);
    if (!conv) return res.status(404).json({ error: "Chat not found" });
    if (conv.status !== "agreed") return res.status(400).json({ error: "You can choose a pickup time once the seller accepts" });
    const slot = String(req.body?.slot ?? "").trim();
    if (!pickupSlots().includes(slot)) return res.status(400).json({ error: "Choose one of the pickup times" });
    if (slot === conv.pickup) return res.json({ ok: true, pickup: slot, pickup_ok: !!conv.pickup_ok });
    // A new or changed time needs the seller's confirmation again.
    db.prepare("UPDATE conversations SET pickup=?, pickup_ok=0, seller_unread=seller_unread+1 WHERE id=?").run(slot, conv.id);
    res.json({ ok: true, pickup: slot, pickup_ok: false });
  });

  // ---- the seller confirms the pickup time, or turns it down so the buyer picks another
  app.post("/api/chats/:id/pickup", requireAdmin, (req, res) => {
    const conv = db.prepare("SELECT id, pickup FROM conversations WHERE id=?").get(req.params.id);
    if (!conv) return res.status(404).json({ error: "Conversation not found" });
    if (!conv.pickup) return res.status(400).json({ error: "The buyer has not chosen a pickup time yet" });
    if (req.body?.confirm === false) db.prepare("UPDATE conversations SET pickup=NULL, pickup_ok=0 WHERE id=?").run(conv.id);
    else db.prepare("UPDATE conversations SET pickup_ok=1 WHERE id=?").run(conv.id);
    res.json({ ok: true, confirmed: req.body?.confirm !== false });
  });

  // ---- paid mark (seller)
  app.post("/api/chats/:id/paid", requireAdmin, (req, res) => {
    const conv = db.prepare("SELECT id FROM conversations WHERE id=?").get(req.params.id);
    if (!conv) return res.status(404).json({ error: "Conversation not found" });
    const paid = req.body?.paid !== false;
    db.prepare("UPDATE conversations SET paid_at=? WHERE id=?").run(paid ? new Date().toISOString() : null, conv.id);
    res.json({ ok: true, paid });
  });

  // ---- video
  app.post("/api/items/:id/video", requireAdmin, videoUpload.single("video"), (req, res) => {
    const item = db.prepare("SELECT id, video FROM items WHERE id=?").get(req.params.id);
    if (!item) return res.status(404).json({ error: "Not found" });
    if (!req.file || !looksLikeVideo(req.file.buffer)) return res.status(400).json({ error: "Upload an MP4, MOV or WebM video (max 60 MB)" });
    const filename = `${item.id}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}.${VIDEO_TYPES[req.file.mimetype]}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), req.file.buffer);
    if (item.video) fs.rmSync(path.join(UPLOAD_DIR, path.basename(item.video)), { force: true });
    db.prepare("UPDATE items SET video=?, updated_at=datetime('now') WHERE id=?").run(filename, item.id);
    res.json(getItem(item.id));
  });
  app.delete("/api/items/:id/video", requireAdmin, (req, res) => {
    const item = db.prepare("SELECT id, video FROM items WHERE id=?").get(req.params.id);
    if (!item) return res.status(404).json({ error: "Not found" });
    if (item.video) fs.rmSync(path.join(UPLOAD_DIR, path.basename(item.video)), { force: true });
    db.prepare("UPDATE items SET video=NULL WHERE id=?").run(item.id);
    res.json(getItem(item.id));
  });

  // ---- several items at once
  app.post("/api/items/bulk", requireAdmin, bulkUpload.array("photos", 30), wrap(async (req, res) => {
    const jpegs = await processPhotos(req.files ?? []);
    if (!jpegs.length) return res.status(400).json({ error: "Add at least one photo" });
    try { assertBudget(); } catch (err) { return res.status(err.status || 402).json({ error: err.message }); }
    const groups = await groupPhotos(jpegs);
    const items = [];
    groups.forEach((g, n) => {
      const id = Number(db.prepare("INSERT INTO items (currency) VALUES (?)").run(currency).lastInsertRowid);
      savePhotos(id, g.map((i) => jpegs[i]));
      // Start the listing runs a few seconds apart, so a big pile does not hit the API at once.
      setTimeout(() => { try { assertBudget(); startAgentRun(id, "", { auto: true }); } catch (e) { console.warn(`[bulk] item ${id}: ${e.message}`); } }, n * 4000).unref?.();
      items.push(getItem(id));
    });
    res.status(201).json({ items });
  }));
}

export const pickupSlots = () => getSettings().pickup_slots.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 20);
