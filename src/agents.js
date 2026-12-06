// AI agents that turn photos + a few notes into a ready-to-publish listing.
//
// Pipeline (run in the background, progress saved to the agent_runs table):
//   1. Research agent  - looks at the photos, identifies the exact item, and uses
//                        Claude's server-side web search to find comparable listings
//                        and sold prices.
//   2. Listing agent   - turns the research into a structured listing (title,
//                        description, condition, keywords, price range) using
//                        structured outputs, so the app always gets valid JSON.

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import fs from "node:fs";
import path from "node:path";
import { db, UPLOAD_DIR, photosFor, safeJson, CONDITIONS, addColumn } from "./db.js";
import { assertBudget, recordUsage, checkModel } from "./spend.js";

// Sonnet for the work that needs judgment and web research (identifying the item, the
// listing, price checks); Haiku, about 20x cheaper, for rewrites and chat reply drafts.
export const MODEL = checkModel(process.env.CLAUDE_MODEL || "claude-sonnet-5-5", "CLAUDE_MODEL");
export const LIGHT_MODEL = checkModel(process.env.CLAUDE_LIGHT_MODEL || "claude-haiku-5-5", "CLAUDE_LIGHT_MODEL");
const CURRENCY = process.env.CURRENCY || "USD";
const LANGUAGE = process.env.LISTING_LANGUAGE || "English";
const MAX_PHOTOS_TO_AI = 6;

// auto=1: "autopilot" run (auto=2 also replaces what an earlier run wrote: the seller answered the AI's questions). When it finishes, the listing is copied onto the item and the
// marketplace versions are written, with no further clicks (see runHooks.done in server.js).
addColumn("agent_runs", "auto", "INTEGER NOT NULL DEFAULT 0");

let _client;
export function client() {
  // Created lazily so the web app still starts when no credentials are set yet.
  // Uses ANTHROPIC_API_KEY, or else an environment variable named `key`; with neither, the SDK
  // falls back to an `ant auth login` profile.
  if (!_client) _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY || process.env.key || undefined });
  return _client;
}

// Every Claude call goes through here: refuse new work once the AI budget is spent, and
// record what each call cost. Requests with `betas` go to the beta endpoint.
export async function callClaude(feature, params) {
  assertBudget();
  const response = params.betas ? await client().beta.messages.create(params) : await client().messages.create(params);
  recordUsage(feature, response.model || params.model, response.usage);
  return response;
}

function locationText() {
  const parts = [process.env.LOCATION_CITY, process.env.LOCATION_REGION, process.env.LOCATION_COUNTRY].filter(Boolean);
  return parts.length ? parts.join(", ") : "not specified";
}

function userLocation() {
  if (!/^[A-Za-z]{2}$/.test(process.env.LOCATION_COUNTRY || "")) return undefined; // web search only takes a 2-letter code
  return {
    type: "approximate",
    country: process.env.LOCATION_COUNTRY.toUpperCase(), // 2-letter code, e.g. "US", "CO", "MX"
    ...(process.env.LOCATION_CITY && { city: process.env.LOCATION_CITY }),
    ...(process.env.LOCATION_REGION && { region: process.env.LOCATION_REGION }),
  };
}

function imageBlocks(itemId) {
  return photosFor(itemId)
    .slice(0, MAX_PHOTOS_TO_AI)
    .map((p) => ({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/jpeg", // uploads are normalized to JPEG on upload
        data: fs.readFileSync(path.join(UPLOAD_DIR, p.filename)).toString("base64"),
      },
    }));
}

function itemContext(item, extraNotes) {
  return [
    item.title && `Current title: ${item.title}`,
    item.brand && `Brand: ${item.brand}`,
    item.model && `Model: ${item.model}`,
    item.category && `Category: ${item.category}`,
    item.condition && `Condition (seller's pick): ${item.condition}`,
    item.seller_notes && `Seller notes: ${item.seller_notes}`,
    extraNotes && `Extra instructions for this run: ${extraNotes}`,
  ].filter(Boolean).join("\n") || "(The seller gave no notes - rely on the photos.)";
}

