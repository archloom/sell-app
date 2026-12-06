import express from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import sharp from "sharp";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  db, UPLOAD_DIR, ITEM_FIELDS, STATUSES, CONDITIONS,
  hydrateItem, hydrateRun, photosFor, addColumn,
} from "./db.js";
import { startAgentRun, listingToItemFields, agentConfig, MAX_PRICE, runHooks } from "./agents.js";
import { startMarketplaceRun, MARKETPLACES, latestMpRun } from "./marketplaces.js";
import { assertBudget, spendSummary } from "./spend.js";
import { register as registerI18n, STORE_NAME, tr } from "./i18n.js";
import { register as registerSettings, publicPaymentMethods, getSettings } from "./settings.js";
import { makePretty, cutoutAvailable } from "./cutout.js";
import { register as registerPayments, paymentsEnabled } from "./payments.js";
import { register as registerMarketplaces } from "./routes/marketplaces.js";
import { publicPostLimit, startChatFromInquiry } from "./chat.js";
import { register as registerChat } from "./routes/chat.js";
import { trackItemUpdate } from "./pricing.js";
import { register as registerPricing } from "./routes/pricing.js";
import { applySecurity, checkDeployConfig } from "./security.js";
import { register as registerExtras, publicExtras, noteItemChange, cleanChecklist } from "./extras.js";

const PORT = Number(process.env.PORT || 3000);
const app = express();
applySecurity(app);
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
app.get("/api/health", (req, res) => {
  try { db.prepare("SELECT 1").get(); res.json({ ok: true }); }
  catch { res.status(503).json({ ok: false, error: "Database unavailable" }); }
});
// Exit promptly on stop signals (node as PID 1 in a container ignores them by default).
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));

// ------------------------------------------------------------------ auth
// Single-owner admin login. Set ADMIN_PASSWORD in .env; otherwise a random one is printed at startup.
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD && process.env.NODE_ENV === "production") {
  // A temporary password would change at every redeploy and lock the owner out.
  console.error("Refusing to start: set ADMIN_PASSWORD (a long random password) for production.");
  process.exit(1);
}
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString("hex");
  console.warn(`\n  ADMIN_PASSWORD not set - using temporary password: ${ADMIN_PASSWORD}\n`);
}
checkDeployConfig(process.env, ADMIN_PASSWORD); // refuses known-default passwords in production, warns on weak setups
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");

// Session cookie = "<issued-at seconds>.<HMAC(secret, issued-at + password)>". Stateless, but:
// it expires after SESSION_MAX_AGE (even if the browser keeps the cookie), and changing
// ADMIN_PASSWORD or SESSION_SECRET invalidates every session.
const SESSION_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const sign = (issued) => crypto.createHmac("sha256", SECRET).update(`admin:${issued}:${ADMIN_PASSWORD}`).digest("hex");
const newSessionToken = () => { const issued = Math.floor(Date.now() / 1000); return `${issued}.${sign(issued)}`; };
const isAdmin = (req) => {
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(String(req.cookies?.session ?? ""));
  if (!m) return false;
  const ageMs = Date.now() - Number(m[1]) * 1000;
  if (ageMs > SESSION_MAX_AGE_MS || ageMs < -60_000) return false;
  return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(m[1])));
};
// Compare fixed-length digests so neither the content nor the length of the password leaks via timing.
const digest = (s) => crypto.createHash("sha256").update(String(s)).digest();
const requireAdmin = (req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ error: "Login required" }));

app.post("/api/login", (req, res) => {
  const given = req.body?.password;
  if (typeof given !== "string" || !crypto.timingSafeEqual(digest(given), digest(ADMIN_PASSWORD))) {
    return res.status(401).json({ error: "Wrong password" });
  }
  res.cookie("session", newSessionToken(), {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production",
    maxAge: SESSION_MAX_AGE_MS,
  });
  res.json({ ok: true });
});
app.post("/api/logout", (req, res) => { res.clearCookie("session"); res.json({ ok: true }); });
app.get("/api/me", (req, res) => res.json({ admin: isAdmin(req), config: isAdmin(req) ? { ...agentConfig, spend: spendSummary(), cutout: cutoutAvailable(), whatsapp: getSettings().whatsapp } : undefined }));

// ------------------------------------------------------------------ uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 12 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

