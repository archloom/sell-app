// Seller dashboard: "Chats" tab (buyer conversations, AI-drafted replies, offers)
// and a "Negotiation" panel in the item editor. Uses the SellApp hooks from admin.js.
(() => {
  const S = { selected: null, timer: null, root: null, draft: null, detail: null };

  const fmtTime = (s) => {
    const d = new Date(String(s).replace(" ", "T") + "Z");
    return isNaN(d) ? s : d.toLocaleString(I18N.lang === "es" ? "es-MX" : undefined, { dateStyle: "short", timeStyle: "short" });
  };
  const STATUS_BADGE = { open: "listed", agreed: "reserved", closed: "draft" };
  // Status words as shown to people (the values themselves stay English: they are data).
  const CHAT_STATUS = { open: t("open"), agreed: t("agreed"), closed: t("closed") };
  const ITEM_STATUS = { draft: t("draft"), listed: t("listed"), reserved: t("reserved"), sold: t("sold"), archived: t("archived") };
  // A phone-like contact becomes a WhatsApp number (10 digits = Mexican number).
  const waNumber = (c) => { if (/@/.test(c)) return ""; const d = String(c).replace(/\D/g, ""); return d.length === 10 ? `52${d}` : d.length >= 11 && d.length <= 15 ? d : ""; };
  const contactHref = (c) => (/@/.test(c) ? `mailto:${c}` : `tel:${c.replace(/[^\d+]/g, "")}`);

  // ------------------------------------------------------------ unread counters (tab + stats)
  async function updateUnread() {
    let u;
    try { u = await api("/api/chats/unread"); } catch { return; }
    const tab = document.querySelector('nav .tab[data-view="chats"]');
    if (tab) tab.innerHTML = `${tabName()} ${u.messages ? `<span class="badge sold">${u.messages}</span>` : ""}`;
    const stats = $("#stats");
    if (stats && stats.children.length) {
      stats.querySelectorAll(".stat.chat-unread").forEach((el) => el.remove());
      stats.insertAdjacentHTML("beforeend",
        `<div class="stat chat-unread"><div class="k">${state.config?.whatsapp ? t("New offers") : t("Unread chats")}</div><div class="v">${u.conversations}</div></div>`);
    }
  }
  // admin.js re-renders #stats on every refresh; add our card back each time.
  function watchStats() {
    const stats = $("#stats");
    if (!stats) return;
    new MutationObserver(() => {
      if (stats.children.length && !stats.querySelector(".stat.chat-unread")) updateUnread();
    }).observe(stats, { childList: true });
  }
  // (Only when logged in: on the login screen the call would just fail with 401.)
  window.addEventListener("load", () => { watchStats(); setTimeout(() => { if (!$("#app").hidden) updateUnread(); }, 300); });

  // ------------------------------------------------------------ Chats tab
  SellApp.tabs.push({ id: "chats", label: t("Chats"), render });
  const tabName = () => (state.config?.whatsapp ? t("Offers") : t("Chats"));

  async function render(root) {
    S.root = root;
    if (!root.querySelector(".chats-layout")) {
      root.innerHTML = `<div class="chats-layout">
        <div class="card chat-list" id="chat-list"></div>
        <div class="card chat-thread" id="chat-thread"><div class="empty">${(state.config?.whatsapp ? t("Select an offer") : t("Select a conversation"))}</div></div>
      </div>`;
    }
    await loadList();
    if (S.selected) await loadThread(S.selected, { keepCompose: true });
    clearInterval(S.timer);
    S.timer = setInterval(() => {
      if (!document.body.contains(root) || root.hidden) return clearInterval(S.timer);
      if (document.hidden) return;
      loadList();
      if (S.selected) loadThread(S.selected, { keepCompose: true });
    }, 8000);
  }

  async function loadList() {
    const list = await api("/api/chats");
    const el = $("#chat-list", S.root);
    if (!list.length) {
      el.innerHTML = `<div class="empty">${t("No chats yet. When a buyer messages you from the store, the conversation shows up here.")}</div>`;
      return;
    }
    el.innerHTML = list.map((c) => `
      <button class="chat-row ${c.id === S.selected ? "active" : ""} ${c.seller_unread ? "unread" : ""}" data-id="${c.id}">
        <div class="chat-row-top">
          <b>${esc(c.buyer_name)}</b>
          ${c.seller_unread ? `<span class="badge sold">${t("{n} new", { n: c.seller_unread })}</span>` : ""}
          <span class="badge ${STATUS_BADGE[c.status]}">${esc(CHAT_STATUS[c.status] || c.status)}</span>
          ${c.payment_status ? `<span class="badge ${c.payment_status === "approved" ? "ready" : "ai"}">${esc(payLabel(c.payment_status))}</span>` : ""}
          ${c.paid_at ? `<span class="badge ready">${t("Paid")}</span>` : ""}${c.pickup ? `<span class="badge ${c.pickup_ok ? "" : "ai"}">📅 ${esc(c.pickup)}${c.pickup_ok ? " ✓" : ` · ${t("to confirm")}`}</span>` : ""}
          <span class="spacer"></span><span class="muted small">${esc(fmtTime(c.last_message_at))}</span>
        </div>
        <div class="small chat-row-item">${esc(c.item_title || t("Untitled item"))} · ${money(c.item_price, c.currency)}</div>
        <div class="small muted chat-row-last">${c.last_sender === "seller" ? `${t("You:")} ` : ""}${esc((c.last_body || "").slice(0, 120))}</div>
        ${c.status === "agreed" ? `<div class="small"><b>${t("Agreed: {price}", { price: money(c.agreed_price, c.currency) })}</b></div>`
          : c.latest_offer != null ? `<div class="small"><b>${t("Latest offer: {price}", { price: money(c.latest_offer, c.currency) })}</b> <span class="muted">(${c.latest_offer_by === "buyer" ? t("buyer") : t("you")})</span></div>` : ""}
      </button>`).join("");
    el.querySelectorAll(".chat-row").forEach((b) => (b.onclick = () => {
      S.selected = Number(b.dataset.id);
      S.draft = null;
      el.querySelectorAll(".chat-row").forEach((x) => x.classList.toggle("active", x === b));
      loadThread(S.selected).then(() => { loadList(); updateUnread(); });
    }));
  }

  function messageHtml(m, currency) {
    return `<div class="msg ${m.sender === "seller" ? "me" : "them"}" data-id="${m.id}">
      <div class="bubble">${m.offer != null ? `<div class="offer-tag">${m.sender === "buyer" ? t("Buyer offers") : t("Your offer")}: ${money(m.offer, currency)}</div>` : ""}${esc(m.body)}</div>
      <div class="meta">${m.sender === "seller" ? t("You") : t("Buyer")} · ${esc(fmtTime(m.created_at))}${m.ai_drafted ? ` · <span class="badge ai">${t("AI draft")}</span>` : ""}</div>
    </div>`;
  }

  async function loadThread(id, { keepCompose = false } = {}) {
    let c;
    try { c = await api(`/api/chats/${id}`); } catch (err) {
      if (err.status === 404) { S.selected = null; $("#chat-thread", S.root).innerHTML = `<div class="empty">${(state.config?.whatsapp ? t("Select an offer") : t("Select a conversation"))}</div>`; }
      return;
    }
    if (S.selected !== id) return; // user switched while loading
    const el = $("#chat-thread", S.root);
    const cur = c.item?.currency || "USD";
    const prev = S.detail;
    S.detail = c;
    const sameThread = keepCompose && prev?.id === c.id && el.querySelector(".chat-compose");

    const headHtml = `
      <div class="chat-head">
        <div>
          <b>${esc(c.buyer_name)}</b> · <a href="${esc(contactHref(c.buyer_contact))}">${esc(c.buyer_contact)}</a>
          <span class="badge ${STATUS_BADGE[c.status]}">${esc(CHAT_STATUS[c.status] || c.status)}</span>
          ${c.payment_status ? `<span class="badge ${c.payment_status === "approved" ? "ready" : "ai"}">${esc(payLabel(c.payment_status))}</span>` : ""}
          ${c.status === "agreed" ? `<b class="small">${t("Agreed at {price}", { price: money(c.agreed_price, cur) })}</b>` : ""}
          ${c.paid_at ? `<span class="badge ready">${t("Paid")}</span>` : ""}
          ${c.pickup ? `<div class="small pickup-line">📅 ${t("Pickup")}: <b>${esc(c.pickup)}</b>
            ${c.pickup_ok ? `<span class="badge ready">${t("Confirmed")}</span>`
              : `<span class="badge ai">${t("Waiting for your confirmation")}</span>
                 <button class="small primary" data-act="pickup-yes">${t("Confirm pickup")}</button>
                 <button class="small" data-act="pickup-no">${t("Ask for another time")}</button>`}</div>` : ""}
          <div class="small">
            <a href="#" data-open-item="${c.item_id}">${esc(c.item?.title || t("Untitled item"))}</a>
            · ${t("asking {price}", { price: money(c.item?.price, cur) })}
            · <span class="muted">${t("your minimum: {price} (private)", { price: c.item?.min_price != null ? money(c.item.min_price, cur) : t("not set") })}</span>
            ${c.item?.status && c.item.status !== "listed" ? `<span class="badge ${esc(c.item.status)}">${esc(ITEM_STATUS[c.item.status] || c.item.status)}</span>` : ""}
          </div>
        </div>
        <div class="toolbar" style="margin:0">
          ${waNumber(c.buyer_contact) ? `<button class="small primary" data-act="whatsapp">${t("WhatsApp")}</button>` : ""}
          <button class="ghost small" data-act="copy-link" title="${t("Copy the buyer's private chat link")}">${state.config?.whatsapp ? t("Copy order link") : t("Copy buyer link")}</button>
          ${c.status === "closed" ? `<button class="small" data-act="reopen">${t("Reopen")}</button>` : `<button class="small" data-act="close">${state.config?.whatsapp ? t("Close offer") : t("Close chat")}</button>`}
          ${c.status === "agreed" ? `<button class="small ${c.paid_at ? "" : "primary"}" data-act="${c.paid_at ? "unpaid" : "paid"}">${c.paid_at ? t("Undo paid") : t("Mark as paid")}</button>` : ""}
          ${c.status === "agreed" ? `<button class="small" data-act="reopen">${t("Undo deal")}</button>` : ""}
          <button class="ghost small danger" data-act="delete">${t("Delete")}</button>
        </div>
      </div>`;
    const msgsHtml = c.messages.map((m) => messageHtml(m, cur)).join("");

    if (sameThread) {
      $(".chat-head-wrap", el).innerHTML = headHtml;
      const thread = $(".thread", el);
      const lastShown = Number(thread.lastElementChild?.dataset.id || 0);
      const lastNow = c.messages[c.messages.length - 1]?.id || 0;
      if (lastNow !== lastShown) { thread.innerHTML = msgsHtml; thread.scrollTop = thread.scrollHeight; }
      updateAcceptButton(el, c);
      wireHead(el, c);
      return;
    }

    el.innerHTML = `
      <div class="chat-head-wrap">${headHtml}</div>
      <div class="thread">${msgsHtml}</div>
      <div class="chat-compose ${state.config?.whatsapp ? "wa-mode" : ""}">
        ${state.config?.whatsapp ? `<p class="small muted wa-note">${t("The conversation is on WhatsApp. Here you only accept the offer or set the agreed price.")}</p>` : ""}
        <div id="draft-info"></div>
        <textarea id="reply-body" rows="4" maxlength="5000" placeholder="${t("Write your reply…")}"></textarea>
        <div class="toolbar" style="margin:8px 0 0">
          <button class="ai" data-act="draft">${t("✨ Draft reply with AI")}</button>
          <div class="offer-field"><input id="reply-offer" type="number" min="0" step="any" placeholder="${state.config?.whatsapp ? t("Agreed price (optional)") : t("Counter price (optional)")}" /></div>
          <div style="flex:1"></div>
          <button data-act="accept">${t("Accept offer")}</button>
          <button class="primary" data-act="send">${t("Send")}</button>
        </div>
      </div>`;
    const thread = $(".thread", el);
    thread.scrollTop = thread.scrollHeight;
    renderDraftInfo(el, c);
    updateAcceptButton(el, c);
    wireHead(el, c);
    wireCompose(el);
  }

  function updateAcceptButton(el, c) {
    const b = el.querySelector('[data-act="accept"]');
    if (!b) return;
    b.hidden = c.status !== "open";
    b.textContent = c.latest_buyer_offer != null ? t("Accept {price}", { price: money(c.latest_buyer_offer, c.item?.currency) }) : t("Accept / agree price");
  }

  function wireHead(el, c) {
    el.querySelectorAll("[data-open-item]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); SellApp.openEditor(a.dataset.openItem); }));
    el.querySelectorAll(".chat-head [data-act]").forEach((b) => (b.onclick = () => headAction(b.dataset.act, c)));
  }

  async function headAction(act, c) {
    try {
      if (act === "whatsapp") {
        const lines = [
          t("Hi {name}! About: {title}", { name: c.buyer_name, title: c.item?.title || "" }),
          c.status === "agreed" ? t("I accept {price}. You can see how to pay here:", { price: money(c.agreed_price, c.item?.currency) }) : t("Your order page:"),
          location.origin + c.chat_url,
          t("You can pay with Mercado Pago (card, months without interest with participating cards), bank transfer or cash."),
        ];
        window.open(`https://wa.me/${waNumber(c.buyer_contact)}?text=${encodeURIComponent(lines.join("\n"))}`, "_blank", "noopener");
        return;
      }
      if (act === "pickup-yes" || act === "pickup-no") {
        const yes = act === "pickup-yes";
        await api(`/api/chats/${c.id}/pickup`, { method: "POST", body: { confirm: yes } });
        // Tell the buyer on WhatsApp: the app does not send messages by itself.
        if (waNumber(c.buyer_contact)) {
          const msg = yes ? t("Hi {name}! Pickup confirmed: {slot}.", { name: c.buyer_name, slot: c.pickup })
            : t("Hi {name}! I can't make {slot}. Please choose another pickup time here:", { name: c.buyer_name, slot: c.pickup });
          window.open(`https://wa.me/${waNumber(c.buyer_contact)}?text=${encodeURIComponent(`${msg}\n${location.origin}${c.chat_url}`)}`, "_blank", "noopener");
        }
        toast(yes ? t("Pickup confirmed") : t("The buyer will choose another time"));
        loadList();
        return loadThread(c.id);
      }
      if (act === "paid" || act === "unpaid") {
        await api(`/api/chats/${c.id}/paid`, { method: "POST", body: { paid: act === "paid" } });
        toast(act === "paid" ? t("Marked as paid. The buyer sees a receipt on their order page.") : t("Saved"));
        return loadThread(c.id);
      }
      if (act === "copy-link") {
        await navigator.clipboard.writeText(location.origin + c.chat_url);
        return toast(t("Buyer link copied"));
      }
      if (act === "close" || act === "reopen") {
        if (act === "close" && !confirm(t("Close this chat? The buyer will no longer be able to write."))) return;
        await api(`/api/chats/${c.id}/status`, { method: "POST", body: { status: act === "close" ? "closed" : "open" } });
      }
      if (act === "delete") {
        if (!confirm(t("Delete this conversation and all its messages?"))) return;
        await api(`/api/chats/${c.id}`, { method: "DELETE" });
        S.selected = null;
        $("#chat-thread", S.root).innerHTML = `<div class="empty">${(state.config?.whatsapp ? t("Select an offer") : t("Select a conversation"))}</div>`;
        await loadList();
        return updateUnread();
      }
      await loadThread(c.id, { keepCompose: true });
      loadList();
    } catch (err) { toast(err.message); }
  }

  function renderDraftInfo(el, c) {
    const box = $("#draft-info", el);
    const d = S.draft?.convId === c.id ? S.draft : null;
    if (!d) { box.innerHTML = ""; return; }
    if (d.loading) { box.innerHTML = `<div class="draft-info"><span class="spinner"></span> ${t("Drafting a reply…")}</div>`; return; }
    if (d.error) { box.innerHTML = `<div class="draft-info error">${esc(d.error)}</div>`; return; }
    const r = d.draft;
    const label = { answer: t("Answer"), counter: t("Counter-offer"), accept: t("Accept offer"), decline: t("Decline") }[r.action];
    box.innerHTML = `<div class="draft-info">
      <span class="badge ai">${t("AI draft")}</span> <b>${esc(label)}</b>
      ${r.counter_price != null ? ` · ${money(r.counter_price, c.item?.currency)}` : ""}
      <span class="muted"> · ${t("review and edit before sending - nothing has been sent")}</span>
      <div class="small muted" style="margin-top:4px"><b>${t("Why:")}</b> ${esc(r.reasoning)}</div>
      ${r.action === "accept" ? `<div class="small" style="margin-top:4px">${t("To close the deal, click <b>Accept</b> (you can send this text with it).")}</div>` : ""}
    </div>`;
  }

  function wireCompose(el) {
    const body = $("#reply-body", el);
    const offer = $("#reply-offer", el);
    el.querySelectorAll(".chat-compose [data-act]").forEach((b) => (b.onclick = async () => {
      const c = S.detail;
      const act = b.dataset.act;
      if (act === "draft") {
        if (body.value.trim() && !confirm(t("Replace what you have written with an AI draft?"))) return;
        b.disabled = true;
        S.draft = { convId: c.id, loading: true };
        renderDraftInfo(el, c);
        try {
          const r = await api(`/api/chats/${c.id}/draft`, { method: "POST" });
          S.draft = { convId: c.id, draft: r.draft };
          body.value = r.draft.reply;
          offer.value = r.draft.action === "counter" && r.draft.counter_price != null ? r.draft.counter_price : "";
        } catch (err) {
          S.draft = { convId: c.id, error: err.message };
        }
        b.disabled = false;
        renderDraftInfo(el, c);
        body.focus();
      }
      if (act === "send") {
        const text = body.value.trim();
        if (!text) return toast(t("Write a reply first"));
        const price = offer.value === "" ? null : Number(offer.value);
        if (price != null && c.item?.min_price != null && price < c.item.min_price &&
          !confirm(t("Your counter price is below your minimum ({price}). Send anyway?", { price: money(c.item.min_price, c.item.currency) }))) return;
        b.disabled = true;
        try {
          await api(`/api/chats/${c.id}/messages`, {
            method: "POST",
            body: { body: text, offer: price, ai_drafted: S.draft?.convId === c.id && !!S.draft.draft },
          });
          body.value = ""; offer.value = ""; S.draft = null;
          renderDraftInfo(el, c);
          await loadThread(c.id, { keepCompose: true });
          loadList();
          toast(t("Reply sent"));
        } catch (err) { toast(err.message); }
        b.disabled = false;
      }
      if (act === "accept") openAccept(c, body.value.trim());
    }));
  }

  function openAccept(c, typed) {
    const cur = c.item?.currency || "USD";
    const draft = S.draft?.convId === c.id && S.draft.draft?.action === "accept" ? S.draft.draft : null;
    const price = draft?.counter_price ?? c.latest_buyer_offer ?? c.item?.price ?? "";
    const m = openModal(`
      <h2>${t("Accept offer")}</h2>
      <p class="small muted">${t("Marks this chat as agreed. {name} sees the agreed price on their chat page.", { name: esc(c.buyer_name) })}</p>
      <label>${t("Agreed price ({currency})", { currency: esc(cur) })}</label>
      <input id="acc-price" type="number" min="0" step="any" value="${esc(price)}" />
      <p class="small muted" id="acc-floor">${c.item?.min_price != null ? t("Your private minimum: {price}", { price: money(c.item.min_price, cur) }) : ""}</p>
      <label>${t("Message to the buyer (optional, sent with the acceptance)")}</label>
      <textarea id="acc-msg" rows="3" maxlength="5000">${esc(typed || "")}</textarea>
      ${["listed", "draft"].includes(c.item?.status) ? `<label style="display:flex;gap:8px;align-items:center;color:var(--ink)">
        <input type="checkbox" id="acc-reserve" checked style="width:auto" /> ${t("Mark the item as <b>reserved</b> in the store")}</label>` : ""}
      <p><button class="primary" id="acc-go">${t("Accept")}</button></p>`, { narrow: true });
    $("#acc-go", m.el).onclick = async (e) => {
      const body = {
        price: $("#acc-price", m.el).value,
        message: $("#acc-msg", m.el).value.trim(),
        reserve: !!$("#acc-reserve", m.el)?.checked,
        ai_drafted: !!draft && !!$("#acc-msg", m.el).value.trim(),
      };
      e.target.disabled = true;
      try {
        try {
          await api(`/api/chats/${c.id}/accept`, { method: "POST", body });
        } catch (err) {
          if (err.status !== 409 || !confirm(err.message)) throw err;
          await api(`/api/chats/${c.id}/accept`, { method: "POST", body: { ...body, override_min: true } });
        }
        m.close();
        S.draft = null;
        toast(body.reserve ? t("Deal agreed - item marked reserved") : t("Deal agreed"));
        const compose = $("#chat-thread .chat-compose", S.root);
        if (compose && body.message) $("#reply-body", compose).value = "";
        await loadThread(c.id, { keepCompose: true });
        loadList();
        SellApp.refresh();
      } catch (err) { toast(err.message); e.target.disabled = false; }
    };
  }

  // ------------------------------------------------------------ item editor panel
  SellApp.editorPanels.push((modal, item) => {
    const host = modal.el.querySelector("#feature-panels");
    if (!host) return;
    const panel = document.createElement("div");
    panel.className = "panel negotiation-panel";
    panel.innerHTML = `
      <div class="toolbar" style="margin:0"><h3 style="margin:0">${t("Negotiation (private)")}</h3>
        <span class="small muted">${t("Never shown to buyers. The AI reply assistant uses these.")}</span></div>
      <div class="row">
        <div style="flex:1"><label>${t("Lowest price you accept ({currency})", { currency: esc(item.currency) })}</label>
          <input name="min_price" type="number" min="0" step="any" value="${item.min_price ?? ""}" placeholder="${t("e.g. {example}", { example: item.price != null ? Math.round(item.price * 0.85) : "" })}" /></div>
        <div style="flex:3"><label>${t("Negotiation notes")}</label>
          <input name="negotiation_notes" maxlength="1000" value="${esc(item.negotiation_notes || "")}" placeholder="${t("e.g. pickup only, cash, can't ship")}" /></div>
      </div>
      <div class="toolbar" style="margin:10px 0 0">
        <button class="primary" data-save>${t("Save negotiation settings")}</button>
        <span class="small muted" data-chats></span>
      </div>`;
    host.appendChild(panel);
    $("[data-save]", panel).onclick = async () => {
      const min = $('[name="min_price"]', panel).value;
      if (min !== "" && item.price != null && Number(min) > item.price && !confirm(t("Your minimum is higher than the asking price. Save anyway?"))) return;
      try {
        await api(`/api/items/${item.id}`, {
          method: "PATCH",
          body: { min_price: min, negotiation_notes: $('[name="negotiation_notes"]', panel).value.trim() },
        });
        toast(t("Negotiation settings saved"));
      } catch (err) { toast(err.message); }
    };
    api(`/api/chats?item_id=${item.id}`).then((list) => {
      if (!list.length) return;
      const unread = list.reduce((n, c) => n + c.seller_unread, 0);
      const el = $("[data-chats]", panel);
      el.innerHTML = `${list.length === 1 ? t("{n} chat about this item", { n: list.length }) : t("{n} chats about this item", { n: list.length })}${unread ? ` (${t("{n} unread", { n: unread })})` : ""} · <a href="#">${t("open Chats")}</a>`;
      $("a", el).onclick = (e) => {
        e.preventDefault();
        modal.close();
        S.selected = list[0].id;
        document.querySelector('nav .tab[data-view="chats"]')?.click();
      };
    }).catch(() => {});
  });
})();
