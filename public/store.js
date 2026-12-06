let items = [];

async function load() {
  items = await api("/api/public/items");
  render();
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
        ${i.status === "reserved" ? '<span class="badge reserved">${t("Reserved")}</span>' : ""}
      </div>
      <div class="body">
        <p class="title">${esc(i.title || t("Untitled"))}</p>
        <div class="price">${money(i.price, i.currency)}</div>
        <div class="muted small">${esc(CONDITION_LABELS[i.condition] || "")}${i.category ? " · " + esc(i.category) : ""}</div>
      </div>
    </div>`).join("");
  document.querySelectorAll(".card.item").forEach((c) => {
    c.onclick = () => openItem(c.dataset.id);
    c.onkeydown = (e) => { if (e.target === c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); c.click(); } };
  });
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
  interest(id, "view");
  const pay = [item.payment?.transfer && t("bank transfer (SPEI)"), item.payment?.link && t("online payment link"), item.payment?.cash && t("cash on pickup")].filter(Boolean);
  const m = openModal(`
    <div class="two-col">
      <div>${gallery(item.photos)}</div>
      <div>
        ${item.status !== "listed" ? `<span class="badge ${item.status}">${esc(t(item.status))}</span>` : ""}
        <h2>${esc(item.title)}</h2>
        <div class="price" style="font-size:24px">${money(item.price, item.currency)}</div>
        <p class="muted small">${esc(CONDITION_LABELS[item.condition] || "")}
          ${item.brand ? " · " + esc(item.brand) : ""}${item.model ? " " + esc(item.model) : ""}</p>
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
