// Price tracking, AI price re-checks and sales insights.
//
//   - price_history: one row per price change (manual edit, applied AI listing, applied re-check).
//   - items.listed_at: when the item first became `listed` (used for "days listed" and "days to sell").
//   - price_checks: background re-check runs. The research agent from agents.js searches the
//     market again with extra context (current price, days listed, inquiries, offers, history),
//     then a structured-output call recommends keep / drop / raise. Prices are never changed
//     automatically: the seller applies a recommendation.
//   - Optional daily scheduler (AUTO_PRICE_CHECK=true) re-checks stale items.

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { db, addColumn, safeJson } from "./db.js";
import { runResearch, client, callClaude, MODEL, agentConfig } from "./agents.js";
import { assertBudget } from "./spend.js";

export const PRICE_CHECK_DAYS = Math.max(1, Number(process.env.PRICE_CHECK_DAYS) || 7);
export const AUTO_PRICE_CHECK = process.env.AUTO_PRICE_CHECK === "true";
const AUTO_CHECKS_PER_DAY = 10; // safety cap: each check costs API money
const PRICE_SOURCES = ["manual", "ai", "recheck", "auto"];

// ---------------------------------------------------------------- schema + backfill

db.exec(`
CREATE TABLE IF NOT EXISTS price_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  price      REAL NOT NULL,
  currency   TEXT NOT NULL DEFAULT 'USD',
  source     TEXT NOT NULL DEFAULT 'manual', -- manual | ai | recheck
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS price_checks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'queued', -- queued | researching | deciding | done | failed
  trigger     TEXT NOT NULL DEFAULT 'manual', -- manual | auto
  context     TEXT,          -- JSON snapshot of what the agent was told (price, days listed, ...)
  research    TEXT,          -- research notes (markdown)
  sources     TEXT,          -- JSON [{title,url}]
  result      TEXT,          -- JSON {recommendation,new_price,rationale,market_summary,confidence}
  error       TEXT,
  usage       TEXT,          -- JSON token usage
  applied     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_price_history_item ON price_history(item_id, id);
CREATE INDEX IF NOT EXISTS idx_price_checks_item ON price_checks(item_id, id);
`);

addColumn("items", "listed_at", "TEXT");

// Items created directly as `listed` (POST /api/items) never go through updateItem().
db.exec(`CREATE TRIGGER IF NOT EXISTS items_listed_at_on_insert AFTER INSERT ON items
  WHEN NEW.status = 'listed' AND NEW.listed_at IS NULL
  BEGIN UPDATE items SET listed_at = datetime('now') WHERE id = NEW.id; END`);

// Backfill (idempotent, so effectively once): current price of items without history,
// and listed_at for items that are already listed or reserved.
db.prepare(`
  INSERT INTO price_history (item_id, price, currency, source, created_at)
  SELECT id, price, currency, 'manual', created_at FROM items i
  WHERE price IS NOT NULL AND NOT EXISTS (SELECT 1 FROM price_history h WHERE h.item_id=i.id)
`).run();
db.prepare(`UPDATE items SET listed_at=updated_at WHERE listed_at IS NULL AND status IN ('listed','reserved')`).run();

// Checks that were running when the server stopped can never finish.
db.prepare(`UPDATE price_checks SET status='failed', error='Interrupted by server restart', finished_at=datetime('now')
  WHERE status IN ('queued','researching','deciding')`).run();

// ---------------------------------------------------------------- history helpers

const nowSql = () => db.prepare("SELECT datetime('now') AS t").get().t;

// Called from updateItem() in server.js BEFORE the UPDATE runs. Records a price change and
// sets listed_at (by adding it to `fields`) when the item first becomes listed.
export function trackItemUpdate(id, fields, source = "manual") {
  if (!fields || !Object.keys(fields).length) return;
  const old = db.prepare("SELECT id, price, currency, status, listed_at, created_at FROM items WHERE id=?").get(id);
  if (!old) return;

  if (fields.status === "listed" && !old.listed_at && !("listed_at" in fields)) fields.listed_at = nowSql();

  if ("price" in fields && fields.price != null && Number(fields.price) !== old.price) {
    const insert = db.prepare("INSERT INTO price_history (item_id, price, currency, source, created_at) VALUES (?, ?, ?, ?, ?)");
    // Items created with a price never went through updateItem: keep their starting price.
    const hasHistory = db.prepare("SELECT 1 FROM price_history WHERE item_id=? LIMIT 1").get(id);
    if (!hasHistory && old.price != null) insert.run(id, old.price, old.currency, "manual", old.created_at);
    insert.run(id, Number(fields.price), fields.currency || old.currency,
      PRICE_SOURCES.includes(source) ? source : "manual", nowSql());
  }
}

