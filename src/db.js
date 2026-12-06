import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export const DATA_DIR = process.env.DATA_DIR || path.resolve("data");
export const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, "app.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  title           TEXT NOT NULL DEFAULT '',
  description     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL DEFAULT '',
  brand           TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  condition       TEXT NOT NULL DEFAULT 'good',
  price           REAL,
  price_low       REAL,
  price_high      REAL,
  currency        TEXT NOT NULL DEFAULT 'USD',
  keywords        TEXT NOT NULL DEFAULT '[]',
  seller_notes    TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'draft',  -- draft | listed | reserved | sold | archived
  sold_price      REAL,
  sold_at         TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS photos (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'queued', -- queued | researching | writing | done | failed
  extra_notes TEXT NOT NULL DEFAULT '',
  research    TEXT,          -- research agent notes (markdown)
  sources     TEXT,          -- JSON [{title,url}]
  result      TEXT,          -- JSON listing suggestion
  error       TEXT,
  usage       TEXT,          -- JSON token usage
  applied     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS inquiries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  contact    TEXT NOT NULL,
  message    TEXT NOT NULL,
  offer      REAL,
  is_read    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_photos_item ON photos(item_id, position);
CREATE INDEX IF NOT EXISTS idx_runs_item ON agent_runs(item_id, id);
CREATE INDEX IF NOT EXISTS idx_inq_item ON inquiries(item_id);
`);

// Add a column to an existing table if it is missing (CREATE TABLE IF NOT EXISTS does not
// change tables that already exist). Features call this at import time.
export function addColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// Runs that were in progress when the server stopped can never finish.
db.prepare(
  `UPDATE agent_runs SET status='failed', error='Interrupted by server restart', finished_at=datetime('now')
   WHERE status IN ('queued','researching','writing')`
).run();

export const ITEM_FIELDS = [
  "title", "description", "category", "brand", "model", "condition",
  "price", "price_low", "price_high", "currency", "keywords", "seller_notes",
  "status", "sold_price", "sold_at",
  "min_price", "negotiation_notes", "checklist", // private negotiation settings (chat feature); never in public routes
];
export const STATUSES = ["draft", "listed", "reserved", "sold", "archived"];
export const CONDITIONS = ["new", "like_new", "good", "fair", "poor"];

export function photosFor(itemId) {
  return db
    .prepare("SELECT id, filename, position FROM photos WHERE item_id=? ORDER BY position, id")
    .all(itemId)
    .map((p) => ({ ...p, url: `/uploads/${p.filename}` }));
}

export function hydrateItem(row) {
  if (!row) return null;
  return { ...row, keywords: safeJson(row.keywords, []), checklist: safeJson(row.checklist, {}), photos: photosFor(row.id) };
}

export function hydrateRun(row) {
  if (!row) return null;
  return {
    ...row,
    sources: safeJson(row.sources, []),
    result: safeJson(row.result, null),
    usage: safeJson(row.usage, null),
    applied: !!row.applied,
  };
}

export function safeJson(s, fallback) {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}
