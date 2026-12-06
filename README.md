# Sell App: sell your own stuff, with AI agents doing the listing work

A small web app to sell your personal items:

- **Public storefront** (`/`): buyers browse your items and send you messages or offers.
- **Seller dashboard** (`/admin`): add items with photos, manage status (draft, listed, reserved, sold, archived), read buyer messages, and track what you've earned.
- **AI listing agents** (Claude):
  1. **Research agent:** looks at your photos and notes, identifies the exact item (brand, model, variant, condition), then **searches the web** for comparable listings and sold prices near you.
  2. **Listing agent:** writes the title, description, category, keywords and a **price range**: suggested, quick-sale, low and high, with the reasoning and links to the comparables it used.
  You review the suggestion and click **Apply all**, **Apply text only**, or **Apply price only**.
- **Database:** SQLite (`data/app.db`). Photos are resized and stored in `data/uploads/`.

## Run it

Requires Node.js 22+.

```bash
cd sell-app
npm install
cp .env.example .env      # then edit .env
npm start
```

Open http://localhost:3000/admin, log in with `ADMIN_PASSWORD`, and click **+ New item**.

### Claude API key

Create a key at https://console.anthropic.com → API Keys and set `ANTHROPIC_API_KEY` in `.env`.
Without it, everything works except the AI button, which will show a "credentials missing" error.

## Settings (`.env`)

| Variable | What it does |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API key |
| `ADMIN_PASSWORD` | Dashboard password (if unset, a temporary one is printed at startup) |
| `SESSION_SECRET` | Random string so logins survive restarts |
| `CURRENCY` | Price currency, e.g. `USD`, `EUR`, `COP`, `MXN` |
| `LISTING_LANGUAGE` | Language for titles and descriptions, e.g. `English`, `Spanish` |
| `LOCATION_COUNTRY` / `LOCATION_CITY` / `LOCATION_REGION` | Helps the research agent find local prices (country = 2-letter code) |
| `CLAUDE_MODEL` | Defaults to `claude-opus-5-5` |
| `PORT`, `DATA_DIR` | Server port and where the database and photos live |

## How the agents work

Code: `src/agents.js`.

- Runs happen in the background. Each run is saved in the `agent_runs` table with its status (`researching`, `writing`, `done`, `failed`), the research notes, the web pages it searched, the final suggestion, and token usage. The dashboard polls for progress, so you can close the window while it works.
- The research agent uses Claude's server-side **web search** tool (up to 8 searches per run) and is told to prefer **sold** prices over asking prices and never to invent prices or URLs.
- The listing agent uses **structured outputs** (a Zod schema), so the app always gets valid JSON back.
- The research call enables **server-side refusal fallback**: if the model declines, the API retries on a fallback model in the same call.
- Add **extra instructions** per run, e.g. "it's the 256 GB version", "price to sell fast" or "write it in Spanish", then click **Run again**.

**Cost:** each run is two Claude calls plus a few web searches. Exact token usage for each run is under **Usage** in the AI panel.

## Selling on other marketplaces

**Copy listing text** in the item editor puts the title, price, condition, description and hashtags on your clipboard, ready to paste into Facebook Marketplace, eBay, MercadoLibre, Wallapop and similar sites.
You can also share a direct link to an item's store page: `/?item=<id>`.

## Project layout

```
src/server.js   Express API: auth, items, photos, agent runs, inquiries, storefront
src/agents.js   Research agent + listing agent (Claude API)
src/db.js       SQLite schema and helpers
public/         Storefront (index.html, store.js) and dashboard (admin.html, admin.js)
data/           Database and uploaded photos (created at first run, git-ignored)
```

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
