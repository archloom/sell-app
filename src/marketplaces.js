// Per-marketplace listing versions.
//
// The listing agent (src/agents.js) writes one generic listing. Each site has its own title
// limit and style, so this module:
//   1. defines the supported marketplaces (MARKETPLACES below; add an entry to support a new site),
//   2. stores one version per item and marketplace (marketplace_versions table),
//   3. runs an agent that writes the versions for several marketplaces in ONE structured-output
//      call, and enforces the title/description limits in code afterwards.

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { db, safeJson } from "./db.js";
import { LIGHT_MODEL as MODEL, callClaude, agentConfig } from "./agents.js";

// ---------------------------------------------------------------- config
//
// Fields:
//   id               stable id, used in the DB and in the MARKETPLACES env var
//   name             display name
//   short            short label for badges
//   titleLimit       max title length in characters (enforced in code after the AI call)
//   descriptionLimit optional max description length (null = no practical limit)
//   language         optional language override (null = LISTING_LANGUAGE)
//   hashtags         whether hashtags / tags are welcome on this site
//   style            guidance passed to the AI
//
// Limits checked with a web search in Dec 2026; the ones marked UNVERIFIED could not be
// confirmed from an official source. Adjust them if the site's form says otherwise.
export const ALL_MARKETPLACES = [
  {
    id: "facebook",
    name: "Facebook Marketplace",
    short: "Facebook",
    // UNVERIFIED: no official figure found; 100 is the commonly reported limit.
    titleLimit: 100,
    descriptionLimit: null,
    language: null,
    // UNVERIFIED: Facebook offers optional "product tags"; hashtags in text are harmless.
    hashtags: true,
    style:
      "Local, casual buyer-to-buyer tone. Short title with the item name, brand/model and one key spec. " +
      "Description: friendly and brief, short lines, condition up front, mention pickup area / meeting in a public place. " +
      "Buyers scroll on phones: put the most important facts in the first two lines.",
  },
  {
    id: "ebay",
    name: "eBay",
    short: "eBay",
    // Verified: eBay developer docs list the listing title max length as 80 characters.
    titleLimit: 80,
    descriptionLimit: null,
    language: null,
    hashtags: false,
    style:
      "Search-driven: pack the title with searchable keywords in this order: brand, model/part number, key specs " +
      "(size, capacity, color), condition word. No punctuation spam, no words like 'L@@K' or 'WOW'. " +
      "Description: structured and factual, specs as a short list, precise condition notes (every defect), " +
      "what is included and what is NOT included, shipping/returns placeholder. No hashtags.",
  },
  {
    id: "mercadolibre",
    name: "MercadoLibre",
    short: "MercadoLibre",
    // Verified (official MercadoLibre seller tips): 60 characters max; the API can set a different
    // max_title_length per category.
    titleLimit: 60,
    descriptionLimit: null,
    // Spanish for the Spanish-speaking sites. Change to "Portuguese" for Mercado Livre Brazil.
    language: "Spanish",
    hashtags: false,
    style:
      "Title formula: product + brand + model + key specs. MercadoLibre rules: the title must NOT contain the condition " +
      "(used/new), price, shipping, promotions, contact details or symbols. " +
      "Description: plain text only (no HTML, no links, no phone/email, no external references), " +
      "clear sections: características, estado, qué incluye, envío/retiro.",
  },
  {
    id: "wallapop",
    name: "Wallapop",
    short: "Wallapop",
    // UNVERIFIED: no official figure found; 50 is a conservative default.
    titleLimit: 50,
    // UNVERIFIED: conservative default for the description box.
    descriptionLimit: 640,
    // Spanish for Wallapop Spain. Change to "Italian"/"Portuguese" for Wallapop Italy/Portugal.
    language: "Spanish",
    hashtags: true,
    style:
      "Short, direct title (item + brand + model). Casual, honest description in short lines: estado, uso, " +
      "qué incluye, motivo de venta if the seller gave one, envío disponible o entrega en mano. " +
      "Wallapop supports a few relevant hashtags at the end of the description.",
  },
];