export function priceHistory(itemId) {
  const rows = db.prepare("SELECT price, currency, source, created_at FROM price_history WHERE item_id=? ORDER BY created_at, id").all(itemId);
  if (!rows.length) {
    // Item created with a price after the backfill ran: show its current price as the start.
    const item = db.prepare("SELECT price, currency, created_at FROM items WHERE id=?").get(itemId);
    if (item?.price != null) rows.push({ price: item.price, currency: item.currency, source: "manual", created_at: item.created_at });
  }
  return rows;
}

export function hydrateCheck(row) {
  if (!row) return null;
  return {
    ...row,
    context: safeJson(row.context, null),
    sources: safeJson(row.sources, []),
    result: safeJson(row.result, null),
    usage: safeJson(row.usage, null),
    applied: !!row.applied,
  };
}

export const latestCheck = (itemId) =>
  hydrateCheck(db.prepare("SELECT * FROM price_checks WHERE item_id=? ORDER BY id DESC LIMIT 1").get(itemId));

// Days since the item was listed (listed_at, falling back to updated_at for old rows).
const LISTED_SINCE = "COALESCE(i.listed_at, i.updated_at)";

export function itemPricingStats(itemId) {
  return db.prepare(`
    SELECT CAST(julianday('now') - julianday(${LISTED_SINCE}) AS INTEGER) AS days_listed,
      (SELECT COUNT(*) FROM inquiries q WHERE q.item_id=i.id) AS inquiries,
      (SELECT COUNT(*) FROM inquiries q WHERE q.item_id=i.id AND q.offer IS NOT NULL) AS offers,
      (SELECT MAX(offer) FROM inquiries q WHERE q.item_id=i.id) AS best_offer
    FROM items i WHERE i.id=?`).get(itemId);
}

export function staleItems() {
  return db.prepare(`
    SELECT i.id, i.title, i.seller_notes, i.price, i.currency, i.status, i.category,
      ${LISTED_SINCE} AS listed_since,
      CAST(julianday('now') - julianday(${LISTED_SINCE}) AS INTEGER) AS days_listed,
      (SELECT COUNT(*) FROM inquiries q WHERE q.item_id=i.id) AS inquiries,
      (SELECT COUNT(*) FROM inquiries q WHERE q.item_id=i.id AND q.offer IS NOT NULL) AS offers
    FROM items i
    WHERE i.status IN ('listed','reserved')
      AND julianday('now') - julianday(${LISTED_SINCE}) > ?
    ORDER BY days_listed DESC`).all(PRICE_CHECK_DAYS)
    .map((r) => ({ ...r, latest_check: latestCheck(r.id) }));
}

// ---------------------------------------------------------------- insights

export function insights() {
  const sold = db.prepare(`
    SELECT i.id, i.category, i.price, i.sold_price, i.sold_at, i.currency,
      COALESCE(i.sold_price, i.price) AS revenue,
      julianday(i.sold_at) - julianday(COALESCE(i.listed_at, i.created_at)) AS days_to_sell,
      -- No history row means the price never changed since creation: first price = price.
      COALESCE((SELECT h.price FROM price_history h WHERE h.item_id=i.id ORDER BY h.created_at, h.id LIMIT 1), i.price) AS first_price
    FROM items i WHERE i.status='sold' AND i.sold_at IS NOT NULL`).all();

  // Revenue by month: from the first sale (at most 12 months back, at least 6) to this month.
  const now = new Date();
  const monthKey = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const firstSale = sold.reduce((m, r) => (r.sold_at < m ? r.sold_at : m), monthKey(now));
  const [fy, fm] = firstSale.slice(0, 7).split("-").map(Number);
  const span = (now.getUTCFullYear() - fy) * 12 + (now.getUTCMonth() + 1 - fm) + 1;
  const nMonths = Math.min(12, Math.max(6, span));
  const months = [];
  for (let k = nMonths - 1; k >= 0; k--) {
    const key = monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1)));
    months.push({ month: key, revenue: 0, count: 0 });
  }
  const byMonth = new Map(months.map((m) => [m.month, m]));
  for (const r of sold) {
    const m = byMonth.get(String(r.sold_at).slice(0, 7));
    if (m) { m.revenue += r.revenue ?? 0; m.count++; }
  }

  const withDays = sold.filter((r) => r.days_to_sell != null && r.days_to_sell >= 0);
  const avgDaysToSell = withDays.length ? withDays.reduce((s, r) => s + r.days_to_sell, 0) / withDays.length : null;

  // Sold price vs. asking price (weighted: total sold / total asking), for sales with both prices.
  const priced = sold.filter((r) => r.sold_price != null && r.price > 0);
  const ratio = (key) => {
    const rows = priced.filter((r) => r[key] > 0);
    const asked = rows.reduce((s, r) => s + r[key], 0);
    return rows.length ? { ratio: rows.reduce((s, r) => s + r.sold_price, 0) / asked, n: rows.length } : { ratio: null, n: 0 };
  };

  const cats = new Map();
  for (const r of sold) {
    const c = r.category?.trim() || "Uncategorized";
    const e = cats.get(c) || { category: c, count: 0, revenue: 0 };
    e.count++; e.revenue += r.revenue ?? 0;
    cats.set(c, e);
  }
  let byCategory = [...cats.values()].sort((a, b) => b.revenue - a.revenue);
  if (byCategory.length > 8) {
    const rest = byCategory.slice(7);
    byCategory = [...byCategory.slice(0, 7), {
      category: `Other (${rest.length})`, count: rest.reduce((s, r) => s + r.count, 0), revenue: rest.reduce((s, r) => s + r.revenue, 0),
    }];
  }

  const listed = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(price),0) v FROM items WHERE status IN ('listed','reserved')").get();

  return {
    currency: agentConfig.currency,
    price_check_days: PRICE_CHECK_DAYS,
    auto_price_check: AUTO_PRICE_CHECK,
    sold_count: sold.length,
    revenue_total: sold.reduce((s, r) => s + (r.revenue ?? 0), 0),
    revenue_by_month: months,
    avg_days_to_sell: avgDaysToSell,
    days_to_sell_n: withDays.length,
    sold_vs_asking: ratio("price"),            // vs. the asking price at the time of sale
    sold_vs_first_asking: ratio("first_price"), // vs. the first recorded asking price
    sales_by_category: byCategory,
    listed_value: listed.v,
    listed_count: listed.n,
    stale: staleItems(),
  };
}

