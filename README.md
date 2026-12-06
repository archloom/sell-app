# Sell App: sell your own stuff, with AI agents doing the listing work

A small web app to sell your personal items:

- **Public storefront** (`/`): buyers browse your items and send you messages or offers.
- **Seller dashboard** (`/admin`): add items with photos, manage status (draft, listed, reserved, sold, archived), read buyer messages, and track what you've earned.
- **AI listing agents** (Claude):
  1. **Research agent:** looks at your photos and notes, identifies the exact item (brand, model, variant, condition), then **searches the web** for comparable listings and sold prices near you.
  2. **Listing agent:** writes the title, description, category, keywords and a **price range**: suggested, quick-sale, low and high, with the reasoning and links to the comparables it used.
  3. **Autopilot:** drop the photos of an item on the dashboard and that is all. When the agents finish (1-3 minutes) the item is already filled in (title, description, condition, category, price and price range) and a version for each marketplace is written. The listing also comes with likely buyer questions and answers, photos worth adding, a shipping note and a caption to share. You review it and click **Publish to my store**. Nothing is published without you, and anything you typed yourself is kept.
  Running the AI again from an item (**Run again**) shows a suggestion to review, with **Apply all**, **Apply text only** or **Apply price only**.
- **Database:** SQLite (`data/app.db`). Photos are resized and stored in `data/uploads/`.

## Run it

Requires Node.js 22+.

```bash
cd sell-app
npm install
cp .env.example .env      # then edit .env
npm start
```

Open http://localhost:3000/admin, log in with `ADMIN_PASSWORD`, and drop the photos of an item on the page. Tick **Each photo is a different item** to add several items at once. **+ New item** adds notes or an item without photos.

### Claude API key

Create a key at https://console.anthropic.com → API Keys and set `ANTHROPIC_API_KEY` in `.env`.
Without it, everything works except the AI button, which will show a "credentials missing" error.

## Settings (`.env`)

| Variable | What it does |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API key (an environment variable named `key` works too) |
| `ADMIN_PASSWORD` | Dashboard password (if unset, a temporary one is printed at startup) |
| `SESSION_SECRET` | Random string so logins survive restarts |
| `CURRENCY` | Price currency, e.g. `USD`, `EUR`, `COP`, `MXN` |
| `LISTING_LANGUAGE` | Language for titles and descriptions, e.g. `English`, `Spanish` |
| `LOCATION_COUNTRY` / `LOCATION_CITY` / `LOCATION_REGION` | Helps the research agent find local prices (country = 2-letter code) |
| `CLAUDE_MODEL` | Model for research, listings and price checks. Default `claude-sonnet-5-5` |
| `CLAUDE_LIGHT_MODEL` | Model for marketplace versions and chat reply drafts. Default `claude-haiku-5-5` |
| `AI_BUDGET_USD` | Stop starting new AI work once the estimated spend reaches this many dollars. Default `150`; `0` = no cap |
| `ALLOW_EXPENSIVE_MODELS` | `true` to allow Opus or Fable models (refused by default to keep costs down) |
| `MARKETPLACES` | Sites for marketplace versions, e.g. `ebay,wallapop` (default: all) |
| `PORT`, `DATA_DIR` | Server port and where the database and photos live |

## AI costs and budget

The app uses only Sonnet and Haiku by default:

| Task | Model | Approx. cost |
|---|---|---|
| Research + listing (web search) | `claude-sonnet-5-5` ($2 / $10 per million tokens) | US$0.10-0.40 per item |
| Price re-check (web search) | `claude-sonnet-5-5` | US$0.10-0.30 per check |
| Marketplace versions | `claude-haiku-5-5` ($0.10 / $0.50 per million tokens) | under US$0.01 |
| Chat reply draft | `claude-haiku-5-5` | under US$0.01 |

Web searches cost US$0.01 each, and an item uses up to 8.