function enabledIds() {
  const raw = (process.env.MARKETPLACES || "").trim();
  if (!raw) return ALL_MARKETPLACES.map((m) => m.id);
  const wanted = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = wanted.filter((id) => !ALL_MARKETPLACES.some((m) => m.id === id));
  if (unknown.length) console.warn(`MARKETPLACES: unknown id(s) ignored: ${unknown.join(", ")}`);
  return wanted.filter((id) => ALL_MARKETPLACES.some((m) => m.id === id));
}

const ENABLED = enabledIds();
export const MARKETPLACES = ALL_MARKETPLACES.filter((m) => ENABLED.includes(m.id));
export const getMarketplace = (id) => MARKETPLACES.find((m) => m.id === id);
export const marketplaceLanguage = (m) => m.language || agentConfig.language;

// Public shape for the UI.
export function marketplaceList() {
  return MARKETPLACES.map((m) => ({
    id: m.id, name: m.name, short: m.short || m.name, titleLimit: m.titleLimit, descriptionLimit: m.descriptionLimit,
    language: marketplaceLanguage(m), hashtags: m.hashtags,
  }));
}

// ---------------------------------------------------------------- tables

db.exec(`
CREATE TABLE IF NOT EXISTS marketplace_versions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  marketplace TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  price       REAL,
  extra       TEXT NOT NULL DEFAULT '{}',  -- JSON {hashtags, category_suggestion, notes}
  posted      INTEGER NOT NULL DEFAULT 0,
  posted_url  TEXT NOT NULL DEFAULT '',
  posted_at   TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (item_id, marketplace)
);

-- One row per "generate" click, polled by the UI (same pattern as agent_runs).
CREATE TABLE IF NOT EXISTS marketplace_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id      INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  marketplaces TEXT NOT NULL,                  -- JSON ["ebay", ...]
  status       TEXT NOT NULL DEFAULT 'running', -- running | done | failed
  error        TEXT,
  usage        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_mp_runs_item ON marketplace_runs(item_id, id);
`);

db.prepare(
  `UPDATE marketplace_runs SET status='failed', error='Interrupted by server restart', finished_at=datetime('now')
   WHERE status='running'`
).run();

export function hydrateVersion(row) {
  if (!row) return null;
  return { ...row, extra: safeJson(row.extra, {}), posted: !!row.posted };
}

export function hydrateMpRun(row) {
  if (!row) return null;
  return { ...row, marketplaces: safeJson(row.marketplaces, []), usage: safeJson(row.usage, null) };
}

export const versionsFor = (itemId) =>
  db.prepare("SELECT * FROM marketplace_versions WHERE item_id=? ORDER BY id").all(itemId).map(hydrateVersion);

export const getVersion = (id) => hydrateVersion(db.prepare("SELECT * FROM marketplace_versions WHERE id=?").get(id));

export const latestMpRun = (itemId) =>
  hydrateMpRun(db.prepare("SELECT * FROM marketplace_runs WHERE item_id=? ORDER BY id DESC LIMIT 1").get(itemId));

export const getMpRun = (id) => hydrateMpRun(db.prepare("SELECT * FROM marketplace_runs WHERE id=?").get(id));

// { itemId: ["ebay", ...] } for every item with at least one posted version.
export function postedByItem() {
  const out = {};
  for (const r of db.prepare("SELECT item_id, marketplace FROM marketplace_versions WHERE posted=1 ORDER BY id").all()) {
    (out[r.item_id] ||= []).push(r.marketplace);
  }
  return out;
}

export function updateVersion(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  db.prepare(`UPDATE marketplace_versions SET ${keys.map((k) => `${k}=@${k}`).join(", ")}, updated_at=datetime('now') WHERE id=@id`)
    .run({ ...fields, id });
}

// ---------------------------------------------------------------- limits

// Cut text to `limit` characters at a word boundary when possible. Lengths are counted in
// UTF-16 code units (like a browser's maxlength), which is never less than the visible count.
export function truncate(text, limit) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!limit || s.length <= limit) return s;
  let cut = s.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  if (space >= limit * 0.6) cut = cut.slice(0, space);
  // Do not leave half a surrogate pair or a dangling separator.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.replace(/[\s,;:\-–—|/]+$/, "");
}

