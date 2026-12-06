# Security

## Threat model

One seller runs this app on the internet to sell their own things. Anyone can reach it.

- **Anonymous visitors and buyers** can read the storefront, send inquiries and write in their own chat (`/chat/<token>`). They must not reach admin data or other buyers' chats, run script in the seller's browser, or run up the Claude bill.
- **Hostile content** reaches the AI agents and the dashboard: buyer messages, web pages found by web search, and model output that a prompt injection may have steered. All of it is treated as untrusted data.
- **The seller** (one shared admin password) is trusted. An attacker who gets the password or a live session cookie has full control. That is the main asset to protect.
- Out of scope: the host machine, the reverse proxy and TLS, and the Claude API itself.

## What is protected, and how

| Area | Protection |
|---|---|
| Access control | Every admin route uses `requireAdmin`. `test/security.test.js` reads the route table from Express's router and checks that every route outside an explicit public list answers 401 (no cookie, forged cookie, expired cookie). A new route is covered automatically. |
| Login | The password is compared as SHA-256 digests with `timingSafeEqual`, so neither content nor length leaks through timing. Non-string input is rejected. There is a per-IP rate limit (10 attempts per 15 min). In production the app refuses to start with a known default password (`change-me`, ...) and warns about short passwords, a missing `SESSION_SECRET` and `TRUST_PROXY=true`. |
| Session | Cookie `session=<issued-at>.<HMAC-SHA256(SESSION_SECRET, issued-at + password)>`, flags `HttpOnly`, `SameSite=Lax`, and `Secure` in production. The server rejects tokens older than 30 days even if the browser kept the cookie. Changing `ADMIN_PASSWORD` or `SESSION_SECRET` logs out every session. |
| CSRF | `SameSite=Lax` cookie, and the JSON API only parses `application/json`, so form posts with urlencoded or `text/plain` bodies are ignored. As a second layer, `rejectCrossSite` (in `src/security.js`) refuses state-changing requests whose `Sec-Fetch-Site` is `cross-site` or `same-site`, and also admin API reads (`GET /api/chats/:id` marks a chat read). |
| XSS | All dynamic HTML goes through `esc()`. Links built from data use `safeUrl()`/`extLink()` in `public/common.js`, which allow only `http(s)://` URLs and same-origin paths (no `javascript:`, `data:`, `//host`). `money()` never echoes a raw currency code. The CSP (`script-src 'self'`, no inline scripts, `object-src 'none'`, `frame-ancestors 'none'`) is a second layer. `e2e/security.e2e.js` renders payloads in every buyer, AI and web field, with and without the CSP, and checks that nothing executes. |
| Private data | Public endpoints select explicit columns. `seller_notes`, `min_price`, `negotiation_notes`, `price_low/high`, `keywords`, agent research, buyer contacts, chat tokens and other buyers' messages never leave admin routes (tested with marker values). Chat tokens are 192-bit random values. The chat page sends `Referrer-Policy: no-referrer` and `noindex`. In production, 5xx responses say only "Server error". |
| SQL | Every value is a bound parameter. Dynamic column lists (`updateItem`, `setRun`, `updateVersion`, ...) only use keys from fixed whitelists (`ITEM_FIELDS`, code-defined objects). |
| Uploads | Admin only. At most 12 files of 15 MB each; larger files get 413. Images are decoded by sharp with `limitInputPixels` = 100 MP, which stops decompression bombs and huge-dimension images, and only JPEG/PNG/WebP/GIF/AVIF/HEIF/TIFF are accepted (no SVG/PDF). Every photo is re-encoded to JPEG, which strips metadata and polyglot payloads. Images are validated before the item is created. The server chooses file names (random, 64-bit). `/uploads` is `express.static`, which blocks path traversal. |
| AI output | Structured output is validated by zod in the SDK, and then again before use: prices must be finite numbers from 0 to 1e9, currency must be a 3-letter code, text has a length cap, and condition must be one of the enum values (`listingToItemFields`). Applying a price check is limited the same way. Chat drafts are checked by `enforceDraft`: no price below the floor, no leaking the minimum price. The AI never acts by itself. The seller reviews and applies or sends everything. Buyer messages go into the prompt HTML-escaped inside tags that are marked as untrusted. |
| AI cost | Anonymous users cannot trigger Claude calls (tested). Each item runs one listing run, one marketplace run and one price check at a time (409 / reuse). Automatic price checks are off by default and capped at 10 per day. |
| DoS basics | JSON bodies up to 1 MB. Buyer posting is limited to 20 per 10 minutes per IP, 300 messages per conversation, and has field length limits. |
| Secrets/deploy | `.env`, `.env.*` and data are git- and docker-ignored. The image runs as the non-root `node` user, has no secrets baked in, and puts data in a volume. Compose binds the port to localhost so it sits behind a proxy. |

