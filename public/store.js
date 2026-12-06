let items = [];

async function load() {
  items = await api("/api/public/items");
  try { cartMeta = await api("/api/public/store"); } catch { /* older server */ }
  render();
  renderCartBar();
  const id = new URLSearchParams(location.search).get("item");
  if (id) openItem(id);
}

function render() {
  const q = $("#search").value.trim().toLowerCase();
  const shown = items.filter((i) => !q || `${i.title} ${i.description} ${i.brand} ${i.category}`.toLowerCase().includes(q));
  $("#count").textContent = items.length === 1 ? t("1 item") : t("{n} items", { n: items.length });
  $("#empty").hidden = shown.length > 0;
  $("#grid").innerHTML = shown.map((i) => `
    <div class="card item" data-id="${i.id}" tabindex="0" role="button">
      <div class="thumb" style="${i.photos[0] ? `background-image:url('${i.photos[0].url}')` : ""}">
        ${i.photos[0] ? "" : t("No photo")}
        ${i.status === "reserved" ? `<span class="badge reserved">${t("Reserved")}</span>` : i.old_price ? `<span class="badge reduced">${t("Reduced")}</span>` : ""}
      </div>
      <div class="body">
        <p class="title">${esc(i.title || t("Untitled"))}</p>
        <div class="price">${money(i.price, i.currency)}${i.old_price ? ` <s class="old-price">${money(i.old_price, i.currency)}</s>` : ""}</div>
        <div class="muted small">${esc(CONDITION_LABELS[i.condition] || "")}${i.category ? " · " + esc(i.category) : ""}</div>
      </div>
    </div>`).join("");
  document.querySelectorAll(".card.item").forEach((c) => {
    c.onclick = () => openItem(c.dataset.id);
    c.onkeydown = (e) => { if (e.target === c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); c.click(); } };
  });
}

// ---- "My list": several items in one WhatsApp message. Kept in this browser only.
let cartMeta = { wa: "", pct: 0 };
const readCart = () => { try { return JSON.parse(localStorage.getItem("my-list") || "[]"); } catch { return []; } };
const saveCart = (c) => { try { localStorage.setItem("my-list", JSON.stringify(c)); } catch { /* private mode */ } renderCartBar(); };
const inCart = (id) => readCart().some((x) => x.id === Number(id));
function toggleCart(entry) { const c = readCart(); saveCart(inCart(entry.id) ? c.filter((x) => x.id !== entry.id) : [...c, entry]); }
function cartTotals() {
  // Only items that are still for sale count.
  const c = readCart().filter((x) => items.some((i) => i.id === x.id && i.status === "listed"));
  const sum = c.reduce((n, x) => n + (Number(x.price) || 0), 0);
  const pct = c.length >= 2 ? cartMeta.pct : 0;
  return { c, sum, pct, total: Math.round(sum * (1 - pct / 100)) };
}
function renderCartBar() {
  let bar = $("#cart-bar");
  const { c, total } = cartTotals();
  if (!c.length) { bar?.remove(); return; }
  if (!bar) { bar = document.createElement("button"); bar.id = "cart-bar"; bar.type = "button"; bar.onclick = openCart; document.body.appendChild(bar); }
  bar.textContent = `🛍️ ${c.length === 1 ? t("My list: 1 item") : t("My list: {n} items", { n: c.length })} · ${money(total, c[0].currency)}`;
}
function openCart() {
  const { c, sum, pct, total } = cartTotals();
  const cur = c[0]?.currency;
  const text = [t("Hi! I want these items:"), ...c.map((x) => `• ${x.title} (${money(x.price, x.currency)}) ${location.origin}/?item=${x.id}`),
    pct ? t("Total with {pct}% off for taking several: {total}", { pct, total: money(total, cur) }) : t("Total: {total}", { total: money(sum, cur) })].join("\n");
  const m = openModal(`<h2>${t("My list")}</h2>
    <ul class="cart-list">${c.map((x) => `<li><span>${esc(x.title)}</span><b>${money(x.price, x.currency)}</b><button type="button" class="ghost small" data-rm="${x.id}" aria-label="${t("Remove")}">✕</button></li>`).join("")}</ul>
    ${pct ? `<p>${t("Subtotal")}: ${money(sum, cur)} · <b>${t("{pct}% off for taking 2 or more", { pct })}</b></p>` : cartMeta.pct ? `<p class="small muted">${t("Take 2 or more items and get {pct}% off.", { pct: cartMeta.pct })}</p>` : ""}
    <p class="price" style="font-size:22px">${t("Total: {total}", { total: money(total, cur) })}</p>
    ${cartMeta.wa ? `<p><a class="btn primary big" id="cart-send" target="_blank" rel="noopener" href="https://wa.me/${esc(cartMeta.wa)}?text=${encodeURIComponent(text)}">💬 ${t("Send my list on WhatsApp")}</a></p>` : ""}`);
  m.el.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = () => { saveCart(readCart().filter((x) => x.id !== Number(b.dataset.rm))); m.close(); if (readCart().length) openCart(); }));
  const send = $("#cart-send", m.el);
  if (send) send.onclick = () => c.forEach((x) => interest(x.id, "whatsapp"));
}