function truncateDescription(text, limit) {
  const s = String(text ?? "").trim();
  if (!limit || s.length <= limit) return s;
  let cut = s.slice(0, limit);
  const br = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(". "));
  if (br >= limit * 0.6) cut = cut.slice(0, br + 1);
  else {
    // No sentence or line break near the end: do not cut in the middle of a word.
    const space = cut.search(/\s\S*$/);
    if (/\S/.test(s[limit] ?? " ") && space >= limit * 0.6) cut = cut.slice(0, space);
  }
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trim();
}

// ---------------------------------------------------------------- agent

function versionsSchema(ids) {
  return z.object({
    versions: z.array(
      z.object({
        marketplace: z.enum(ids),
        title: z.string().describe("Listing title for this marketplace, within its character limit"),
        description: z.string().describe("Plain text description with line breaks, following this marketplace's style"),
        hashtags: z.array(z.string()).describe("Hashtags without '#', only if this marketplace welcomes them, else empty"),
        category_suggestion: z.string().describe("Best matching category on this marketplace, empty if unsure"),
        notes: z.string().describe("Short tips for the seller when posting on this marketplace, empty if none"),
      })
    ).describe("Exactly one entry per requested marketplace"),
  });
}

function marketplaceBrief(m) {
  return `<marketplace id="${m.id}">
Name: ${m.name}
Title limit: ${m.titleLimit} characters (hard limit, count spaces)
${m.descriptionLimit ? `Description limit: ${m.descriptionLimit} characters (hard limit)\n` : ""}Language: ${marketplaceLanguage(m)}
Hashtags welcome: ${m.hashtags ? "yes (3-8 relevant ones)" : "no (return an empty list)"}
Style: ${m.style}
</marketplace>`;
}

const SYSTEM = `You adapt listings for a private person selling their own used items on several online marketplaces.

For each requested marketplace, write a version tailored to that site's title limit, language and style.

Rules:
- Stay within each title limit (count every character including spaces). Put the most searchable words first.
- Write each version in that marketplace's language. Write the notes for the seller in ${agentConfig.language}.
- Be honest and specific: mention defects the item details or research notes show. Never claim anything not supported by them (e.g. "original box", "warranty", "barely used") unless stated.
- Use only facts from the item details and research notes. Do not invent specs, model numbers or accessories.
- No emoji spam, no ALL CAPS, no invented warranty, no prices in titles.
- Plain text only, no markdown or HTML.
- Use a placeholder like "Pickup or shipping available - message me" (translated) for logistics; never invent an address or phone number.`;

function itemDetails(item, currency) {
  const keywords = Array.isArray(item.keywords) ? item.keywords : safeJson(item.keywords, []);
  return [
    item.title && `Title: ${item.title}`,
    item.brand && `Brand: ${item.brand}`,
    item.model && `Model: ${item.model}`,
    item.category && `Category: ${item.category}`,
    item.condition && `Condition: ${item.condition}`,
    item.price != null && `Asking price: ${item.price} ${item.currency || currency}`,
    keywords.length && `Keywords: ${keywords.join(", ")}`,
    item.description && `Current description:\n${item.description}`,
    item.seller_notes && `Seller notes (private, facts only): ${item.seller_notes}`,
  ].filter(Boolean).join("\n");
}

const latestResearch = (itemId) =>
  db.prepare(
    "SELECT research FROM agent_runs WHERE item_id=? AND status='done' AND research IS NOT NULL ORDER BY id DESC LIMIT 1"
  ).get(itemId)?.research || null;

