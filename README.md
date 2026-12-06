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

## Project layout

```
src/server.js   Express API: auth, items, photos, agent runs, inquiries, storefront
src/agents.js   Research agent + listing agent (Claude API)
src/db.js       SQLite schema and helpers
public/         Storefront (index.html, store.js) and dashboard (admin.html, admin.js)
data/           Database and uploaded photos (created at first run, git-ignored)
```

## Deploying

Any host that runs Node and keeps a persistent disk works (a VPS, Railway or Fly.io with a volume, Render with a disk).
Set `NODE_ENV=production` (secure cookies, needs HTTPS) and the variables above, and point `DATA_DIR` at the persistent volume.
Back up `data/` to keep your items and photos.