// Decode-time limits against decompression bombs / huge-dimension images (sharp's default is
// ~268 megapixels). 100 MP covers every phone camera's default output.
const MAX_INPUT_PIXELS = 100_000_000;
const IMAGE_FORMATS = new Set(["jpeg", "png", "webp", "gif", "avif", "heif", "tiff"]); // no SVG/PDF/raw
const badImage = () => Object.assign(new Error("One of the files is not a supported image (JPEG, PNG, WebP, GIF, AVIF, HEIF, TIFF)"), { status: 400 });

// Resize to max 1600px and re-encode as JPEG: small files, fast pages, within API image limits,
// and nothing but pixels survives (no metadata, no polyglot payloads). Throws a 400 for bad files.
async function processPhotos(files) {
  const out = [];
  for (const f of files) {
    try {
      const img = sharp(f.buffer, { limitInputPixels: MAX_INPUT_PIXELS });
      const meta = await img.metadata();
      if (!IMAGE_FORMATS.has(meta.format)) throw badImage();
      out.push(await img.rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 82 }).toBuffer());
    } catch (e) {
      if (/pixel limit/i.test(e.message)) throw Object.assign(new Error("Image is too large (max 100 megapixels)"), { status: 400 });
      throw e.status ? e : badImage();
    }
  }
  return out;
}

function savePhotos(itemId, jpegs) {
  const start = db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM photos WHERE item_id=?").get(itemId).n;
  const insert = db.prepare("INSERT INTO photos (item_id, filename, position) VALUES (?, ?, ?)");
  let i = 0;
  for (const buf of jpegs) {
    const filename = `${itemId}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}.jpg`;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
    insert.run(itemId, filename, start + i++);
  }
}

// ------------------------------------------------------------------ helpers
function cleanItemInput(body, current = null) {
  const out = {};
  for (const k of ITEM_FIELDS) {
    if (!(k in body)) continue;
    let v = body[k];
    if (["price", "price_low", "price_high", "sold_price", "min_price"].includes(k)) {
      v = v === "" || v == null ? null : Number(v);
      if (v != null && !(Number.isFinite(v) && v >= 0 && v <= MAX_PRICE)) throw new Error(`${k} must be a number between 0 and ${MAX_PRICE}`);
      if (k === "min_price" && v === 0) v = null; // 0 means "no minimum"
    } else if (k === "currency") {
      v = String(v ?? "").trim().toUpperCase() || agentConfig.currency;
      if (!/^[A-Z]{3}$/.test(v)) throw new Error("currency must be a 3-letter code like USD");
    } else if (k === "checklist") {
      v = cleanChecklist(v);
    } else if (k === "keywords") {
      v = JSON.stringify(Array.isArray(v) ? v : String(v || "").split(",").map((s) => s.trim()).filter(Boolean));
    } else if (k === "status" && !STATUSES.includes(v)) {
      throw new Error(`status must be one of ${STATUSES.join(", ")}`);
    } else if (k === "condition" && !CONDITIONS.includes(v)) {
      throw new Error(`condition must be one of ${CONDITIONS.join(", ")}`);
    } else if (v != null) {
      v = String(v);
    }
    out[k] = v;
  }
  // Stamp the sale date only when an item becomes sold, not on every later edit of a sold item.
  if (out.status === "sold" && !("sold_at" in out) && current?.status !== "sold") out.sold_at = new Date().toISOString();
  return out;
}

function updateItem(id, fields, source = "manual") {
  trackItemUpdate(id, fields, source); // price history + listed_at (src/pricing.js)
  const keys = Object.keys(fields);
  if (!keys.length) return;
  noteItemChange(db.prepare("SELECT id, price, status FROM items WHERE id=?").get(id), fields); // people waiting for a lower price
  db.prepare(`UPDATE items SET ${keys.map((k) => `${k}=@${k}`).join(", ")}, updated_at=datetime('now') WHERE id=@id`)
    .run({ ...fields, id });
}

const getItem = (id) => hydrateItem(db.prepare("SELECT * FROM items WHERE id=?").get(id));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ------------------------------------------------------------------ public storefront API
const PUBLIC_COLS = "id, title, description, category, brand, model, condition, price, currency, status, created_at";

app.get("/api/public/items", (req, res) => {
  const rows = db.prepare(`SELECT ${PUBLIC_COLS} FROM items WHERE status IN ('listed','reserved') ORDER BY updated_at DESC`).all();
  res.json(rows.map((r) => ({ ...r, photos: photosFor(r.id), old_price: publicExtras(r.id).old_price })));
});

