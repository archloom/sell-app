// Shared test helpers. Every test file starts its own real server (child process) on a
// random free port with a fresh temporary DATA_DIR, then talks to it over HTTP.
//
//   const server = await startServer();            // { url, dataDir, password, stop, ... }
//   const cookie = await login(server);
//   const item = await createItem(server, cookie, { title: "Lamp", status: "listed" }, { photos: 1 });
//   const res = await api(server, "/api/items", { cookie });   // -> { status, headers, body }
//   await server.stop();
//
// AI tests: const claude = await startFakeClaude(handler) and pass claude.env to startServer.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 10000, interval = 50, message = "condition" } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${message} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

export function tempDir(prefix = "sell-app-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Start the app as a child process. Options:
 *   env:      extra environment variables (override defaults)
 *   password: ADMIN_PASSWORD (default "test-password")
 *   dataDir:  reuse a directory instead of a fresh temp one
 */
export async function startServer({ env = {}, password = "test-password", dataDir } = {}) {
  const port = await freePort();
  const dir = dataDir ?? tempDir();
  const ownsDir = !dataDir;
  const childEnv = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(port),
    DATA_DIR: dir,
    ADMIN_PASSWORD: password,
    SESSION_SECRET: "test-secret",
    ...env,
  };
  // No real API calls from tests unless a test explicitly sets these.
  if (!("ANTHROPIC_API_KEY" in env)) delete childEnv.ANTHROPIC_API_KEY;
  if (!("ANTHROPIC_BASE_URL" in env)) delete childEnv.ANTHROPIC_BASE_URL;
  if (!("key" in env)) delete childEnv.key; // the app also reads its API key from `key`
  for (const [k, v] of Object.entries(childEnv)) if (v === undefined) delete childEnv[k];

  const proc = spawn(process.execPath, ["src/server.js"], { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  proc.stdout.on("data", (d) => { logs += d; });
  proc.stderr.on("data", (d) => { logs += d; });
  const exited = new Promise((r) => proc.once("exit", r));

  const url = `http://127.0.0.1:${port}`;
  const server = {
    url, port, dataDir: dir, password, proc,
    get logs() { return logs; },
    async stop() {
      if (proc.exitCode == null && proc.signalCode == null) {
        proc.kill("SIGTERM");
        const t = setTimeout(() => proc.kill("SIGKILL"), 3000);
        await exited;
        clearTimeout(t);
      }
      if (ownsDir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };

  try {
    await waitFor(async () => {
      if (proc.exitCode != null) throw new Error(`server exited with code ${proc.exitCode}`);
      const r = await fetch(`${url}/api/health`);
      return r.ok;
    }, { timeout: 15000, message: "server to start" });
  } catch (e) {
    await server.stop();
    throw new Error(`${e.message}\n--- server output ---\n${logs}`);
  }
  return server;
}

/** fetch wrapper: JSON bodies, FormData, cookie. Returns { status, headers, body, res }. */
export async function api(server, urlPath, { method = "GET", body, cookie, headers = {} } = {}) {
  const init = { method, headers: { ...headers }, redirect: "manual" };
  if (cookie) init.headers.cookie = cookie;
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(server.url + urlPath, init);
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, body: parsed, res };
}

/** Log in with the server's admin password; returns a "session=..." cookie string. */
export async function login(server, password = server.password) {
  const r = await api(server, "/api/login", { method: "POST", body: { password } });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.body)}`);
  const setCookie = r.headers.get("set-cookie");
  return setCookie.split(";")[0];
}

/** Generate a JPEG/PNG test image with sharp. */
export function makeImage({ width = 400, height = 300, color = { r: 200, g: 60, b: 40 }, format = "jpeg" } = {}) {
  return sharp({ create: { width, height, channels: 3, background: color } })[format]().toBuffer();
}

/**
 * Create an item through POST /api/items (multipart).
 * photos: number of generated photos, or an array of Buffers.
 */
export async function createItem(server, cookie, fields = {}, { photos = 0, expectStatus = 201 } = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) fd.append(k, v.join(","));
    else if (v != null) fd.append(k, String(v));
  }
  const buffers = Array.isArray(photos) ? photos : await Promise.all(Array.from({ length: photos }, () => makeImage()));
  buffers.forEach((b, i) => fd.append("photos", new Blob([b], { type: "image/jpeg" }), `photo${i}.jpg`));
  const r = await api(server, "/api/items", { method: "POST", body: fd, cookie });
  if (r.status !== expectStatus) throw new Error(`createItem: expected ${expectStatus}, got ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

// ------------------------------------------------------------------ fake Claude API

/** A Messages-API-shaped response body. */
export function fakeMessage({ content = [{ type: "text", text: "ok" }], stop_reason = "end_turn", usage = {}, ...extra } = {}) {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10, ...usage },
    ...extra,
  };
}