export async function writeVersions(item, ids) {
  const markets = ids.map(getMarketplace).filter(Boolean);
  if (!markets.length) throw new Error("No valid marketplaces selected");
  const research = latestResearch(item.id);

  // messages.create + parse after the stop_reason check: a refusal (or a max_tokens cut) can come
  // with partial text that does not match the schema, and messages.parse would throw on it first.
  const format = zodOutputFormat(versionsSchema(markets.map((m) => m.id)));
  const response = await callClaude("marketplaces", {
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: "medium", format },
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: `<item>
${itemDetails(item, agentConfig.currency) || "(No details yet.)"}
</item>

${research ? `<research_notes>\n${research}\n</research_notes>\n\n` : ""}Write one version for each of these marketplaces:

${markets.map(marketplaceBrief).join("\n\n")}`,
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    throw new Error(`Marketplace agent declined: ${response.stop_details?.explanation ?? "no reason given"}`);
  }
  const text = response.content.find((b) => b.type === "text")?.text;
  if (!text) {
    throw new Error(`Marketplace agent returned no valid output (stop_reason: ${response.stop_reason})`);
  }
  let parsed;
  try { parsed = format.parse(text); }
  catch (err) {
    throw new Error(`Marketplace agent returned no valid output (stop_reason: ${response.stop_reason}): ${err.message}`);
  }

  // Never trust the model with limits: enforce them here.
  const out = [];
  for (const m of markets) {
    const v = parsed.versions.find((x) => x.marketplace === m.id);
    if (!v) continue;
    const hashtags = m.hashtags
      ? [...new Set(v.hashtags.map((h) => h.replace(/^#+/, "").replace(/\s+/g, "")).filter(Boolean))].slice(0, 10)
      : [];
    let description = String(v.description || "").trim();
    if (m.descriptionLimit && hashtags.length) {
      // Hashtags are appended on copy, so leave room for them.
      const tagText = "\n\n" + hashtags.map((h) => "#" + h).join(" ");
      description = truncateDescription(description, Math.max(0, m.descriptionLimit - tagText.length));
    } else {
      description = truncateDescription(description, m.descriptionLimit);
    }
    out.push({
      marketplace: m.id,
      title: truncate(v.title, m.titleLimit),
      description,
      extra: { hashtags, category_suggestion: v.category_suggestion || "", notes: v.notes || "" },
    });
  }
  return {
    versions: out,
    usage: { model: MODEL, input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
  };
}

// Save (insert or update) generated versions. Keeps posted / posted_url of existing rows.
function saveVersions(item, versions) {
  const upsert = db.prepare(`
    INSERT INTO marketplace_versions (item_id, marketplace, title, description, price, extra)
    VALUES (@item_id, @marketplace, @title, @description, @price, @extra)
    ON CONFLICT (item_id, marketplace) DO UPDATE SET
      title=excluded.title, description=excluded.description,
      price=COALESCE(marketplace_versions.price, excluded.price),
      extra=excluded.extra, updated_at=datetime('now')`);
  db.transaction(() => {
    for (const v of versions) {
      upsert.run({ item_id: item.id, marketplace: v.marketplace, title: v.title, description: v.description,
        price: item.price ?? null, extra: JSON.stringify(v.extra) });
    }
  })();
}

const setRun = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE marketplace_runs SET ${keys.map((k) => `${k}=@${k}`).join(", ")} WHERE id=@id`).run({ ...fields, id });
};

export function friendlyError(err) {
  let message = err?.message || String(err);
  if (err instanceof Anthropic.AuthenticationError) {
    message = "Claude API credentials are missing or invalid. Set ANTHROPIC_API_KEY in your .env file.";
  } else if (err instanceof Anthropic.RateLimitError) {
    message = "Rate limited by the Claude API - try again in a minute.";
  } else if (err instanceof Anthropic.APIError) {
    message = `Claude API error${err.status ? ` ${err.status}` : ""}: ${err.message}`;
  } else if (/credentials|apiKey|authToken/i.test(message)) {
    message = "Claude API credentials are missing. Set ANTHROPIC_API_KEY in your .env file.";
  }
  // SDK parse errors include the full validation dump; keep the UI message short.
  return message.length > 300 ? message.split("\n")[0].slice(0, 300) + "…" : message;
}

// Start a background run; the UI polls GET /api/marketplace-runs/:id.
export function startMarketplaceRun(item, ids) {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO marketplace_runs (item_id, marketplaces) VALUES (?, ?)")
    .run(item.id, JSON.stringify(ids));
  const runId = Number(lastInsertRowid);
  (async () => {
    try {
      const { versions, usage } = await writeVersions(item, ids);
      saveVersions(item, versions);
      setRun(runId, { status: "done", usage: JSON.stringify(usage), finished_at: new Date().toISOString() });
    } catch (err) {
      console.error(`[marketplace run ${runId}]`, err?.message || err);
      setRun(runId, { status: "failed", error: friendlyError(err), finished_at: new Date().toISOString() });
    }
  })();
  return runId;
}