// ---------------------------------------------------------------- re-check agent

const PriceCheckSchema = z.object({
  recommendation: z.enum(["keep", "drop", "raise"]),
  new_price: z.number().nullable().describe("Recommended new asking price as a plain number; null when recommending keep"),
  rationale: z.string().describe("Why, in 2-5 sentences, citing the market evidence and the item's selling history"),
  market_summary: z.string().describe("Short summary of current comparable listings and sold prices"),
  confidence: z.enum(["low", "medium", "high"]),
});

const DECIDE_SYSTEM = `You help a private person decide whether to change the asking price of a used item that is listed for sale.

You get fresh market research notes plus the item's selling history: current price, days listed, number of buyer messages and offers, and past price changes.

Decide:
- "keep" when the price is in line with the market and the item has not been listed long, or interest is healthy. Set new_price to null.
- "drop" when comparables are cheaper, or the item has been listed a long time with little interest or only low offers. Suggest a realistic price that should sell within about two weeks.
- "raise" only when there is clear evidence the item is underpriced (cheaper than sold comparables, many messages quickly).

Rules:
- Prices are in ${agentConfig.currency}, plain numbers. Base the price ONLY on the research notes and the history given; never invent comparables.
- Real offers from buyers are strong evidence of what the item is worth to buyers right now.
- Avoid tiny changes (under ~5%) unless the evidence is strong; avoid repeated drops in quick succession.
- If the evidence is weak, set confidence to "low" and say why.
- Write every explanation for the seller in ${agentConfig.language}.`;

function checkContext(item) {
  const s = itemPricingStats(item.id);
  const history = priceHistory(item.id).map((h) => ({ date: h.created_at.slice(0, 10), price: h.price, source: h.source }));
  const offers = db.prepare("SELECT offer, created_at FROM inquiries WHERE item_id=? AND offer IS NOT NULL ORDER BY id").all(item.id)
    .map((o) => ({ offer: o.offer, date: o.created_at.slice(0, 10) }));
  return {
    current_price: item.price, currency: item.currency, status: item.status,
    days_listed: s.days_listed, inquiries: s.inquiries, offers, price_history: history,
  };
}

function contextText(c) {
  return `<selling_history>
Current asking price: ${c.current_price ?? "not set"} ${c.currency}
Status: ${c.status}; listed for ${c.days_listed ?? "?"} days
Buyer messages so far: ${c.inquiries}
Offers: ${c.offers.length ? c.offers.map((o) => `${o.offer} (${o.date})`).join(", ") : "none"}
Price history: ${c.price_history.length ? c.price_history.map((h) => `${h.date}: ${h.price} (${h.source})`).join("; ") : "none"}
</selling_history>`;
}