## Known limitations and accepted risks

- **One shared admin password, no 2FA, no user accounts.** That is enough for a one-seller hobby app. Use a long random password.
- **Logging out does not revoke a stolen cookie.** Sessions are stateless, so a copied cookie keeps working until it expires (30 days), the password changes or `SESSION_SECRET` changes. To lock everyone out right away, change `SESSION_SECRET`.
- **If `SESSION_SECRET` is not set**, the app picks a random one at startup. That is secure, but every restart logs the seller out. Set it in production.
- **Rate limits are in memory and per IP.** They reset on restart and assume a single instance. Behind a proxy without `TRUST_PROXY`, all clients share the proxy's IP. An attacker can then use up the login budget (locking the seller out for 15 minutes) or the buyer posting budget for everyone. With `TRUST_PROXY=true`, clients can spoof `X-Forwarded-For` and get around the limits. Use `TRUST_PROXY=1` (or the exact number of hops).
- **Distributed spam.** Many IPs can still create many inquiries and chats. There is no CAPTCHA.
- **The chat link is the only credential a buyer has.** Anyone the buyer shares the link with can read and write in that chat.
- **Photos are public once uploaded.** URLs are unguessable (item id, timestamp and 64 random bits), but photos of draft items are served to anyone who has the URL.
- **Prompt injection cannot be fully prevented.** A web page or buyer message can steer what the AI writes: a misleading description, a bad price suggestion, a pushy reply draft. The output is bounded and validated, and nothing is published or sent without the seller. Read suggestions before you apply them.
- **The CSP allows `style-src 'unsafe-inline'`**, because the pages use inline `style` attributes. Script injection is still blocked.
- **CSRF protection relies on modern browsers** (`SameSite`, `Sec-Fetch-Site`). Very old browsers that send neither get only the SameSite/JSON-only protection.
- **Admins can make expensive requests** (repeated AI runs on different items, 12 x 15 MB uploads). The seller is trusted. Spend is capped in the Claude Console, not in the app.
- `GET /api/chats/:id` marks a chat read (a GET with a side effect). It is admin-only and refused cross-site.

## Deploy checklist

- [ ] **HTTPS only**: put a reverse proxy (Caddy, nginx) or a platform with TLS in front. Do not expose port 3000 directly.
- [ ] `NODE_ENV=production`, which gives the `Secure` cookie flag and hides 5xx details.
- [ ] **Strong `ADMIN_PASSWORD`**: long and random, e.g. `openssl rand -base64 24`. The app refuses `change-me`.
- [ ] **`SESSION_SECRET`**: `openssl rand -hex 32`. Change it to log out every session.
- [ ] **`TRUST_PROXY=1`** behind one proxy (the right hop count for more). Leave it unset if clients connect directly. Never use `true` unless the app can only be reached through the proxy.
- [ ] Keep `.env` out of git and images. Check `git status` and `.dockerignore`.
- [ ] **Backups**: run `npm run backup` (or snapshot the `/data` volume) on a schedule and copy backups off the machine. Backups contain buyer contact details, so store them privately.
- [ ] **Claude API spend limits**: set a monthly spend limit and alerts in the Claude Console for the API key's workspace. Use a dedicated key for this app. Leave `AUTO_PRICE_CHECK` off unless you want the daily checks.
- [ ] Run a single instance (SQLite on one volume, in-memory rate limits).
- [ ] Keep dependencies updated (`npm audit`, rebuild the image).

## Tests

- `npm test` includes `test/security.test.js`: route-auth sweep, sessions, data exposure, uploads, body limits, CSRF, SQL, AI output bounds and cost control, deploy checks.
- `node --test e2e/security.e2e.js` runs the Playwright XSS test. It needs `playwright` with Chromium and is skipped when they are not installed.
