// Admin API for per-marketplace listing versions. See src/marketplaces.js.
import {
  MARKETPLACES, getMarketplace, marketplaceList, versionsFor, getVersion, updateVersion,
  latestMpRun, getMpRun, startMarketplaceRun, postedByItem,
} from "../marketplaces.js";
import { db } from "../db.js";

export function register(app, { requireAdmin, getItem }) {
  // Enabled marketplaces (from the MARKETPLACES env var) with their limits.
  app.get("/api/marketplaces", requireAdmin, (req, res) => res.json(marketplaceList()));

  // { itemId: ["ebay", ...] } - used by the item grid to show where each item is posted.
  app.get("/api/marketplaces/posted", requireAdmin, (req, res) => res.json(postedByItem()));

  app.get("/api/items/:id/marketplaces", requireAdmin, (req, res) => {
    const item = getItem(req.params.id);
    if (!item) return res.status(404).json({ error: "Not found" });
    res.json({ marketplaces: marketplaceList(), versions: versionsFor(item.id), run: latestMpRun(item.id) });
  });

  // Body: { marketplaces: ["ebay", "wallapop"] } (default: all enabled). Runs in the background.
  app.post("/api/items/:id/marketplaces/generate", requireAdmin, (req, res) => {
    const item = getItem(req.params.id);
    if (!item) return res.status(404).json({ error: "Not found" });
    const running = latestMpRun(item.id);
    if (running?.status === "running") return res.status(409).json({ error: "Already generating for this item" });
    if (!item.title && !item.description && !item.seller_notes) {
      return res.status(400).json({ error: "Add a title, description or notes first (or run the AI listing assistant)" });
    }
    if (req.body?.marketplaces != null && !Array.isArray(req.body.marketplaces)) {
      return res.status(400).json({ error: "marketplaces must be a list of marketplace ids" });
    }
    const requested = req.body?.marketplaces ? req.body.marketplaces.map(String) : MARKETPLACES.map((m) => m.id);
    const ids = [...new Set(requested)].filter((id) => getMarketplace(id));
    if (!ids.length) return res.status(400).json({ error: "Select at least one marketplace" });
    const runId = startMarketplaceRun(item, ids);
    res.status(202).json(getMpRun(runId));
  });

  app.get("/api/marketplace-runs/:id", requireAdmin, (req, res) => {
    const run = getMpRun(req.params.id);
    if (!run) return res.status(404).json({ error: "Not found" });
    res.json(run);
  });

  // Edit a version. Body (all optional): { title, description, price, posted, posted_url }.
  app.patch("/api/marketplace-versions/:id", requireAdmin, (req, res) => {
    const v = getVersion(req.params.id);
    if (!v) return res.status(404).json({ error: "Not found" });
    const m = getMarketplace(v.marketplace);
    const b = req.body ?? {};
    const fields = {};
    if ("title" in b) {
      fields.title = String(b.title ?? "").trim();
      if (m && fields.title.length > m.titleLimit) {
        return res.status(400).json({ error: `Title is ${fields.title.length} characters; ${m.name} allows ${m.titleLimit}` });
      }
    }
    if ("description" in b) {
      fields.description = String(b.description ?? "");
      if (m?.descriptionLimit && fields.description.length > m.descriptionLimit) {
        return res.status(400).json({ error: `Description is too long for ${m.name} (max ${m.descriptionLimit})` });
      }
    }
    if ("price" in b) {
      const p = b.price === "" || b.price == null ? null : Number(b.price);
      if (p != null && (!Number.isFinite(p) || p < 0)) return res.status(400).json({ error: "price must be a number" });
      fields.price = p;
    }
    if ("posted_url" in b) {
      const url = String(b.posted_url ?? "").trim();
      if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: "URL must start with http:// or https://" });
      fields.posted_url = url.slice(0, 1000);
    }
    if ("posted" in b) {
      const truthy = [true, 1, "true", "1"], falsy = [false, 0, "false", "0", "", null];
      if (!truthy.includes(b.posted) && !falsy.includes(b.posted)) return res.status(400).json({ error: "posted must be true or false" });
      b.posted = truthy.includes(b.posted);
      fields.posted = b.posted ? 1 : 0;
      fields.posted_at = b.posted ? (v.posted ? v.posted_at : new Date().toISOString()) : null;
    }
    updateVersion(v.id, fields);
    res.json(getVersion(v.id));
  });

  app.delete("/api/marketplace-versions/:id", requireAdmin, (req, res) => {
    db.prepare("DELETE FROM marketplace_versions WHERE id=?").run(req.params.id);
    res.json({ ok: true });
  });
}