// ---------------------------------------------------------------- 1. Research

const RESEARCH_SYSTEM = `You are a resale research specialist helping a private person sell their own used items.

Your job:
1. Identify the item as precisely as you can from the photos and notes: brand, model/reference number, variant, size, color, year or generation, and any visible accessories.
2. Judge the visible condition honestly (wear, scratches, missing parts). Note anything a buyer would ask about.
3. Use web search to find comparable listings for the SAME or very similar item: prefer recently SOLD prices over asking prices, and second-hand marketplaces over new retail. Also find the current new retail price if it still exists.
4. Prefer results relevant to the seller's location and currency.

Write concise research notes in markdown, in ${LANGUAGE} (keep the section headings below as they are), with these sections:
## Identification  (include your confidence and what you could not determine)
## Condition notes
## Comparables  (bullet list: title - price - currency - used/new - sold/asking - source URL)
## Price analysis  (what drives value up or down; a realistic used price range)

Never invent prices or URLs: only report what you found. If you could not find good comparables, say so.`;

// `extraContext` (optional) is appended to the prompt, e.g. by the price re-check agent.
export async function runResearch(item, extraNotes, extraContext = "") {
  const images = imageBlocks(item.id);
  const messages = [
    {
      role: "user",
      content: [
        ...images,
        {
          type: "text",
          text: `${images.length ? `${images.length} photo(s) of the item are attached.` : "No photos were provided."}

${itemContext(item, extraNotes)}

Seller location: ${locationText()}
Currency for prices: ${CURRENCY}
${extraContext ? `\n${extraContext}\n` : ""}
Research this item and write your notes.`,
        },
      ],
    },
  ];

  const usage = { input_tokens: 0, output_tokens: 0, web_searches: 0 };
  let response;

  // Server-side web search runs inside the API call. A long search turn can stop with
  // `pause_turn`; send the partial assistant turn back so the server continues it.
  for (let i = 0; i < 6; i++) {
    response = await callClaude("research", {
      model: MODEL,
      max_tokens: 16000,
      // If the model declines a request, the API retries it on a fallback model
      // in the same call instead of returning a refusal.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium" },
      system: RESEARCH_SYSTEM,
      tools: [
        {
          type: "web_search_20260318",
          name: "web_search",
          max_uses: 8,
          ...(userLocation() && { user_location: userLocation() }),
        },
      ],
      messages,
    });

    usage.input_tokens += response.usage.input_tokens ?? 0;
    usage.output_tokens += response.usage.output_tokens ?? 0;
    usage.web_searches += response.usage.server_tool_use?.web_search_requests ?? 0;

    if (response.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: response.content });
      continue;
    }
    break;
  }

  if (response.stop_reason === "refusal") {
    throw new Error(`Research agent declined: ${response.stop_details?.explanation ?? "no reason given"}`);
  }

  // Collect the research text and every web page the agent looked at.
  const allContent = messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.content)
    .concat(response.content);

  const notes = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();

  const sources = [];
  const seen = new Set();
  for (const block of allContent) {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const r of block.content) {
        if (r.type === "web_search_result" && !seen.has(r.url)) {
          seen.add(r.url);
          sources.push({ title: r.title, url: r.url });
        }
      }
    }
  }

  if (!notes) throw new Error(`Research agent returned no notes (stop_reason: ${response.stop_reason})`);
  return { notes, sources, usage };
}

// ---------------------------------------------------------------- 2. Listing

