// Routes for price history, AI price re-checks and the Insights tab.
import { db } from "../db.js";
import { MAX_PRICE } from "../agents.js";
import {
  priceHistory, itemPricingStats, hydrateCheck, staleItems, insights,
  startPriceCheck, runningCheck, startScheduler, PRICE_CHECK_DAYS, AUTO_PRICE_CHECK,
} from "../pricing.js";

const getCheck = (id) => hydrateCheck(db.prepare("SELECT * FROM price_checks WHERE id=?").get(id));

export function register(app, ctx) {
  const { requireAdmin, getItem, updateItem } = ctx;

  // Everything the editor panel needs: history, latest checks, days listed, interest.
  app.get("/api/items/:id/pricing", requireAdmin, (req, res) => {
    const item = getItem(req.params.id);
    if (!item) return res.status(404).json({ error: "Not found" });
    const stats = itemPricingStats(item.id);
    const checks = db.prepare("SELECT * FROM price_checks WHERE item_id=? ORDER BY id DESC LIMIT 5").all(item.id).map(hydrateCheck);
    res.json({
      history: priceHistory(item.id),
      checks,
      ...stats,
      listed_at: item.listed_at,
      stale: ["listed", "reserved"].includes(item.status) && stats.days_listed >= PRICE_CHECK_DAYS, // days_listed is whole days; same rule as staleItems()
      price_check_days: PRICE_CHECK_DAYS,
    });
  });

  app.post("/api/items/:id/price-check", requireAdmin, (req, res) => {
    const item = getItem(req.params.id);
    if (!item) return res.status(404).json({ error: "Not found" });
    if (["sold", "archived"].includes(item.status)) return res.status(400).json({ error: `This item is ${item.status}` });
    const running = runningCheck(item.id);
    if (running) return res.status(202).json(getCheck(running.id));
    const { id } = startPriceCheck(item.id, "manual");
    res.status(202).json(getCheck(id));
  });

  app.get("/api/price-checks/:id", requireAdmin, (req, res) => {
    const check = getCheck(req.params.id);
    if (!check) return res.status(404).json({ error: "Not found" });
    res.json(check);
  });

  // Apply a recommendation. Optional body.price overrides the suggested price.
  app.post("/api/price-checks/:id/apply", requireAdmin, (req, res) => {
    const check = getCheck(req.params.id);
    if (!check?.result) return res.status(400).json({ error: "This check has no result to apply" });
    const price = req.body?.price != null && req.body.price !== "" ? Number(req.body.price) : check.result.new_price;
    if (price == null || !Number.isFinite(price) || price < 0 || price > MAX_PRICE) {
      return res.status(400).json({ error: "This recommendation has no new price to apply" });
    }
    if (!getItem(check.item_id)) return res.status(404).json({ error: "Item not found" });
    updateItem(check.item_id, { price }, "recheck");
    db.prepare("UPDATE price_checks SET applied=1 WHERE id=?").run(check.id);
    res.json(getItem(check.item_id));
  });

  app.get("/api/pricing/stale", requireAdmin, (req, res) => {
    res.json({ price_check_days: PRICE_CHECK_DAYS, auto_price_check: AUTO_PRICE_CHECK, items: staleItems() });
  });

  app.get("/api/insights", requireAdmin, (req, res) => res.json(insights()));

  startScheduler();
}