export const isResearchRequest = (body) =>
  Array.isArray(body?.tools) && body.tools.some((t) => t.type === "web_search_20260318");
export const isListingRequest = (body) => !!body?.output_config?.format;

/**
 * Local HTTP server that answers POST /v1/messages like the Claude API.
 * handler(body, { index, headers, requests }) returns either a message object (sent with 200)
 * or { status, body } for errors. Every request is recorded in `requests`.
 * Start the app with `env: claude.env` to point the SDK at it.
 */
export async function startFakeClaude(handler) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      const entry = { method: req.method, path: req.url, headers: req.headers, body };
      requests.push(entry);
      let out;
      try {
        if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) out = { status: 404, body: { type: "error", error: { type: "not_found_error", message: "not found" } } };
        else out = await handler(body, { index: requests.length - 1, headers: req.headers, requests });
      } catch (e) {
        out = { status: 500, body: { type: "error", error: { type: "api_error", message: e.message } } };
      }
      const isWrapped = out && typeof out.status === "number" && "body" in out;
      const status = isWrapped ? out.status : 200;
      const payload = isWrapped ? out.body : out;
      res.writeHead(status, { "content-type": "application/json", "request-id": `req_${requests.length}` });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  return {
    url,
    requests,
    env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "test" },
    stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

// ------------------------------------------------------------------ route enumeration

/**
 * List every route registered on the Express app: [{ method: "GET", path: "/api/items/:id" }].
 * Imports src/server.js in a throwaway child process (fresh temp DATA_DIR, random port) and
 * reads Express's router stack, so new routes show up automatically.
 */
export async function listRoutes({ env = {} } = {}) {
  const dir = tempDir();
  const port = await freePort();
  const script = `
    const { app } = await import(${JSON.stringify(new URL("../src/server.js", import.meta.url).href)});
    const routes = app.router.stack.filter((l) => l.route).flatMap((l) =>
      Object.keys(l.route.methods).filter((m) => m !== "_all").map((m) => ({ method: m.toUpperCase(), path: l.route.path })));
    process.stdout.write("ROUTES:" + JSON.stringify(routes) + "\\n", () => process.exit(0));`;
  const childEnv = { ...process.env, NODE_ENV: "test", PORT: String(port), DATA_DIR: dir,
    ADMIN_PASSWORD: "test-password", SESSION_SECRET: "test-secret", ...env };
  delete childEnv.ANTHROPIC_API_KEY;
  try {
    const out = await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
      let logs = "";
      proc.stdout.on("data", (d) => { logs += d; });
      proc.stderr.on("data", (d) => { logs += d; });
      const t = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error(`listRoutes timed out\n${logs}`)); }, 15000);
      proc.on("exit", () => { clearTimeout(t); resolve(logs); });
    });
    const line = out.split("\n").find((l) => l.startsWith("ROUTES:"));
    if (!line) throw new Error(`listRoutes: no output\n${out}`);
    return JSON.parse(line.slice("ROUTES:".length));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
