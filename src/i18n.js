// Interface language. The pages are written in English; /i18n.js hands the browser a
// dictionary (English text -> translation) that public/common.js applies with t().
// UI_LANGUAGE=es|en; when unset it follows LISTING_LANGUAGE (Spanish -> es).
import fs from "node:fs";
import path from "node:path";

const guess = /spanish|espa[nñ]ol/i.test(process.env.LISTING_LANGUAGE || "") ? "es" : "en";
export const UI_LANGUAGE = /^[a-z]{2}$/.test(process.env.UI_LANGUAGE || "") ? process.env.UI_LANGUAGE : guess;

// public/i18n/<lang>.<part>.json files are merged into one dictionary.
function loadDict(lang) {
  const dir = path.resolve("public/i18n");
  const dict = {};
  if (lang === "en" || !fs.existsSync(dir)) return dict;
  for (const f of fs.readdirSync(dir).filter((f) => f.startsWith(`${lang}.`) && f.endsWith(".json")).sort()) {
    Object.assign(dict, JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  }
  return dict;
}
const dict = loadDict(UI_LANGUAGE);

// The shop's name, shown as the page title and heading. STORE_NAME overrides it.
export const STORE_NAME = (process.env.STORE_NAME || (UI_LANGUAGE === "es" ? "El Bazar" : "")).trim().slice(0, 60);
if (STORE_NAME) {
  dict["Seller Dashboard"] = `${STORE_NAME} · ${dict["Seller Dashboard"] || "Seller Dashboard"}`;
  dict["For Sale"] = STORE_NAME;
}

export const tr = (s, vars) => {
  let out = dict[s] ?? s;
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  return out;
};

export function register(app) {
  const body = `window.I18N=${JSON.stringify({ lang: UI_LANGUAGE, dict }).replace(/</g, "\\u003c")};`;
  app.get("/i18n.js", (req, res) => res.type("application/javascript").set("Cache-Control", "no-cache").send(body));
}