const ListingSchema = z.object({
  title: z.string().describe("Marketplace title, max ~80 characters, most searchable words first"),
  description: z.string().describe("Full listing description, plain text with line breaks"),
  category: z.string(),
  brand: z.string().describe("Empty string if unknown"),
  model: z.string().describe("Empty string if unknown"),
  condition: z.enum(CONDITIONS),
  currency: z.string(),
  price_suggested: z.number().describe("Recommended asking price"),
  price_low: z.number().describe("Low end of a realistic used price range"),
  price_high: z.number().describe("High end of a realistic used price range"),
  quick_sale_price: z.number().describe("Price likely to sell within a few days"),
  pricing_rationale: z.string(),
  confidence: z.enum(["low", "medium", "high"]),
  keywords: z.array(z.string()).describe("5-12 search keywords / tags"),
  comparables: z.array(
    z.object({
      title: z.string(),
      price: z.number(),
      sold: z.boolean().describe("true if a sold price, false if an asking price"),
      source: z.string().describe("Site name"),
      url: z.string(),
    })
  ),
  questions_for_seller: z.array(z.string()).describe("At most 3 details only the seller can know that would change the price or speed up the sale. Empty if nothing important is missing."),
  photo_tips: z.array(z.string()).describe("At most 3 extra photos that would help this item sell (e.g. 'the label with the model number'). Empty if the photos are enough."),
  buyer_faq: z.array(z.object({
    question: z.string().describe("A question buyers of this kind of item usually ask"),
    answer: z.string().describe("A short honest answer from what is known; say 'Not sure, I will check' when it is not known"),
  })).describe("3-5 likely buyer questions with ready answers"),
  shipping_note: z.string().describe("One line: rough size/weight class and whether shipping is practical or pickup is better"),
  social_caption: z.string().describe("One or two lines to share the item on WhatsApp/Instagram/Facebook, with the price"),
  checklist: z.object({
    works: z.enum(["yes", "no", "unknown"]).describe("Does it work? yes/no only when the seller said so or the photos prove it"),
    original_box: z.enum(["yes", "no", "unknown"]).describe("yes only when the box is visible or stated"),
    accessories: z.enum(["yes", "no", "unknown"]).describe("Are the usual accessories all there? unknown unless visible or stated"),
    cosmetic: z.enum(["none", "light", "visible", "unknown"]).describe("Cosmetic wear seen in the photos"),
  }).optional().describe("Condition checklist; use unknown whenever it is not visible or stated"),
});

const LISTING_SYSTEM = `You write listings for a private person selling their own used items on online marketplaces.

Rules:
- Write the title and description in ${LANGUAGE}.
- Every other text field (category, pricing_rationale, keywords, questions_for_seller, photo_tips, buyer_faq, shipping_note, social_caption, comparable titles) is also in ${LANGUAGE}.
- Be honest and specific: mention defects the research or photos show. Never claim things that are not supported (e.g. "original box" unless seen or stated).
- The listing must be ready to publish exactly as written: no placeholders, no brackets, no "[add ...]", no questions to the seller inside the title or description. The seller may have given nothing but photos; write the best honest listing from what the photos and the research show.
- Description structure: a one-line hook, key specs as short lines, condition (say it is as seen in the photos when the seller gave no notes), what is included (only what is visible or stated), then a closing line about pickup${process.env.LOCATION_CITY ? ` in ${process.env.LOCATION_CITY}` : ""} and shipping on request.
- An accessory that is not in the photos is unknown, not missing: the seller may simply not have photographed it. List what is included from what is visible or stated, and do not write that something is "not included" unless the seller said so. Ask about it in questions_for_seller instead, and price for what is visible.
- When the exact model or variant is uncertain, describe what is certain (brand, type, color, visible features) and do not guess a specific model in the title.
- No emojis spam, no ALL CAPS, no invented warranty.
- Prices are in ${CURRENCY}, plain numbers (no symbols). Base them ONLY on the comparables in the research notes; if evidence is weak, set confidence to "low" and say why in pricing_rationale.
- Copy comparables only from the research notes; never invent URLs.`;