async function decide(item, context, research) {
  // messages.create + manual parse (not messages.parse): parse() throws a JSON error on a
  // refusal or truncated response before stop_reason can be checked.
  const format = zodOutputFormat(PriceCheckSchema);
  const response = await callClaude("price_check", {
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: "medium", format },
    system: DECIDE_SYSTEM,
    messages: [{
      role: "user",
      content: `Item: ${item.title || item.seller_notes || "untitled"}${item.brand ? ` (${item.brand} ${item.model})` : ""}, condition: ${item.condition}

${contextText(context)}

<research_notes>
${research.notes}
</research_notes>

Should the seller keep, drop or raise the price?`,
    }],
  });
  if (response.stop_reason === "refusal") {
    throw new Error(`Price agent declined: ${response.stop_details?.explanation ?? "no reason given"}`);
  }
  const text = response.content.find((b) => b.type === "text")?.text;
  let result;
  try {
    if (!text) throw new Error("empty response");
    result = format.parse(text);
  } catch {
    throw new Error(`Price agent returned no valid recommendation (stop_reason: ${response.stop_reason})`);
  }
  return {
    result,
    usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
  };
}

const setCheck = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE price_checks SET ${keys.map((k) => `${k}=@${k}`).join(", ")} WHERE id=@id`).run({ ...fields, id });
};

export const runningCheck = (itemId) =>
  db.prepare("SELECT id FROM price_checks WHERE item_id=? AND status IN ('queued','researching','deciding') ORDER BY id DESC LIMIT 1").get(itemId);

// Creates the check row and runs it in the background. Returns { id, promise }.
export function startPriceCheck(itemId, trigger = "manual") {
  const { lastInsertRowid } = db.prepare("INSERT INTO price_checks (item_id, trigger) VALUES (?, ?)").run(itemId, trigger);
  const id = Number(lastInsertRowid);
  const promise = processCheck(id).catch((err) => console.error(`[price check ${id}]`, err));
  return { id, promise };
}

async function processCheck(id) {
  const check = db.prepare("SELECT * FROM price_checks WHERE id=?").get(id);
  const item = db.prepare("SELECT * FROM items WHERE id=?").get(check.item_id);
  try {
    const context = checkContext(item);
    setCheck(id, { status: "researching", context: JSON.stringify(context) });
    const research = await runResearch(item, "",
      `This is a PRICE RE-CHECK for an item that is already listed. Focus on current comparable listings and recent sold prices.\n${contextText(context)}`);
    setCheck(id, { status: "deciding", research: research.notes, sources: JSON.stringify(research.sources) });

    const { result, usage } = await decide(item, context, research);
    setCheck(id, {
      status: "done",
      result: JSON.stringify(result),
      usage: JSON.stringify({ model: MODEL, research: research.usage, decision: usage }),
      finished_at: new Date().toISOString(),
    });
  } catch (err) {
    let message = err?.message || String(err);
    if (err instanceof Anthropic.AuthenticationError) {
      message = "Claude API credentials are missing or invalid. Set ANTHROPIC_API_KEY in your .env file.";
    } else if (err instanceof Anthropic.RateLimitError) {
      message = "Rate limited by the Claude API - try again in a minute.";
    } else if (err instanceof Anthropic.APIError) {
      message = `Claude API error ${err.status ?? ""}: ${err.message}`;
    } else if (/credentials|apiKey|authToken/i.test(message)) {
      message = "Claude API credentials are missing. Set ANTHROPIC_API_KEY in your .env file.";
    }
    setCheck(id, { status: "failed", error: message, finished_at: new Date().toISOString() });
  }
}

// ---------------------------------------------------------------- scheduler (opt-in)

// Stale items with no re-check (of any outcome) in the last PRICE_CHECK_DAYS days, limited to
// what is left of the daily cap (runs after a restart count against the same 24 hours).
function itemsDueForCheck() {
  const autoToday = db.prepare(
    "SELECT COUNT(*) AS n FROM price_checks WHERE trigger='auto' AND julianday('now') - julianday(created_at) < 1"
  ).get().n;
  return staleItems().filter((s) => !db.prepare(
    `SELECT 1 FROM price_checks WHERE item_id=? AND julianday('now') - julianday(created_at) < ? LIMIT 1`
  ).get(s.id, PRICE_CHECK_DAYS)).slice(0, Math.max(0, AUTO_CHECKS_PER_DAY - autoToday));
}

export async function runScheduledChecks() {
  try { assertBudget(); } catch (err) { console.warn(`[price checks] skipped: ${err.message}`); return; }
  const due = itemsDueForCheck();
  if (due.length) console.log(`[price checks] re-checking ${due.length} stale item(s)`);
  for (const s of due) await startPriceCheck(s.id, "auto").promise; // one at a time
}

let schedulerStarted = false;
export function startScheduler() {
  if (!AUTO_PRICE_CHECK || schedulerStarted) return;
  schedulerStarted = true;
  const run = () => runScheduledChecks().catch((err) => console.error("[price checks]", err));
  setTimeout(run, 60 * 1000);                // shortly after startup
  setInterval(run, 24 * 3600 * 1000);        // then once a day
  console.log(`Auto price checks: on (daily, stale after ${PRICE_CHECK_DAYS} days, max ${AUTO_CHECKS_PER_DAY}/day)`);
}