app.get("/api/public/items/:id", (req, res) => {
  const row = db.prepare(`SELECT ${PUBLIC_COLS} FROM items WHERE id=? AND status IN ('listed','reserved','sold')`).get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  // Latest offers from buyers: only the amount and when, never who.
  const offers = getSettings().show_offers === "1" ? db.prepare(`SELECT m.offer AS amount, m.created_at FROM messages m
    JOIN conversations c ON c.id=m.conversation_id WHERE c.item_id=? AND m.sender='buyer' AND m.offer IS NOT NULL
    ORDER BY m.id DESC LIMIT 5`).all(row.id) : [];
  res.json({ ...row, photos: photosFor(row.id), ...publicExtras(row.id), offers, payment: { ...publicPaymentMethods(), online: paymentsEnabled() && row.status === "listed" && row.price > 0 } });
});

// Interest tracking without asking the buyer for anything: how many people opened the item
// and how many tapped the WhatsApp button. One count per visitor and item every 30 minutes.
addColumn("items", "views", "INTEGER NOT NULL DEFAULT 0");
addColumn("items", "wa_clicks", "INTEGER NOT NULL DEFAULT 0");
addColumn("items", "buy_clicks", "INTEGER NOT NULL DEFAULT 0");
const seenInterest = new Map();
app.post("/api/public/items/:id/interest", (req, res) => {
  const col = { view: "views", whatsapp: "wa_clicks", buy: "buy_clicks" }[req.body?.kind ?? req.query.kind];
  const id = Number(req.params.id);
  if (!col || !Number.isInteger(id)) return res.status(400).json({ error: "Not found" });
  const key = `${req.ip}|${id}|${col}`, now = Date.now();
  if (seenInterest.size > 20000) seenInterest.clear();
  if (!(now - (seenInterest.get(key) ?? 0) < 30 * 60 * 1000)) {
    seenInterest.set(key, now);
    db.prepare(`UPDATE items SET ${col}=${col}+1 WHERE id=? AND status IN ('listed','reserved')`).run(id);
  }
  res.status(204).end();
});