async function runListing(item, extraNotes, research) {
  const images = imageBlocks(item.id);
  // messages.create + parse after the stop_reason check: a refusal (or a max_tokens cut) can come
  // with partial text that does not match the schema, and messages.parse would throw on it first.
  const format = zodOutputFormat(ListingSchema);
  const response = await callClaude("listing", {
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: "medium", format },
    system: LISTING_SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          ...images,
          {
            type: "text",
            text: `${itemContext(item, extraNotes)}

Seller location: ${locationText()}

<research_notes>
${research.notes}
</research_notes>

Create the listing.`,
          },
        ],
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    throw new Error(`Listing agent declined: ${response.stop_details?.explanation ?? "no reason given"}`);
  }
  const text = response.content.find((b) => b.type === "text")?.text;
  if (!text) throw new Error(`Listing agent returned no valid listing (stop_reason: ${response.stop_reason})`);
  let listing;
  try { listing = format.parse(text); }
  catch (err) {
    throw new Error(`Listing agent returned no valid listing (stop_reason: ${response.stop_reason}): ${err.message}`);
  }
  return {
    listing,
    usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
  };
}

// ---------------------------------------------------------------- Orchestration

const setRun = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE agent_runs SET ${keys.map((k) => `${k}=@${k}`).join(", ")} WHERE id=@id`).run({ ...fields, id });
};

// Set by server.js: called with (run row, listing) after a run finishes successfully.
export const runHooks = { done: null };

export function startAgentRun(itemId, extraNotes = "", { auto = false } = {}) {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO agent_runs (item_id, extra_notes, auto) VALUES (?, ?, ?)")
    .run(itemId, extraNotes, auto === "replace" ? 2 : auto ? 1 : 0);
  const runId = Number(lastInsertRowid);
  // Fire and forget; the UI polls GET /api/runs/:id for progress.
  processRun(runId).catch((err) => console.error(`[agent run ${runId}]`, err));
  return runId;
}

async function processRun(runId) {
  const run = db.prepare("SELECT * FROM agent_runs WHERE id=?").get(runId);
  const item = db.prepare("SELECT * FROM items WHERE id=?").get(run.item_id);
  try {
    setRun(runId, { status: "researching" });
    const research = await runResearch(item, run.extra_notes);
    setRun(runId, {
      status: "writing",
      research: research.notes,
      sources: JSON.stringify(research.sources),
    });

    const { listing, usage } = await runListing(item, run.extra_notes, research);
    setRun(runId, {
      status: "done",
      result: JSON.stringify(listing),
      usage: JSON.stringify({ model: MODEL, research: research.usage, listing: usage }),
      finished_at: new Date().toISOString(),
    });
    try { await runHooks.done?.(db.prepare("SELECT * FROM agent_runs WHERE id=?").get(runId), listing); }
    catch (err) { console.error(`[agent run ${runId}] after-run step failed:`, err?.message || err); }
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
    setRun(runId, { status: "failed", error: message, finished_at: new Date().toISOString() });
  }
}

// ---------------------------------------------------------------- output validation
// Model output is untrusted (prompt injection via photos, notes or web pages): bound and
// normalize everything before it can reach the database or the storefront.
export const MAX_PRICE = 1e9;
export const safePrice = (v) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_PRICE ? Math.round(v * 100) / 100 : null;
const safeText = (v, max) => String(v ?? "").slice(0, max);
export const safeCurrency = (v) => (/^[A-Z]{3}$/.test(String(v ?? "").trim().toUpperCase()) ? String(v).trim().toUpperCase() : CURRENCY);

// Map an agent suggestion onto item columns.
export function listingToItemFields(listing) {
  const fields = {
    title: safeText(listing.title, 200),
    description: safeText(listing.description, 10000),
    category: safeText(listing.category, 100),
    brand: safeText(listing.brand, 100),
    model: safeText(listing.model, 100),
    currency: safeCurrency(listing.currency),
    price: safePrice(listing.price_suggested),
    price_low: safePrice(listing.price_low),
    price_high: safePrice(listing.price_high),
    keywords: JSON.stringify((Array.isArray(listing.keywords) ? listing.keywords : []).slice(0, 20).map((k) => safeText(k, 60))),
  };
  if (CONDITIONS.includes(listing.condition)) fields.condition = listing.condition;
  return fields;
}

export const agentConfig = { model: MODEL, light_model: LIGHT_MODEL, currency: CURRENCY, language: LANGUAGE, location: locationText() };
export { safeJson };
// Shared with feature modules so every agent uses the same model and client
// (MODEL and client are also exported where they are declared).
export { client as claudeClient };
