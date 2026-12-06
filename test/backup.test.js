import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { startServer, login, createItem, tempDir, sleep, ROOT } from "./helpers.js";

const run = promisify(execFile);
let server, backupDir;
before(async () => {
  server = await startServer();
  backupDir = tempDir("sell-app-backups-");
});
after(async () => {
  await server?.stop();
  fs.rmSync(backupDir, { recursive: true, force: true });
});

const backup = (env = {}) => run(process.execPath, ["scripts/backup.js"], {
  cwd: ROOT, env: { ...process.env, DATA_DIR: server.dataDir, BACKUP_DIR: backupDir, ...env },
});
const listBackups = () => fs.readdirSync(backupDir).filter((n) => n.startsWith("backup-")).sort();

test("backup copies the database (online) and uploads, and keeps the last N", async () => {
  const cookie = await login(server);
  const item = await createItem(server, cookie, { title: "Backed up lamp" }, { photos: 2 });

  // Server is still running: the online backup must still be consistent.
  const { stdout } = await backup({ BACKUP_KEEP: "2" });
  assert.match(stdout, /Backup written to/);
  let names = listBackups();
  assert.equal(names.length, 1);
  assert.match(names[0], /^backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);

  const dir = path.join(backupDir, names[0]);
  const db = new Database(path.join(dir, "app.db"), { readonly: true });
  try {
    const row = db.prepare("SELECT title FROM items WHERE id=?").get(item.id);
    assert.equal(row.title, "Backed up lamp");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM photos WHERE item_id=?").get(item.id).n, 2);
  } finally { db.close(); }
  for (const p of item.photos) {
    const copy = path.join(dir, "uploads", p.filename);
    assert.ok(fs.existsSync(copy), `${p.filename} copied`);
    assert.deepEqual(fs.readFileSync(copy), fs.readFileSync(path.join(server.dataDir, "uploads", p.filename)));
  }

  for (let i = 0; i < 3; i++) { await sleep(5); await backup({ BACKUP_KEEP: "2" }); }
  const after = listBackups();
  assert.equal(after.length, 2, "only the newest 2 are kept");
  assert.ok(!after.includes(names[0]), "oldest was removed");
  assert.ok(!fs.readdirSync(backupDir).some((n) => n.endsWith(".partial")));
});

test("backup fails clearly when there is no database", async () => {
  const empty = tempDir();
  try {
    await assert.rejects(backup({ DATA_DIR: empty }), (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /No database found/);
      return true;
    });
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});
