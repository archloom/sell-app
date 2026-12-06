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
| `MARKETPLACES` | Sites for marketplace versions, e.g. `ebay,wallapop` (default: all) |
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
src/server.js   Express API: auth, items, photos, agent runs, inquiries, storefront
src/chat.js     Buyer chat: tables, inquiry migration, AI reply agent (src/routes/chat.js = routes)
src/agents.js   Research agent + listing agent (Claude API)
src/db.js       SQLite schema and helpers
public/         Storefront (index.html, store.js) and dashboard (admin.html, admin.js)
data/           Database and uploaded photos (created at first run, git-ignored)
```

## Deploying

Any host that runs Node and keeps a persistent disk works (a VPS, Railway or Fly.io with a volume, Render with a disk).
Set `NODE_ENV=production` (secure cookies, needs HTTPS) and the variables above, and point `DATA_DIR` at the persistent volume.
Back up `data/` to keep your items and photos.