Every Claude call is recorded in the `ai_usage` table. The dashboard shows the running total next to the model name, and `GET /api/ai-spend` breaks it down by feature. Once the total reaches `AI_BUDGET_USD` (default US$150), the app refuses new AI work with a clear message, and automatic price re-checks pause. The total is an estimate from list prices, so also set a spend limit in the Claude Console.

Setting `CLAUDE_MODEL` or `CLAUDE_LIGHT_MODEL` to an Opus or Fable model stops the app at startup unless `ALLOW_EXPENSIVE_MODELS=true`.

## How the agents work

Code: `src/agents.js`.

- Runs happen in the background. Each run is saved in the `agent_runs` table with its status (`researching`, `writing`, `done`, `failed`), the research notes, the web pages it searched, the final suggestion, and token usage. The dashboard polls for progress, so you can close the window while it works.
- The research agent uses Claude's server-side **web search** tool (up to 8 searches per run) and is told to prefer **sold** prices over asking prices and never to invent prices or URLs.
- The listing agent uses **structured outputs** (a Zod schema), so the app always gets valid JSON back.
- The research call enables **server-side refusal fallback**: if the model declines, the API retries on a fallback model in the same call.
- Add **extra instructions** per run, e.g. "it's the 256 GB version", "price to sell fast" or "write it in Spanish", then click **Run again**.

**Cost:** each run is two Claude calls plus a few web searches. Exact token usage for each run is under **Usage** in the AI panel.

## Price tracking, re-checks and insights

Code: `src/pricing.js` (tables, history, re-check agent, scheduler), `src/routes/pricing.js`, `public/pricing.js`.

- **Price history:** every price change is saved in the `price_history` table with its source (`manual` edit, applied `ai` listing, applied `recheck`). The item editor shows it as a small chart under **Price tracking**. Items also get a `listed_at` date the first time they are set to *listed*.
- **Stale items:** an item listed or reserved for more than `PRICE_CHECK_DAYS` days (default 7) without selling is *stale*. The Items view shows a reminder, and the **Insights** tab lists stale items with days listed, messages and the latest re-check.
- **Re-check price:** in the item editor (or the stale list) click **Re-check price**. The research agent searches the web again, this time also told the current price, days listed, messages, offers and price history; a second call then recommends **keep**, **drop** or **raise** with a new price, rationale and confidence. Runs happen in the background (`price_checks` table). **Prices never change automatically:** you review the recommendation and click **Apply new price** (you can edit the amount first).
- **Insights tab:** revenue by month, average days to sell, sold price vs. asking price, sales by category, current listed value, and the stale items list with one-click apply. Numbers come from `GET /api/insights`.
- **Automatic re-checks (off by default):** set `AUTO_PRICE_CHECK=true` to re-check stale items once a day (each item at most once every `PRICE_CHECK_DAYS` days, at most 10 items per day). It is off by default because **every re-check costs Claude API money** (two calls plus web searches).

| Variable | What it does |
|---|---|
| `PRICE_CHECK_DAYS` | Days listed without selling before an item counts as stale (default `7`) |
| `AUTO_PRICE_CHECK` | `true` to re-check stale items automatically once a day (default off; costs API credits) |

## Selling on other marketplaces

**Copy listing text** in the item editor puts the title, price, condition, description and hashtags on your clipboard, ready to paste into Facebook Marketplace, eBay, MercadoLibre, Wallapop and similar sites.
You can also share a direct link to an item's store page: `/?item=<id>`.

## Marketplace versions

Each site has its own title limit and style, so the item editor has a **Marketplace versions** panel:
tick the sites, click **Generate versions**, and one AI call (structured output) writes a tailored title and
description for each selected site. It uses the item's current fields and, when there is one, the research
notes from the latest completed AI listing run. Title (and, where set, description) limits are enforced in
code after the call, so a version never exceeds the site's limit.