app.post("/api/public/items/:id/inquiries", publicPostLimit, (req, res) => {
  const item = db.prepare("SELECT id FROM items WHERE id=? AND status IN ('listed','reserved')").get(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not available" });
  // Saves the inquiry and opens a buyer chat; returns { chat_url } (see src/chat.js).
  try { res.json({ ok: true, ...startChatFromInquiry(item.id, req.body ?? {}) }); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// ------------------------------------------------------------------ admin API
app.get("/api/stats", requireAdmin, (req, res) => {
  const byStatus = Object.fromEntries(
    db.prepare("SELECT status, COUNT(*) n FROM items GROUP BY status").all().map((r) => [r.status, r.n])
  );
  const listedValue = db.prepare("SELECT COALESCE(SUM(price),0) v FROM items WHERE status IN ('listed','reserved')").get().v;
  const soldTotal = db.prepare("SELECT COALESCE(SUM(COALESCE(sold_price, price)),0) v FROM items WHERE status='sold'").get().v;
  const unread = db.prepare("SELECT COUNT(*) n FROM inquiries WHERE is_read=0").get().n;
  res.json({ byStatus, listedValue, soldTotal, unread, currency: agentConfig.currency });
});

app.get("/api/items", requireAdmin, (req, res) => {
  const { status, q } = req.query;
  let sql = `SELECT i.*,
      (SELECT status FROM agent_runs r WHERE r.item_id=i.id ORDER BY id DESC LIMIT 1) AS ai_status,
      (SELECT COUNT(*) FROM inquiries q WHERE q.item_id=i.id AND q.is_read=0) AS unread
    FROM items i WHERE 1=1`;
  const params = {};
  if (status && status !== "all") { sql += " AND i.status=@status"; params.status = status; }
  if (q) { sql += " AND (i.title LIKE @q OR i.description LIKE @q OR i.seller_notes LIKE @q OR i.brand LIKE @q)"; params.q = `%${q}%`; }
  sql += " ORDER BY i.updated_at DESC";
  res.json(db.prepare(sql).all(params).map(hydrateItem));
});

app.post("/api/items", requireAdmin, upload.array("photos", 12), wrap(async (req, res) => {
  let fields;
  try { fields = cleanItemInput({ currency: agentConfig.currency, ...req.body }); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  const jpegs = await processPhotos(req.files ?? []); // validate images before creating the item
  const keys = Object.keys(fields);
  const { lastInsertRowid } = keys.length
    ? db.prepare(`INSERT INTO items (${keys.join(",")}) VALUES (${keys.map((k) => "@" + k).join(",")})`).run(fields)
    : db.prepare("INSERT INTO items DEFAULT VALUES").run();
  const id = Number(lastInsertRowid);
  savePhotos(id, jpegs);
  let runId = null;
  // run_ai starts the autopilot: research, write, fill in the item, write marketplace versions.
  if (req.body.run_ai === "true" || req.body.run_ai === true) {
    try { assertBudget(); runId = startAgentRun(id, "", { auto: true }); }
    catch (err) { return res.status(201).json({ ...getItem(id), run_id: null, ai_error: err.message }); }
  }
  res.status(201).json({ ...getItem(id), run_id: runId });
}));

app.get("/api/items/:id", requireAdmin, (req, res) => {
  const item = getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Not found" });
  const runs = db.prepare("SELECT * FROM agent_runs WHERE item_id=? ORDER BY id DESC LIMIT 10").all(item.id).map(hydrateRun);
  const inquiries = db.prepare("SELECT * FROM inquiries WHERE item_id=? ORDER BY id DESC").all(item.id);
  res.json({ ...item, runs, inquiries });
});

app.patch("/api/items/:id", requireAdmin, (req, res) => {
  const current = getItem(req.params.id);
  if (!current) return res.status(404).json({ error: "Not found" });
  try { updateItem(req.params.id, cleanItemInput(req.body ?? {}, current)); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  res.json(getItem(req.params.id));
});

app.delete("/api/items/:id", requireAdmin, (req, res) => {
  for (const p of photosFor(req.params.id)) fs.rmSync(path.join(UPLOAD_DIR, p.filename), { force: true });
  const video = db.prepare("SELECT video FROM items WHERE id=?").get(req.params.id)?.video;
  if (video) fs.rmSync(path.join(UPLOAD_DIR, path.basename(video)), { force: true });
  db.prepare("DELETE FROM items WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

app.post("/api/items/:id/photos", requireAdmin, upload.array("photos", 12), wrap(async (req, res) => {
  if (!getItem(req.params.id)) return res.status(404).json({ error: "Not found" });
  savePhotos(Number(req.params.id), await processPhotos(req.files ?? []));
  res.json(getItem(req.params.id));
}));

app.delete("/api/photos/:id", requireAdmin, (req, res) => {
  const p = db.prepare("SELECT * FROM photos WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Not found" });
  fs.rmSync(path.join(UPLOAD_DIR, p.filename), { force: true });
  db.prepare("DELETE FROM photos WHERE id=?").run(p.id);
  res.json({ ok: true });
});

// "Make it pretty": a copy of the photo with the background removed, on white, becomes the
// cover. The original stays, so a bad cut-out can simply be deleted.
app.post("/api/photos/:id/pretty", requireAdmin, wrap(async (req, res) => {
  const p = db.prepare("SELECT * FROM photos WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Not found" });
  let jpeg;
  try { jpeg = await makePretty(fs.readFileSync(path.join(UPLOAD_DIR, p.filename))); }
  catch (e) { return res.status(e.status || 500).json({ error: e.status ? e.message : "The photo could not be improved" }); }
  const filename = `${p.item_id}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}.jpg`;
  fs.writeFileSync(path.join(UPLOAD_DIR, filename), jpeg);
  db.transaction(() => {
    db.prepare("UPDATE photos SET position=position+1 WHERE item_id=?").run(p.item_id);
    db.prepare("INSERT INTO photos (item_id, filename, position) VALUES (?, ?, 0)").run(p.item_id, filename);
  })();
  res.json(getItem(p.item_id));
}));

// Make a photo the cover image (position 0).
app.post("/api/photos/:id/cover", requireAdmin, (req, res) => {
  const p = db.prepare("SELECT * FROM photos WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Not found" });
  db.transaction(() => {
    db.prepare("UPDATE photos SET position=position+1 WHERE item_id=?").run(p.item_id);
    db.prepare("UPDATE photos SET position=0 WHERE id=?").run(p.id);
  })();
  res.json(getItem(p.item_id));
});

// ---- AI agents
// AI budget: refuse to start new AI work once AI_BUDGET_USD is spent (see src/spend.js).
const AI_ROUTES = [/^\/api\/items\/\d+\/(ai|marketplaces\/generate|price-check)$/, /^\/api\/items\/bulk$/, /^\/api\/chats\/\d+\/draft$/];
app.use((req, res, next) => {
  if (req.method !== "POST" || !AI_ROUTES.some((r) => r.test(req.path))) return next();
  try { assertBudget(); next(); } catch (err) { res.status(err.status || 402).json({ error: err.message }); }
});
app.get("/api/ai-spend", requireAdmin, (req, res) => res.json(spendSummary()));

app.post("/api/items/:id/ai", requireAdmin, (req, res) => {
  const item = getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Not found" });
  if (!item.photos.length && !item.seller_notes && !item.title) {
    return res.status(400).json({ error: "Add at least one photo or some notes first" });
  }
  // One run per item at a time: repeated clicks must not multiply API spend.
  const active = db.prepare("SELECT id FROM agent_runs WHERE item_id=? AND status IN ('queued','researching','writing') LIMIT 1").get(item.id);
  if (active) return res.status(409).json({ error: "The AI is already working on this item", run_id: active.id });
  const auto = req.body?.auto === "replace" ? "replace" : req.body?.auto === true || req.body?.auto === "true";
  // Answers to the AI's questions are kept in the private notes, so later runs and chat replies know them too.
  const answers = String(req.body?.answers ?? "").trim().slice(0, 2000);
  if (answers) updateItem(item.id, { seller_notes: [item.seller_notes, answers].filter(Boolean).join("\n").slice(0, 5000) });
  const runId = startAgentRun(item.id, String(req.body?.extra_notes ?? "").slice(0, 2000), { auto });
  res.status(202).json(hydrateRun(db.prepare("SELECT * FROM agent_runs WHERE id=?").get(runId)));
});

// Autopilot: when an auto run finishes, fill in the item and write the marketplace versions.
// Only empty fields are filled, so anything the seller typed meanwhile is kept.
const isEmpty = (v) => v == null || v === "" || v === "[]";
runHooks.done = (run, listing) => {
  if (!run.auto) return;
  const current = db.prepare("SELECT * FROM items WHERE id=?").get(run.item_id);
  if (!current) return;
  const suggested = listingToItemFields(listing);
  const replace = run.auto === 2;
  const fields = replace ? suggested : Object.fromEntries(Object.entries(suggested).filter(([k]) =>
    k === "condition" ? !current.title : k === "currency" ? isEmpty(current.price) : isEmpty(current[k])));
  // The quick-sale price becomes the private floor for chat negotiation, unless the seller set one.
  const price = fields.price ?? current.price;
  const quick = Number(listing.quick_sale_price);
  const floorStale = current.min_price != null && price != null && current.min_price > price;
  if ((isEmpty(current.min_price) || floorStale) && quick > 0 && price != null && quick <= price) fields.min_price = quick;
  // Condition checklist from the photos, unless the seller already filled it in.
  if (listing.checklist && (replace || current.checklist === "{}" || !current.checklist)) fields.checklist = cleanChecklist(listing.checklist);
  updateItem(run.item_id, fields, "ai");
  db.prepare("UPDATE agent_runs SET applied=1 WHERE id=?").run(run.id);
  const item = getItem(run.item_id);
  if (MARKETPLACES.length && latestMpRun(item.id)?.status !== "running") {
    try { assertBudget(); startMarketplaceRun(item, MARKETPLACES.map((m) => m.id)); }
    catch (err) { console.warn(`[autopilot] marketplace versions skipped: ${err.message}`); }
  }
};

app.get("/api/runs/:id", requireAdmin, (req, res) => {
  const run = hydrateRun(db.prepare("SELECT * FROM agent_runs WHERE id=?").get(req.params.id));
  if (!run) return res.status(404).json({ error: "Not found" });
  res.json(run);
});

// Copy an AI suggestion onto the item. Optional body.fields = ["title","price",...] to apply only some.
app.post("/api/runs/:id/apply", requireAdmin, (req, res) => {
  const run = hydrateRun(db.prepare("SELECT * FROM agent_runs WHERE id=?").get(req.params.id));
  if (!run?.result) return res.status(400).json({ error: "This run has no result to apply" });
  let fields = listingToItemFields(run.result);
  if (Array.isArray(req.body?.fields) && req.body.fields.length) {
    fields = Object.fromEntries(Object.entries(fields).filter(([k]) => req.body.fields.includes(k)));
  }
  updateItem(run.item_id, fields, "ai");
  db.prepare("UPDATE agent_runs SET applied=1 WHERE id=?").run(run.id);
  res.json(getItem(run.item_id));
});

app.post("/api/items/:id/publish", requireAdmin, (req, res) => {
  const item = getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Not found" });
  if (!item.title || item.price == null) return res.status(400).json({ error: "The item needs a title and a price before it can be published" });
  updateItem(item.id, { status: "listed" });
  res.json(getItem(item.id));
});

// ---- inquiries
app.get("/api/inquiries", requireAdmin, (req, res) => {
  res.json(db.prepare(`SELECT q.*, i.title AS item_title, i.price AS item_price, i.currency
    FROM inquiries q JOIN items i ON i.id=q.item_id ORDER BY q.is_read, q.id DESC`).all());
});
app.patch("/api/inquiries/:id", requireAdmin, (req, res) => {
  db.prepare("UPDATE inquiries SET is_read=? WHERE id=?").run(req.body?.is_read ? 1 : 0, req.params.id);
  res.json({ ok: true });
});
app.delete("/api/inquiries/:id", requireAdmin, (req, res) => {
  db.prepare("DELETE FROM inquiries WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

registerMarketplaces(app, { requireAdmin, wrap, getItem, updateItem });
registerChat(app, { requireAdmin, wrap, getItem, updateItem });
registerSettings(app, { requireAdmin });
registerPayments(app, { requireAdmin, wrap, getItem, updateItem });
registerPricing(app, { requireAdmin, wrap, getItem, updateItem });
registerExtras(app, { requireAdmin, wrap, getItem, updateItem, processPhotos, savePhotos, currency: agentConfig.currency });

// ------------------------------------------------------------------ static
registerI18n(app);
app.use("/uploads", express.static(UPLOAD_DIR, { maxAge: "7d" }));
// The store page with a link preview (title, price, photo) for chat apps such as WhatsApp.
const INDEX_HTML = fs.readFileSync(path.resolve("public/index.html"), "utf8");
const attr = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const storePage = (req, res) => {
  const base = process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/$/, "")
    : process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `${req.protocol}://${req.get("host")}`;
  const name = STORE_NAME || "For Sale";
  const id = /^\d+$/.test(String(req.query.item ?? "")) ? Number(req.query.item) : null;
  const item = id ? db.prepare(`SELECT ${PUBLIC_COLS} FROM items WHERE id=? AND status IN ('listed','reserved')`).get(id) : null;
  let title = name, desc = tr("Second-hand items for sale. Contact us on WhatsApp or pay online."), image = "", url = `${base}/`;
  if (item) {
    const price = item.price != null ? ` · $${Number(item.price).toLocaleString("en-US")} ${item.currency}` : "";
    title = `${item.title}${price}`;
    desc = String(item.description || "").replace(/\s+/g, " ").slice(0, 200) || name;
    const photo = photosFor(item.id)[0];
    if (photo) image = base + photo.url;
    url = `${base}/?item=${item.id}`;
  }
  const meta = [
    `<meta property="og:site_name" content="${attr(name)}" />`, `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${attr(title)}" />`, `<meta property="og:description" content="${attr(desc)}" />`,
    `<meta name="description" content="${attr(desc)}" />`, `<meta property="og:url" content="${attr(url)}" />`,
    image ? `<meta property="og:image" content="${attr(image)}" />` : "",
  ].filter(Boolean).join("\n  ");
  res.set("Cache-Control", "no-cache").type("html").send(INDEX_HTML.replace("</head>", `  ${meta}\n</head>`));
};
app.get("/", storePage);
app.get("/index.html", storePage);
app.use(express.static(path.resolve("public")));
app.get("/admin", (req, res) => res.sendFile(path.resolve("public/admin.html")));

app.use((err, req, res, next) => {
  let status = Number(err.status || err.statusCode) || 500;
  if (err instanceof multer.MulterError) status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
  if (status >= 500) console.error(err);
  // Never send internal error details (SQL, file paths, library messages) to clients in production.
  const hide = status >= 500 && process.env.NODE_ENV === "production";
  res.status(status).json({ error: hide ? "Server error" : err.message || "Server error" });
});

export { app }; // for the route-auth sweep in test/security.test.js

app.listen(PORT, () => {
  console.log(`Storefront: http://localhost:${PORT}`);
  console.log(`Admin:      http://localhost:${PORT}/admin`);
  console.log(`AI models:  ${agentConfig.model} (research, listings, price checks), ${agentConfig.light_model} (marketplace versions, chat drafts)`);
  console.log(`AI budget:  ${spendSummary().budget_usd ? "$" + spendSummary().spent_usd.toFixed(2) + " of $" + spendSummary().budget_usd + " used" : "no cap"} (AI_BUDGET_USD)`);
  console.log(`Listings:   (prices in ${agentConfig.currency}, listings in ${agentConfig.language})`);
});
