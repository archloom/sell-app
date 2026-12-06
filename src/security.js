// Small security middleware: response headers, proxy trust, and a login rate limit.
// Wired into server.js with a single applySecurity(app) call.

// The pages load scripts and styles from this origin only. They use inline `style`
// attributes (hence 'unsafe-inline' for styles) but no inline scripts. Photo previews
// in the dashboard use blob: URLs before upload.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function securityHeaders(req, res, next) {
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=15552000");
  next();
}

// TRUST_PROXY: unset = don't trust proxies (direct connections). Use "1" behind one reverse
// proxy (Caddy, nginx, Render, Fly.io), "true" to trust all, or an Express value like "loopback".
export function parseTrustProxy(value) {
  if (value == null || value === "") return undefined;
  const v = String(value).trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return String(value).trim();
}

// In-memory fixed-window limiter, per client IP. Successful logins clear the counter.
export function loginRateLimit({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, Math.min(windowMs, 60_000));
  sweep.unref();

  return (req, res, next) => {
    if (req.method !== "POST") return next();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    if (entry.count >= max) {
      res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: "Too many login attempts. Try again later." });
    }
    entry.count++;
    res.on("finish", () => { if (res.statusCode < 400) hits.delete(key); });
    next();
  };
}

// CSRF defense in depth (the session cookie is already SameSite=Lax). Browsers send
// Sec-Fetch-Site on every request; refuse state-changing requests that another site (or a
// sibling subdomain: "same-site") started, e.g. an auto-submitting <form> with a urlencoded,
// multipart or text/plain body. Admin API reads are refused cross-site too (GET /api/chats/:id
// marks a chat read). Clients that send no Sec-Fetch-Site (curl, old browsers) are let through.
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export function rejectCrossSite(req, res, next) {
  const site = req.get("sec-fetch-site");
  if (!site || site === "same-origin" || site === "none") return next();
  const adminRead = req.path.startsWith("/api/") && !req.path.startsWith("/api/public/") && req.path !== "/api/health";
  if (!SAFE_METHODS.has(req.method) || adminRead) {
    return res.status(403).json({ error: "Cross-site request refused" });
  }
  next();
}

// Startup checks for an internet-facing deployment.
export const KNOWN_DEFAULT_PASSWORDS = ["change-me", "changeme", "password", "admin"];
export function checkDeployConfig(env, password, log = console) {
  const prod = env.NODE_ENV === "production";
  if (prod && KNOWN_DEFAULT_PASSWORDS.includes(String(password).toLowerCase())) {
    log.error("Refusing to start: ADMIN_PASSWORD is a default value. Set a long random password in .env.");
    process.exit(1);
  }
  if (prod && String(password).length < 12) log.warn("WARNING: ADMIN_PASSWORD is shorter than 12 characters.");
  if (prod && !env.SESSION_SECRET) log.warn("WARNING: SESSION_SECRET is not set: sessions end at every restart.");
  if (String(env.TRUST_PROXY).trim().toLowerCase() === "true") {
    log.warn("WARNING: TRUST_PROXY=true trusts any X-Forwarded-For value; clients can spoof their IP and " +
      "bypass rate limits unless the app is only reachable through your proxy. Prefer TRUST_PROXY=1.");
  }
}

export function applySecurity(app, env = process.env) {
  app.disable("x-powered-by");
  const trust = parseTrustProxy(env.TRUST_PROXY);
  if (trust !== undefined) app.set("trust proxy", trust);
  app.use(securityHeaders);
  app.use(rejectCrossSite);
  app.use("/api/login", loginRateLimit({
    max: Number(env.LOGIN_RATE_LIMIT) || 10,
    windowMs: Number(env.LOGIN_RATE_WINDOW_MS) || 15 * 60 * 1000,
  }));
}
