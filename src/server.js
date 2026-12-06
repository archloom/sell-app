import express from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import sharp from "sharp";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  db, UPLOAD_DIR, ITEM_FIELDS, STATUSES, CONDITIONS,
  hydrateItem, hydrateRun, photosFor,
} from "./db.js";
import { startAgentRun, listingToItemFields, agentConfig } from "./agents.js";
import { register as registerMarketplaces } from "./routes/marketplaces.js";
import { publicPostLimit, startChatFromInquiry } from "./chat.js";
import { register as registerChat } from "./routes/chat.js";
import { trackItemUpdate } from "./pricing.js";
import { register as registerPricing } from "./routes/pricing.js";
import { applySecurity } from "./security.js";

const PORT = Number(process.env.PORT || 3000);
const app = express();
applySecurity(app);
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
app.get("/api/health", (req, res) => {
  try { db.prepare("SELECT 1").get(); res.json({ ok: true }); }
  catch (e) { res.status(503).json({ ok: false, error: e.message }); }
});
// Exit promptly on stop signals (node as PID 1 in a container ignores them by default).
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));

// ------------------------------------------------------------------ auth
// Single-owner admin login. Set ADMIN_PASSWORD in .env; otherwise a random one is printed at startup.
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString("hex");
  console.warn(`\n  ADMIN_PASSWORD not set - using temporary password: ${ADMIN_PASSWORD}\n`);
}
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const sessionToken = () => crypto.createHmac("sha256", SECRET).update(`admin:${ADMIN_PASSWORD}`).digest("hex");
const isAdmin = (req) => {
  const t = req.cookies?.session;
  const expected = sessionToken();
  return typeof t === "string" && t.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(t), Buffer.from(expected));
};
const requireAdmin = (req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ error: "Login required" }));

app.post("/api/login", (req, res) => {
  const given = Buffer.from(String(req.body?.password ?? ""));
  const real = Buffer.from(ADMIN_PASSWORD);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    return res.status(401).json({ error: "Wrong password" });
  }
  res.cookie("session", sessionToken(), {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production",
    maxAge: 30 * 24 * 3600 * 1000,
  });
  res.json({ ok: true });
});
app.post("/api/logout", (req, res) => { res.clearCookie("session"); res.json({ ok: true }); });
app.get("/api/me", (req, res) => res.json({ admin: isAdmin(req), config: isAdmin(req) ? agentConfig : undefined }));

// ------------------------------------------------------------------ uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 12 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

// Resize to max 1600px and store as JPEG: small files, fast pages, and within API image limits.
async function savePhotos(itemId, files) {
  const start = db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM photos WHERE item_id=?").get(itemId).n;
  const insert = db.prepare("INSERT INTO photos (item_id, filename, position) VALUES (?, ?, ?)");
  let i = 0;
  for (const f of files) {
    const filename = `${itemId}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.jpg`;
    await sharp(f.buffer).rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 }).toFile(path.join(UPLOAD_DIR, filename));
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
      if (v != null && !Number.isFinite(v)) throw new Error(`${k} must be a number`);
      if (v != null && v < 0) throw new Error(`${k} cannot be negative`);
      if (k === "min_price" && v === 0) v = null; // 0 means "no minimum"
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
  db.prepare(`UPDATE items SET ${keys.map((k) => `${k}=@${k}`).join(", ")}, updated_at=datetime('now') WHERE id=@id`)
    .run({ ...fields, id });
}

const getItem = (id) => hydrateItem(db.prepare("SELECT * FROM items WHERE id=?").get(id));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ------------------------------------------------------------------ public storefront API
const PUBLIC_COLS = "id, title, description, category, brand, model, condition, price, currency, status, created_at";

app.get("/api/public/items", (req, res) => {
  const rows = db.prepare(`SELECT ${PUBLIC_COLS} FROM items WHERE status IN ('listed','reserved') ORDER BY updated_at DESC`).all();
  res.json(rows.map((r) => ({ ...r, photos: photosFor(r.id) })));
});

app.get("/api/public/items/:id", (req, res) => {
  const row = db.prepare(`SELECT ${PUBLIC_COLS} FROM items WHERE id=? AND status IN ('listed','reserved','sold')`).get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json({ ...row, photos: photosFor(row.id) });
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
  const keys = Object.keys(fields);
  const { lastInsertRowid } = keys.length
    ? db.prepare(`INSERT INTO items (${keys.join(",")}) VALUES (${keys.map((k) => "@" + k).join(",")})`).run(fields)
    : db.prepare("INSERT INTO items DEFAULT VALUES").run();
  const id = Number(lastInsertRowid);
  await savePhotos(id, req.files ?? []);
  let runId = null;
  if (req.body.run_ai === "true" || req.body.run_ai === true) runId = startAgentRun(id);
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
  db.prepare("DELETE FROM items WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

app.post("/api/items/:id/photos", requireAdmin, upload.array("photos", 12), wrap(async (req, res) => {
  if (!getItem(req.params.id)) return res.status(404).json({ error: "Not found" });
  await savePhotos(Number(req.params.id), req.files ?? []);
  res.json(getItem(req.params.id));
}));

app.delete("/api/photos/:id", requireAdmin, (req, res) => {
  const p = db.prepare("SELECT * FROM photos WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Not found" });
  fs.rmSync(path.join(UPLOAD_DIR, p.filename), { force: true });
  db.prepare("DELETE FROM photos WHERE id=?").run(p.id);
  res.json({ ok: true });
});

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
app.post("/api/items/:id/ai", requireAdmin, (req, res) => {
  const item = getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Not found" });
  if (!item.photos.length && !item.seller_notes && !item.title) {
    return res.status(400).json({ error: "Add at least one photo or some notes first" });
  }
  const runId = startAgentRun(item.id, String(req.body?.extra_notes ?? "").slice(0, 2000));
  res.status(202).json(hydrateRun(db.prepare("SELECT * FROM agent_runs WHERE id=?").get(runId)));
});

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
registerPricing(app, { requireAdmin, wrap, getItem, updateItem });

// ------------------------------------------------------------------ static
app.use("/uploads", express.static(UPLOAD_DIR, { maxAge: "7d" }));
app.use(express.static(path.resolve("public")));
app.get("/admin", (req, res) => res.sendFile(path.resolve("public/admin.html")));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || "Server error" });
});

app.listen(PORT, () => {
  console.log(`Storefront: http://localhost:${PORT}`);
  console.log(`Admin:      http://localhost:${PORT}/admin`);
  console.log(`AI model:   ${agentConfig.model} (prices in ${agentConfig.currency}, listings in ${agentConfig.language})`);
});