Each version card has an editable title, description and price, a character counter against the limit,
**Copy title** / **Copy description** / **Copy all** buttons, and a **Posted** toggle with the listing URL.
The item grid shows a badge for every site an item is posted on.

| Site | Title limit | Notes |
|---|---|---|
| Facebook Marketplace | 100 | limit not officially documented (unverified) |
| eBay | 80 | from eBay's developer docs |
| MercadoLibre | 60 | official seller tips; some categories differ; written in Spanish |
| Wallapop | 50 | conservative default (unverified); written in Spanish, hashtags allowed |

Choose the sites with `MARKETPLACES` (comma-separated ids: `facebook,ebay,mercadolibre,wallapop`; default all).
To add a site or change a limit, language or style, edit the list at the top of `src/marketplaces.js`.

Code: `src/marketplaces.js` (config, agent, `marketplace_versions` and `marketplace_runs` tables),
`src/routes/marketplaces.js` (API), `public/marketplaces.js` (dashboard panel).

## Buyer chat and AI-drafted replies

Code: `src/chat.js` (tables, migration, AI reply agent), `src/routes/chat.js` (routes), `public/chat.js` (dashboard), `public/chat.html` + `public/buyer-chat.js` (buyer page).

- **Buyers** who send a message from the store page get a private link, `/chat/<token>` (random 192-bit token, no accounts). There they see the thread and your replies (the page checks for new messages every 5 seconds), keep writing, and make offers. Anyone with the link can use the chat, so it is shown only to the buyer who created it.
- **Chats tab** in the dashboard: conversations with unread ones first, the item, last message and latest offer. In a thread you can reply, **Accept** an offer (marks the chat as agreed, records the price, and can mark the item as reserved), close or reopen the chat, copy the buyer's link, or delete it. The "Unread chats" stat and the tab badge show new buyer messages.
- **Negotiation (private)** panel in the item editor: the **lowest price you accept** (`min_price`) and **negotiation notes** (e.g. "pickup only, cash, can't ship"). Neither is ever returned by the storefront or buyer APIs.
- **Draft reply with AI** reads the item, your minimum price and notes, and the whole conversation, then suggests a reply (answer, counter-offer, accept or decline) in the buyer's language, with a short reason. It only fills the reply box: you edit it and click **Send** yourself. Nothing is sent automatically.
  - The agent is told never to reveal or hint at your minimum price and never to go below it. The server also checks every draft: a draft that offers or accepts less than your minimum is discarded with an explanation, and so is a reply that mentions your minimum. If you have not set a minimum, the asking price counts as the floor for the AI.
  - Buyer messages go to the model as escaped data inside `<buyer_message>` tags, and the model is told to ignore any instructions in them.
  - Each draft is one Claude call (structured output, low effort).
- **Old inquiries** are copied into conversations once when the server starts (this is safe to repeat). New messages from the store still create an inquiry too, so the **Inquiries** tab keeps working. Opening a chat marks its inquiry as read, and deleting a chat also deletes its inquiry.
- **Abuse limits:** name is limited to 100 characters, contact to 200, and messages to 3000. Each chat holds at most 300 messages. Each IP can post at most 20 public messages (new inquiries plus chat messages) per 10 minutes; this limit is kept in memory and resets on restart. Behind a reverse proxy, every request comes from the proxy's IP unless Express `trust proxy` is set.
- **Not included:** email or SMS notifications for new messages. You have to open the dashboard to see them.

## Project layout

```
src/server.js         Express API: auth, items, photos, agent runs, inquiries, storefront
src/agents.js         Research agent + listing agent (Claude API)
src/marketplaces.js   Per-site listing versions: site config, agent, tables
src/chat.js           Buyer chat: tables, inquiry migration, AI reply agent
src/pricing.js        Price history, stale items, price re-check agent, scheduler, insights
src/routes/*.js       API routes for marketplaces, chat and pricing
src/security.js       Security headers, trust proxy, login rate limit
src/db.js             SQLite schema and helpers
public/               Storefront (index.html, store.js), buyer chat (chat.html, buyer-chat.js),
                      dashboard (admin.html, admin.js) and feature scripts (marketplaces.js, chat.js, pricing.js)
scripts/backup.js     Online database + photo backups
test/                 node:test suite with a fake Claude server (npm test)
data/                 Database and uploaded photos (created at first run, git-ignored)
```