// "2 h ago" style text for the latest offers.
function ago(s) {
  const mins = Math.max(0, Math.round((Date.now() - new Date(String(s).replace(" ", "T") + "Z")) / 60000));
  if (mins < 60) return t("{n} min ago", { n: Math.max(1, mins) });
  if (mins < 48 * 60) return t("{n} h ago", { n: Math.round(mins / 60) });
  return t("{n} days ago", { n: Math.round(mins / 1440) });
}

// Count interest (a view, a tap on WhatsApp) without asking the buyer for anything.
function interest(id, kind) {
  try {
    const key = `seen-${kind}-${id}`;
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, "1");
    fetch(`/api/public/items/${id}/interest?kind=${kind}`, { method: "POST", keepalive: true }).catch(() => {});
  } catch { /* private mode: skip */ }
}

async function openItem(id) {
  let item;
  try { item = await api(`/api/public/items/${id}`); } catch { return toast(t("This item is no longer available")); }
  history.replaceState(null, "", `?item=${id}`);
  const canAsk = item.status === "listed" || item.status === "reserved";
  const wa = item.payment?.whatsapp;
  const mp = item.payment?.online || item.payment?.link;
  const waQuick = wa ? `https://wa.me/${wa}?text=${encodeURIComponent(`${t("Hi! I'm interested in: {title} ({price})", { title: item.title, price: money(item.price, item.currency) })}\n${location.origin}/?item=${id}`)}` : "";
  const waBuy = wa ? `https://wa.me/${wa}?text=${encodeURIComponent(`${t("Hi! I want to buy at the listed price: {title} ({price})", { title: item.title, price: money(item.price, item.currency) })}\n${location.origin}/?item=${id}`)}` : "";
  const waPaid = wa ? `https://wa.me/${wa}?text=${encodeURIComponent(`${t("Hi! I paid for: {title} ({price}). Here is my receipt.", { title: item.title, price: money(item.price, item.currency) })}\n${location.origin}/?item=${id}`)}` : "";
  const offersHtml = item.offers?.length ? `<div class="offers"><b>${t("Latest offers")}</b>
    <ul>${item.offers.map((o) => `<li><b>${money(o.amount, item.currency)}</b> <span class="muted">· ${esc(ago(o.created_at))}</span></li>`).join("")}</ul></div>` : "";
  const ck = item.checklist || {};
  const checks = [
    ck.works === "yes" && `✅ ${t("Works properly")}`, ck.works === "no" && `⚠️ ${t("Does not work / for parts")}`,
    ck.original_box === "yes" && `📦 ${t("With original box")}`,
    ck.accessories === "yes" && `✅ ${t("Accessories complete")}`, ck.accessories === "no" && `⚠️ ${t("Some accessories missing")}`,
    ck.cosmetic === "none" && `✨ ${t("No cosmetic wear")}`, ck.cosmetic === "light" && `🔎 ${t("Light cosmetic wear")}`, ck.cosmetic === "visible" && `🔎 ${t("Visible cosmetic wear")}`,
  ].filter(Boolean);
  const checkHtml = checks.length ? `<ul class="checklist">${checks.map((c) => `<li>${c}</li>`).join("")}</ul>` : "";
  cartMeta = { wa, pct: item.payment?.bundle_pct || 0 };
  interest(id, "view");
  const pay = [item.payment?.transfer && t("bank transfer (SPEI)"), item.payment?.link && t("online payment link"), item.payment?.cash && t("cash on pickup")].filter(Boolean);
  const m = openModal(`
    <div class="two-col">
      <div>${gallery(item.photos)}
        ${item.video ? `<video class="item-video" controls preload="metadata" playsinline src="${esc(item.video)}"></video>` : ""}</div>
      <div>
        ${item.status !== "listed" ? `<span class="badge ${item.status}">${esc(t(item.status))}</span>` : ""}
        <h2>${esc(item.title)}</h2>
        <div class="price" style="font-size:24px">${money(item.price, item.currency)}${item.old_price && item.status === "listed" ? ` <s class="old-price">${money(item.old_price, item.currency)}</s> <span class="badge reduced">${t("Reduced")}</span>` : ""}</div>
        <p class="muted small">${esc(CONDITION_LABELS[item.condition] || "")}
          ${item.brand ? " · " + esc(item.brand) : ""}${item.model ? " " + esc(item.model) : ""}</p>
        ${checkHtml}
        ${mp ? `<p class="pay-pill">💳 ${t("Pay with Mercado Pago: credit or debit card")}${item.payment.msi ? ` · <b>${t("months without interest with participating cards")}</b>` : ""}</p>` : ""}
        ${canAsk ? `
        <div class="panel">
          ${wa ? `<p class="choice-title">${t("Contact us on WhatsApp or pay now:")}</p>
            <div class="choices">
              <a class="btn primary big" id="wa-quick" target="_blank" rel="noopener" href="${esc(waQuick)}">💬 ${t("Contact on WhatsApp")}</a>
              ${item.payment?.online ? `<button type="button" class="pay big" id="buy-full">💳 ${t("Pay {price}", { price: money(item.price, item.currency) })}</button>`
                : `<a class="btn pay big" id="buy-full" target="_blank" rel="noopener" href="${esc(item.payment?.pay_url || waBuy)}">💳 ${t("Pay {price}", { price: money(item.price, item.currency) })}</a>`}
            </div>
            ${!item.payment?.online && item.payment?.pay_url ? `<p class="small muted pay-note">${t("Enter {price} in Mercado Pago and send us your receipt.", { price: money(item.price, item.currency) })} <a id="wa-receipt" target="_blank" rel="noopener" href="${esc(waPaid)}">${t("Send receipt")}</a></p>` : ""}
            <button type="button" class="big" id="offer-open">🏷️ ${t("Make an offer")}</button>
            ${offersHtml}
            <div class="mini-actions">
              <button type="button" class="ghost small" id="cart-add">${inCart(id) ? `✓ ${t("In my list")}` : `➕ ${t("Add to my list")}`}</button>
              <button type="button" class="ghost small" id="watch-open">🔔 ${t("Tell me if the price drops")}</button>
            </div>
            ${item.payment?.bundle_pct ? `<p class="small muted">${t("Take 2 or more items and get {pct}% off.", { pct: item.payment.bundle_pct })}</p>` : ""}
            <form id="watch" hidden>
              <div class="row">
                <div><label>${t("Your name")}</label><input name="name" required maxlength="100" autocomplete="name" /></div>
                <div><label>${t("Your WhatsApp or email")}</label><input name="contact" required maxlength="200" /></div>
              </div>
              <p><button class="primary small" type="submit">${t("Notify me")}</button></p>
            </form>
            <details id="offer-box"><summary>${t("Make an offer")}</summary>` : `${offersHtml}<h3>${t("Interested? Make an offer or ask a question")}</h3>`}
          <form id="ask">
            <div class="row">
              <div><label>${t("Your name")}</label><input name="name" required maxlength="100" autocomplete="name" /></div>
              <div><label>${wa ? t("Your WhatsApp or email") : t("Email or phone")}</label><input name="contact" required maxlength="200" autocomplete="email" /></div>
            </div>
            <label>${t("Your offer (optional)")}</label>
            <input name="offer" type="number" min="0" step="any" inputmode="decimal" placeholder="${item.price ?? ""}" />
            <label>${t("Message")}</label>
            <textarea name="message" required maxlength="3000">${t("Hi! Is this still available?")}</textarea>
            <p><button class="primary" type="submit">${wa ? t("Send by WhatsApp") : t("Send")}</button>
              ${item.payment?.online ? `<button type="button" class="ai" id="buy-now">${t("Buy now for {price}", { price: money(item.price, item.currency) })}</button>` : ""}</p>
            ${item.payment?.online ? `<p class="small muted">${t("Buy now: pay the full price online with Mercado Pago. Or send an offer and pay once the seller accepts.")}</p>` : ""}
            ${pay.length ? `<p class="small muted">${t("Payment")}: ${pay.join(" · ")}. ${(wa ? t("You get the payment details on your order page once the seller accepts.") : t("You get the payment details in your private chat once the seller accepts."))}</p>` : ""}
          </form>
          ${wa ? "</details>" : ""}
        </div>` : ""}
        <p class="desc">${esc(item.description)}</p>
      </div>
    </div>`);
  m.root.addEventListener("closed", () => history.replaceState(null, "", location.pathname));
  wireGallery(m.el);
  const form = $("#ask", m.el);
  const quick = $("#wa-quick", m.el);
  if (quick) quick.addEventListener("click", () => interest(id, "whatsapp"));
  const box = $("#offer-box", m.el);
  const openOffer = (field) => { box.open = true; box.scrollIntoView({ behavior: "smooth", block: "start" }); $(`[name=${field}]`, box)?.focus(); };
  const offerOpen = $("#offer-open", m.el);
  if (offerOpen) offerOpen.onclick = () => (box.open ? (box.open = false) : openOffer("offer"));
  const watchOpen = $("#watch-open", m.el), watch = $("#watch", m.el);
  if (watchOpen) watchOpen.onclick = () => { watch.hidden = !watch.hidden; if (!watch.hidden) $("[name=name]", watch).focus(); };
  if (watch) watch.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/api/public/items/${id}/watch`, { method: "POST", body: Object.fromEntries(new FormData(watch)) });
      watch.outerHTML = `<p class="small"><b>${t("Done. We will tell you if the price drops.")}</b></p>`;
      watchOpen.remove();
    } catch (err) { toast(err.message); }
  };
  const cartAdd = $("#cart-add", m.el);
  if (cartAdd) cartAdd.onclick = () => {
    toggleCart({ id: Number(id), title: item.title, price: item.price, currency: item.currency });
    cartAdd.textContent = inCart(id) ? `✓ ${t("In my list")}` : `➕ ${t("Add to my list")}`;
  };
  const buyFull = $("#buy-full", m.el);
  if (buyFull) buyFull.addEventListener("click", () => {
    interest(id, "buy");
    // Online payment needs a name and a contact first: they are in the offer form.
    if (buyFull.tagName === "BUTTON") { openOffer("name"); toast(t("Write your name and email, then press Buy now.")); }
  });
  const buy = $("#buy-now", m.el);
  if (buy) buy.onclick = async () => {
    const f = new FormData(form);
    if (!String(f.get("name")).trim() || !String(f.get("contact")).trim()) return toast(t("Write your name and email first."));
    buy.disabled = true;
    try {
      const r = await api(`/api/public/items/${id}/pay`, { method: "POST", body: { name: f.get("name"), contact: f.get("contact") } });
      location.href = r.checkout_url;
    } catch (err) { toast(err.message); buy.disabled = false; }
  };
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const sent = Object.fromEntries(new FormData(form));
      const r = await api(`/api/public/items/${id}/inquiries`, { method: "POST", body: sent });
      if (wa) {
        // The offer is recorded for the seller; the conversation itself happens on WhatsApp.
        const text = [
          t("Hi! I'm {name}. I'm interested in: {title} ({price})", { name: sent.name, title: item.title, price: money(item.price, item.currency) }),
          sent.offer ? t("My offer: {price}", { price: money(sent.offer, item.currency) }) : "",
          sent.message,
          `${location.origin}/?item=${id}`,
          r.chat_url ? `${t("My order page")}: ${location.origin}${r.chat_url}` : "",
        ].filter(Boolean).join("\n");
        const url = `https://wa.me/${wa}?text=${encodeURIComponent(text)}`;
        form.outerHTML = `<p>${t("<b>Your offer was saved.</b> Continue the conversation on WhatsApp:")}</p>
          <p><a class="btn primary" id="wa-link" href="${esc(url)}" target="_blank" rel="noopener">${t("Open WhatsApp ↗")}</a>
          ${r.chat_url ? `<a class="btn" id="chat-link" href="${esc(safeUrl(r.chat_url))}">${t("Your order page ↗")}</a>` : ""}</p>`;
        location.href = url;
        return;
      }
      form.outerHTML = r.chat_url
        ? `<p>${t("<b>Thanks! Your message was sent.</b> Follow the conversation and see the seller's replies here (bookmark this private link, it is the only way back to your chat):")}</p>
            <p><a class="btn primary" id="chat-link" href="${esc(safeUrl(r.chat_url))}">${t("Open your chat ↗")}</a></p>`
        : `<p>${t("<b>Thanks! Your message was sent.</b> The seller will contact you soon.")}</p>`;
    } catch (err) { toast(err.message); }
  };
}

$("#search").addEventListener("input", render);
load();
