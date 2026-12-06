// Claude API spending: every call is priced and recorded in ai_usage, and new AI work is
// refused once the estimated total reaches AI_BUDGET_USD. The estimate uses list prices, so
// treat it as a guide and keep a spend limit in the Claude Console too.

import { db } from "./db.js";

db.exec(`
CREATE TABLE IF NOT EXISTS ai_usage (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  feature       TEXT NOT NULL,
  model         TEXT NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  web_searches  INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);`);

// US$ per million tokens [input, output]. Unknown models are priced as the most expensive
// listed one, so the estimate errs high.
const PRICES = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-sonnet-5": [2, 10],
  "claude-opus-5-5": [4, 20],
  "claude-opus-5": [5, 25],
  "claude-opus-4-8": [5, 25],
};
const FALLBACK_PRICE = [5, 25];
const WEB_SEARCH_USD = 10 / 1000;

// Cheaper models only, unless ALLOW_EXPENSIVE_MODELS=true.
export const AFFORDABLE = /^claude-(sonnet|haiku)-/;
export function checkModel(name, envVar) {
  if (!AFFORDABLE.test(name) && process.env.ALLOW_EXPENSIVE_MODELS !== "true") {
    throw new Error(`${envVar}=${name} is not a Sonnet or Haiku model. Use a cheaper model, or set ALLOW_EXPENSIVE_MODELS=true.`);
  }
  return name;
}

export function budgetUsd() {
  const v = Number(process.env.AI_BUDGET_USD ?? 150);
  return Number.isFinite(v) && v > 0 ? v : null; // 0 or invalid = no cap
}

export function costOf(model, usage = {}) {
  const [inP, outP] = PRICES[model] ?? FALLBACK_PRICE;
  const input = usage.input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const searches = usage.server_tool_use?.web_search_requests ?? 0;
  return (input * inP + cacheRead * inP * 0.1 + cacheWrite * inP * 1.25 + (usage.output_tokens ?? 0) * outP) / 1e6
    + searches * WEB_SEARCH_USD;
}

export function recordUsage(feature, model, usage = {}) {
  const cost = costOf(model, usage);
  db.prepare(`INSERT INTO ai_usage (feature, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, web_searches, cost_usd)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    feature, String(model), usage.input_tokens ?? 0, usage.output_tokens ?? 0,
    usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0,
    usage.server_tool_use?.web_search_requests ?? 0, cost,
  );
  return cost;
}

export function spentUsd() {
  return db.prepare("SELECT COALESCE(SUM(cost_usd),0) AS s FROM ai_usage").get().s;
}

export class BudgetError extends Error {
  constructor(spent, budget) {
    super(`AI budget reached: about $${spent.toFixed(2)} of $${budget.toFixed(2)} spent. Raise AI_BUDGET_USD to continue.`);
    this.status = 402;
  }
}

export function assertBudget() {
  const budget = budgetUsd();
  if (budget == null) return;
  const spent = spentUsd();
  if (spent >= budget) throw new BudgetError(spent, budget);
}

export function spendSummary() {
  const byFeature = db.prepare(`SELECT feature, model, COUNT(*) AS calls, ROUND(SUM(cost_usd),6) AS cost_usd
    FROM ai_usage GROUP BY feature, model ORDER BY cost_usd DESC`).all();
  return { budget_usd: budgetUsd(), spent_usd: Math.round(spentUsd() * 1e6) / 1e6, by_feature: byFeature };
}
