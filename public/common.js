// Small helpers shared by the storefront and admin pages.
const $ = (sel, root = document) => root.querySelector(sel);

// ---- interface language. Text is written in English; t() looks it up in the dictionary that
// /i18n.js provides (see src/i18n.js) and fills {name} placeholders. English = no dictionary.
const I18N = window.I18N || { lang: "en", dict: {} };
function t(s, vars) {
  let out = I18N.dict[s] ?? s;
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  return out;
}
// Static HTML: translate text nodes, a few attributes, and whole elements marked data-i18n
// (their innerHTML, with whitespace collapsed, is the dictionary key).
function translatePage(root = document) {
  if (!Object.keys(I18N.dict).length) return;
  document.documentElement.lang = I18N.lang;
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  root.querySelectorAll("[data-i18n]").forEach((el) => { const k = norm(el.innerHTML); if (I18N.dict[k]) el.innerHTML = I18N.dict[k]; });
  const walker = document.createTreeWalker(root.body || root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const k = norm(n.nodeValue);
    if (k && I18N.dict[k] && !n.parentElement.closest("script,style")) n.nodeValue = n.nodeValue.replace(n.nodeValue.trim(), I18N.dict[k]);
  }
  for (const attr of ["placeholder", "title", "aria-label"]) {
    root.querySelectorAll(`[${attr}]`).forEach((el) => { const k = el.getAttribute(attr); if (I18N.dict[k]) el.setAttribute(attr, I18N.dict[k]); });
  }
  if (I18N.dict[norm(document.title)]) document.title = I18N.dict[norm(document.title)];
}
translatePage();

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Only http(s) URLs and same-origin paths may become links: data from buyers, the web or the
// AI could otherwise smuggle in javascript:/data: URLs. Returns "" for anything else.
function safeUrl(u) {
  const s = String(u ?? "").trim();
  return /^https?:\/\/[^\s"'<>]+$/i.test(s) || /^\/(?![\/\\])[^\s"'<>]*$/.test(s) ? s : "";
}

// An external link that opens in a new tab, or plain (escaped) text when the URL is not safe.
function extLink(url, text, attrs = "") {
  const u = safeUrl(url);
  return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer"${attrs ? " " + attrs : ""}>${esc(text)}</a>` : esc(text);
}

// Returns HTML-safe text (callers insert it with innerHTML): the currency code may come from
// AI output, so an invalid one is never echoed back raw.
function money(v, currency = "USD") {
  if (v == null || v === "") return "—";
  const n = Number(v);
  try {
    return new Intl.NumberFormat(I18N.lang === "es" ? "es-MX" : undefined, { style: "currency", currency, maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);
  } catch {
    return `${n} ${String(currency ?? "").replace(/[^A-Za-z]/g, "").slice(0, 3)}`.trim();
  }
}

// Mercado Pago payment progress, in words.
const PAY_STATUS = {
  created: t("Checkout opened, not paid yet"), pending: t("Payment pending"), in_process: t("Payment being reviewed"),
  authorized: t("Payment authorized"), approved: t("Paid"), rejected: t("Payment rejected"), cancelled: t("Payment cancelled"),
  refunded: t("Refunded"), charged_back: t("Charged back"), failed: t("Could not start the payment"),
  amount_mismatch: t("Paid a different amount"),
};
const payLabel = (s) => PAY_STATUS[s] || s;
const CONDITION_LABELS = { new: t("New"), like_new: t("Like new"), good: t("Good"), fair: t("Fair"), poor: t("Poor") };

async function api(path, opts = {}) {
  const init = { ...opts, headers: { ...(opts.headers || {}) } };
  if (opts.body && !(opts.body instanceof FormData)) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error ? t(data.error) : t("Request failed ({status})", { status: res.status }));
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(msg) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function openModal(html, { narrow = false } = {}) {
  const root = $("#modal-root");
  root.innerHTML = `<div class="modal-bg"><div class="modal ${narrow ? "narrow" : ""}">
    <button class="close ghost" aria-label="${t("Close")}">✕</button>${html}</div></div>`;
  const bg = root.firstElementChild;
  const close = () => { root.innerHTML = ""; document.removeEventListener("keydown", onKey); bg.dispatchEvent(new Event("closed")); };
  const onKey = (e) => e.key === "Escape" && close();
  document.addEventListener("keydown", onKey);
  bg.addEventListener("mousedown", (e) => e.target === bg && close());
  $(".close", bg).onclick = close;
  return { el: $(".modal", bg), close, root: bg };
}

function gallery(photos, { removable = false } = {}) {
  if (!photos.length) return `<div class="gallery-main" style="display:flex;align-items:center;justify-content:center" ><span class="muted">${t("No photos")}</span></div>`;
  return `<div class="gallery-main" style="background-image:url('${photos[0].url}')"></div>
    <div class="thumbs">${photos.map((p, i) => `<div class="t ${i === 0 ? "active" : ""}" data-url="${p.url}" data-id="${p.id}" style="background-image:url('${p.url}')">
      ${removable ? `<button class="x" data-remove="${p.id}" title="${t("Delete photo")}">✕</button>` : ""}</div>`).join("")}</div>`;
}

function wireGallery(root) {
  root.querySelectorAll(".thumbs .t").forEach((t) => {
    t.addEventListener("click", (e) => {
      if (e.target.closest("[data-remove]")) return;
      root.querySelectorAll(".thumbs .t").forEach((x) => x.classList.remove("active"));
      t.classList.add("active");
      $(".gallery-main", root).style.backgroundImage = `url('${t.dataset.url}')`;
    });
  });
}
