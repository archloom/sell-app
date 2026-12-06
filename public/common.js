// Small helpers shared by the storefront and admin pages.
const $ = (sel, root = document) => root.querySelector(sel);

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
    return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);
  } catch {
    return `${n} ${String(currency ?? "").replace(/[^A-Za-z]/g, "").slice(0, 3)}`.trim();
  }
}

const CONDITION_LABELS = { new: "New", like_new: "Like new", good: "Good", fair: "Fair", poor: "Poor" };

async function api(path, opts = {}) {
  const init = { ...opts, headers: { ...(opts.headers || {}) } };
  if (opts.body && !(opts.body instanceof FormData)) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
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
    <button class="close ghost" aria-label="Close">✕</button>${html}</div></div>`;
  const bg = root.firstElementChild;
  const close = () => { root.innerHTML = ""; document.removeEventListener("keydown", onKey); bg.dispatchEvent(new Event("closed")); };
  const onKey = (e) => e.key === "Escape" && close();
  document.addEventListener("keydown", onKey);
  bg.addEventListener("mousedown", (e) => e.target === bg && close());
  $(".close", bg).onclick = close;
  return { el: $(".modal", bg), close, root: bg };
}

function gallery(photos, { removable = false } = {}) {
  if (!photos.length) return `<div class="gallery-main" style="display:flex;align-items:center;justify-content:center" ><span class="muted">No photos</span></div>`;
  return `<div class="gallery-main" style="background-image:url('${photos[0].url}')"></div>
    <div class="thumbs">${photos.map((p, i) => `<div class="t ${i === 0 ? "active" : ""}" data-url="${p.url}" data-id="${p.id}" style="background-image:url('${p.url}')">
      ${removable ? `<button class="x" data-remove="${p.id}" title="Delete photo">✕</button>` : ""}</div>`).join("")}</div>`;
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
