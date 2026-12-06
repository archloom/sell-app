// Back up the SQLite database and uploaded photos.
//
//   npm run backup
//
// Creates BACKUP_DIR/backup-<timestamp>/ containing app.db (an online, consistent copy made
// with SQLite's backup API, safe while the server is running) and uploads/.
// Keeps the newest BACKUP_KEEP backups (default 14) and deletes older ones.
//
// Env: DATA_DIR (default ./data), BACKUP_DIR (default ./backups), BACKUP_KEEP (default 14).

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.DATA_DIR || path.resolve("data");
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || "backups");
const KEEP = Math.max(1, Number.parseInt(process.env.BACKUP_KEEP || "14", 10) || 14);
const PREFIX = "backup-";

async function main() {
  const dbFile = path.join(DATA_DIR, "app.db");
  if (!fs.existsSync(dbFile)) throw new Error(`No database found at ${dbFile} (check DATA_DIR)`);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-"); // 2026-12-06T05-13-22-123Z
  const target = path.join(BACKUP_DIR, `${PREFIX}${stamp}`);
  const tmp = `${target}.partial`;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(tmp, { mode: 0o700 }); // backups contain buyer messages and notes

  try {
    const db = new Database(dbFile, { fileMustExist: true });
    try {
      await db.backup(path.join(tmp, "app.db"));
    } finally {
      db.close();
    }
    const uploads = path.join(DATA_DIR, "uploads");
    if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(tmp, "uploads"), { recursive: true });
    else fs.mkdirSync(path.join(tmp, "uploads"));
    fs.renameSync(tmp, target); // only complete backups get the final name
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }

  const all = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(PREFIX) && !d.name.endsWith(".partial"))
    .map((d) => d.name)
    .sort();
  const removed = all.slice(0, Math.max(0, all.length - KEEP));
  for (const name of removed) fs.rmSync(path.join(BACKUP_DIR, name), { recursive: true, force: true });

  const photos = fs.readdirSync(path.join(target, "uploads")).length;
  console.log(`Backup written to ${target} (${photos} photo file(s))`);
  if (removed.length) console.log(`Removed ${removed.length} old backup(s); keeping ${KEEP}.`);
}

main().catch((err) => {
  console.error(`Backup failed: ${err.message}`);
  process.exit(1);
});
