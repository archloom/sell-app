import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, api, login } from "./helpers.js";

let server;
before(async () => { server = await startServer({ env: { LOGIN_RATE_LIMIT: "5" } }); });
after(async () => { await server?.stop(); });

test("health endpoint reports ok", async () => {
  const r = await api(server, "/api/health");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
});

test("admin endpoints return 401 without login", async () => {
  for (const [method, p] of [["GET", "/api/items"], ["GET", "/api/stats"], ["GET", "/api/inquiries"],
    ["POST", "/api/items"], ["PATCH", "/api/items/1"], ["DELETE", "/api/items/1"], ["POST", "/api/items/1/ai"],
    ["GET", "/api/runs/1"], ["POST", "/api/runs/1/apply"], ["DELETE", "/api/photos/1"]]) {
    const r = await api(server, p, { method, body: method === "GET" ? undefined : {} });
    assert.equal(r.status, 401, `${method} ${p}`);
    assert.equal(r.body.error, "Login required");
  }
  const me = await api(server, "/api/me");
  assert.deepEqual(me.body, { admin: false });
});

test("forged session cookie is rejected", async () => {
  const r = await api(server, "/api/items", { cookie: "session=" + "a".repeat(64) });
  assert.equal(r.status, 401);
});

test("wrong password is rejected", async () => {
  const r = await api(server, "/api/login", { method: "POST", body: { password: "nope" } });
  assert.equal(r.status, 401);
  assert.equal(r.body.error, "Wrong password");
  assert.equal(r.headers.get("set-cookie"), null);
});

test("login sets an httpOnly session cookie that grants access; logout clears it", async () => {
  const r = await api(server, "/api/login", { method: "POST", body: { password: server.password } });
  assert.equal(r.status, 200);
  const sc = r.headers.get("set-cookie");
  assert.match(sc, /^session=\d+\.[0-9a-f]{64};/);
  assert.match(sc, /HttpOnly/i);
  assert.match(sc, /SameSite=Lax/i);
  assert.doesNotMatch(sc, /Secure/i, "Secure only in production");
  const cookie = sc.split(";")[0];

  const items = await api(server, "/api/items", { cookie });
  assert.equal(items.status, 200);
  const me = await api(server, "/api/me", { cookie });
  assert.equal(me.body.admin, true);
  assert.equal(me.body.config.model, "claude-sonnet-5-5");

  const out = await api(server, "/api/logout", { method: "POST", cookie });
  assert.match(out.headers.get("set-cookie"), /session=;/);
});

test("security headers are set on pages and API", async () => {
  for (const p of ["/", "/admin", "/api/health", "/app.css"]) {
    const r = await api(server, p);
    assert.equal(r.status, 200, p);
    const csp = r.headers.get("content-security-policy");
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'(;|$)/, "no inline scripts allowed");
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(r.headers.get("x-powered-by"), null);
  }
});

test("pages contain no inline scripts (CSP would block them)", async () => {
  for (const p of ["/", "/admin"]) {
    const html = (await api(server, p)).body;
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0);
    for (const [, attrs, body] of scripts) {
      assert.match(attrs, /src="\/[^"]+"/, `script on ${p} must be external`);
      assert.equal(body.trim(), "");
    }
    assert.doesNotMatch(html, /\son[a-z]+="/i, `no inline event handlers on ${p}`);
  }
});

test("login is rate limited per IP; a successful login resets the counter", async () => {
  // Fresh server so other tests' attempts don't count.
  const s = await startServer({ env: { LOGIN_RATE_LIMIT: "3" } });
  try {
    for (let i = 0; i < 2; i++) {
      assert.equal((await api(s, "/api/login", { method: "POST", body: { password: "x" } })).status, 401);
    }
    await login(s); // success clears the counter
    for (let i = 0; i < 3; i++) {
      assert.equal((await api(s, "/api/login", { method: "POST", body: { password: "x" } })).status, 401);
    }
    const blocked = await api(s, "/api/login", { method: "POST", body: { password: s.password } });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    // Other endpoints are not affected.
    assert.equal((await api(s, "/api/health")).status, 200);
  } finally { await s.stop(); }
});

test("TRUST_PROXY makes the limiter key on X-Forwarded-For", async () => {
  const s = await startServer({ env: { LOGIN_RATE_LIMIT: "1", TRUST_PROXY: "1" } });
  try {
    const attempt = (ip) => api(s, "/api/login", { method: "POST", body: { password: "x" }, headers: { "x-forwarded-for": ip } });
    assert.equal((await attempt("203.0.113.1")).status, 401);
    assert.equal((await attempt("203.0.113.1")).status, 429);
    assert.equal((await attempt("203.0.113.2")).status, 401, "different client IP has its own budget");
    // Behind an HTTPS proxy, HSTS is sent.
    const r = await api(s, "/api/health", { headers: { "x-forwarded-proto": "https" } });
    assert.match(r.headers.get("strict-transport-security"), /max-age=\d+/);
  } finally { await s.stop(); }
});

test("without TRUST_PROXY, X-Forwarded-For is ignored", async () => {
  const s = await startServer({ env: { LOGIN_RATE_LIMIT: "1" } });
  try {
    const attempt = (ip) => api(s, "/api/login", { method: "POST", body: { password: "x" }, headers: { "x-forwarded-for": ip } });
    assert.equal((await attempt("203.0.113.1")).status, 401);
    assert.equal((await attempt("203.0.113.2")).status, 429, "spoofed header must not bypass the limit");
    const r = await api(s, "/api/health", { headers: { "x-forwarded-proto": "https" } });
    assert.equal(r.headers.get("strict-transport-security"), null);
  } finally { await s.stop(); }
});

test("production mode sets the Secure cookie flag", async () => {
  const s = await startServer({ env: { NODE_ENV: "production" } });
  try {
    const r = await api(s, "/api/login", { method: "POST", body: { password: s.password } });
    assert.match(r.headers.get("set-cookie"), /Secure/);
  } finally { await s.stop(); }
});