## Checking the AI with real Claude

The automated tests use a fake Claude server, so they can't judge the quality of real AI output. Once your
`ANTHROPIC_API_KEY` is in `.env`, run:

```bash
npm run ai-check            # shows what it will do and the estimated cost
npm run ai-check -- --yes   # runs on 2 sample items (about US$1-3)
npm run ai-check -- --yes --photos ./my-photos   # one item per photo of your own
```

It starts the app on a temporary database (your real data is untouched) and runs every AI feature: listing
research, marketplace versions, three buyer-chat scenarios (a lowball offer, a prompt-injection attempt, and a
Spanish-speaking buyer) and a price re-check. It prints PASS / WARN / FAIL checks: prices inside the
market range, comparable URLs that really came from web searches, title limits, minimum price never revealed or
undercut, reply language. It also writes `ai-check-report.md` with every generated text so you can judge
quality yourself. Add `--keep` to keep the test database and browse it in the dashboard.

## Testing

```bash
npm test
```

Uses Node's built-in test runner (`node:test`). Each test file starts the real server on a random port with a temporary data folder and calls it over HTTP. The AI pipeline is tested against a local fake of the Claude API, so no API key or network access is needed. See [`test/README.md`](test/README.md) for the helpers and how to add tests for a new feature. CI (`.github/workflows/ci.yml`) runs the tests and builds the Docker image on every push and pull request.

## Deploying

Any host that runs Node 22 or Docker and keeps a **persistent disk** works. All state is in `DATA_DIR` (the SQLite database and the photos), so that folder must live on a volume that survives restarts and redeploys.

In production:

- Set `NODE_ENV=production`. Login cookies are then marked `Secure`, so the site **must be served over HTTPS** (logging in over plain HTTP silently fails, except on `localhost`).
- Set a strong `ADMIN_PASSWORD` and a long random `SESSION_SECRET` (e.g. `openssl rand -hex 32`).
- Behind a reverse proxy or a platform load balancer, set `TRUST_PROXY=1` (one proxy hop) so the app sees the real client IP (for the login rate limit) and knows the request was HTTPS. Leave it unset when clients connect directly, otherwise anyone can spoof their IP with an `X-Forwarded-For` header.
- Health check: `GET /api/health` returns `{"ok":true}` when the database answers.
- Built in: security headers (Content-Security-Policy, X-Frame-Options, nosniff, Referrer-Policy, HSTS over HTTPS) and a login rate limit (`LOGIN_RATE_LIMIT` attempts per `LOGIN_RATE_WINDOW_MS`, default 10 per 15 minutes per IP).
- See [SECURITY.md](SECURITY.md) for the threat model, what is protected, known limitations and a full deploy checklist.

### Docker / Docker Compose on a VPS

The image (`Dockerfile`) runs as a non-root user, stores data in the `/data` volume, and has a `HEALTHCHECK`.

```bash
cp .env.example .env          # set ADMIN_PASSWORD, SESSION_SECRET, ANTHROPIC_API_KEY, TRUST_PROXY=1
docker compose up -d --build  # app on 127.0.0.1:3000, data in the "sell-data" volume
docker compose logs -f
```

`docker-compose.yml` publishes the app on `127.0.0.1` only, so put an HTTPS reverse proxy in front. With [Caddy](https://caddyserver.com) (automatic Let's Encrypt certificates) the whole config is:

```
shop.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

To update: `git pull && docker compose up -d --build`. Without Compose: `docker build -t sell-app . && docker run -d --init -p 127.0.0.1:3000:3000 --env-file .env -v sell-data:/data sell-app`.

### Railway

Railway builds the `Dockerfile` automatically and serves the app over HTTPS.

1. **New project → Deploy from GitHub repo →** `archloom/sell-app`. Railway may start a first deploy straight away; it fails until the variables below are set. That is expected.
2. **Add a volume:** right-click the project canvas (or press ⌘K / Ctrl+K) → *Volume*, connect it to the service, and set the mount path to **`/data`**. A service can have only one volume, and a service with a volume runs a single replica, which is what this app needs (SQLite).
3. **Variables** (service → *Variables*):

   | Variable | Value |
   |---|---|
   | `ADMIN_PASSWORD` | a long random password (required: production refuses to start without one) |
   | `SESSION_SECRET` | a long random string, e.g. from `openssl rand -hex 32` |
   | `ANTHROPIC_API_KEY` | your Claude API key |
   | `RAILWAY_RUN_UID` | `0` (Railway mounts volumes as root; the image's user cannot write to `/data` otherwise) |
   | `TRUST_PROXY` | `1` |
   | `PORT` | `3000` |
   | `BACKUP_DIR` | `/data/backups` (the only persistent disk is the volume) |
   | `AI_BUDGET_USD` | `150`, or your own limit |
   | `CURRENCY`, `LISTING_LANGUAGE`, `LOCATION_COUNTRY`, `LOCATION_CITY` | your settings, e.g. `COP`, `Spanish`, `CO`, `Bogotá` |

   `NODE_ENV=production` and `DATA_DIR=/data` come from the image; leave them unset.
4. **Settings → Deploy → Healthcheck path:** `/api/health`.
5. **Settings → Networking → Generate Domain** (or add your own domain); if it asks for a port, enter `3000`. Open `https://<domain>/admin` and log in with `ADMIN_PASSWORD`.

Every push to `main` redeploys. With a volume there is a short downtime during each redeploy.

To keep a copy off Railway, download the volume's files with the [Railway CLI](https://docs.railway.com/cli/volume) (`railway volume files download ...`).

### Render

Create a **Web Service** from the repo with the Docker runtime (or the Node runtime: build `npm ci --omit=dev`, start `npm start`). Add a **persistent disk** mounted at `/data` and set `DATA_DIR=/data`, `NODE_ENV=production`, `TRUST_PROXY=1` and the other variables in the dashboard. Set the health check path to `/api/health`. Render provides HTTPS. Disks need a paid instance type and only allow a single instance, which is what this app expects (SQLite, in-memory rate limit).

### Fly.io

```bash
fly launch --no-deploy                 # detects the Dockerfile
fly volumes create sell_data --size 1  # in the same region as the app
fly secrets set ADMIN_PASSWORD=... SESSION_SECRET=... ANTHROPIC_API_KEY=...
```

In `fly.toml`, mount the volume and set the environment:

```toml
[env]
  NODE_ENV = "production"
  DATA_DIR = "/data"
  TRUST_PROXY = "1"

[mounts]
  source = "sell_data"
  destination = "/data"

[http_service]
  internal_port = 3000
  force_https = true

[[http_service.checks]]
  path = "/api/health"
  interval = "30s"
  timeout = "5s"
```

Then `fly deploy`. If the app fails at startup with `EACCES` on `/data`, the volume is owned by root while the image runs as the `node` user (uid 1000): fix it once with `fly ssh console -C "chown -R 1000:1000 /data"` (the same applies to any platform disk mounted as root). Run a single machine (`fly scale count 1`): SQLite on a volume is not shared between machines.

### Backups

```bash
npm run backup
```

Writes `backups/backup-<timestamp>/` with a consistent copy of the database (SQLite's online backup, safe while the server is running) and the `uploads/` folder, and keeps the newest 14. Settings: `BACKUP_DIR` (default `./backups`), `BACKUP_KEEP` (default 14), `DATA_DIR`.

- Docker Compose: `docker compose exec app node scripts/backup.js` writes to the `sell-backups` volume (`/backups`).
- Schedule it daily, e.g. with cron on the host: `15 3 * * * cd /srv/sell-app && docker compose exec -T app node scripts/backup.js`.
- Copy backups **off the server** too (e.g. `rsync`, `rclone` to object storage); a backup on the same disk does not survive losing the disk.
- To restore: stop the app, replace `DATA_DIR/app.db` (delete any `app.db-wal` / `app.db-shm`) and `DATA_DIR/uploads/` with the copies from a backup folder, start the app.

## Language, payments and photos

- **Language:** set `LISTING_LANGUAGE=Spanish` (and `CURRENCY=MXN`, `LOCATION_COUNTRY=MX`) and both the AI text and the whole interface are in Spanish. `UI_LANGUAGE=es|en` overrides the interface only. Translations live in `public/i18n/es.*.json`; the pages are written in English and looked up with `t()`.
- **Offers:** buyers send their name, email or phone and an offer from the store page, then follow the negotiation in a private chat.
- **Payments:** under **Payments** in the dashboard, enter your bank, account holder and CLABE, and optionally a payment link (for example a Mercado Pago link). Buyers see these only in their private chat after you accept a price.
- **Camera:** every photo box has a **Take a photo** button that opens the phone camera.
- **White background:** in the item editor, **White background** cuts the item out of the selected photo and makes the result the cover; the original photo stays. It runs on the server with a small open model (`models/cutout.onnx`, U2-Net, Apache-2.0), with no external service.

## Online payments with Mercado Pago

Set `MP_ACCESS_TOKEN` (the production access token of your Mercado Pago application) and buyers can pay online:

- **Buy now:** on the store page the buyer gives name and email and pays the listed price.
- **Offer:** the buyer sends an offer; after you accept it in the chat, a pay button for the agreed price appears in their chat.

Every attempt is tracked under **Payments** in the dashboard (checkout opened, pending, paid, rejected, refunded) with the amount you receive after fees. When a payment is approved the chat is marked agreed and the item reserved. The status always comes from Mercado Pago's API (`GET /v1/payments/:id`), never from the webhook body or the return URL, and an approved payment for less than the agreed amount is not accepted.

| Variable | Purpose |
|---|---|
| `MP_ACCESS_TOKEN` | Access token (`APP_USR-...`); without it online payment is off |
| `MP_WEBHOOK_SECRET` | Optional: the secret key from Your integrations > Webhooks, to check the `x-signature` of notifications |
| `PUBLIC_URL` | Public https address of the site (on Railway it is detected automatically) |
| `MP_SANDBOX` | `true` to send buyers to the sandbox checkout while testing with test credentials |

The checkout sets `notification_url` to `/api/mp/webhook` on each payment, so no webhook has to be configured in Mercado Pago for it to work.

## Selling helpers

Set up in the dashboard under **Pagos** (payment settings) and the **Semana** tab:

- **Automatic price drops**: after N days without an offer the price goes down by a percentage, never below the item's private minimum. Items without a minimum are left alone. Checked every 6 hours.
- **"Avísame si baja"**: buyers leave a WhatsApp number or email on an item. When its price drops or it is available again, the **Semana** tab shows who to tell, with a ready WhatsApp message. The app does not send messages by itself.
- **Shopping list**: buyers add several items and send one WhatsApp message; an optional discount applies for two or more items.
- **Pickup times**: after a price is agreed the buyer picks one of your times on their order page.
- **Paid mark and receipt**: mark an agreed offer as paid and the buyer's order page shows a printable proof of purchase.
- **Several items at once**: tick "the AI sorts the photos by item" and drop up to 30 photos; the light model groups them and each group becomes an item.
- **Condition checklist, video, sharing**: in the item editor.
- **Weekly summary**: the **Semana** tab, with a button to send it to your own WhatsApp.
