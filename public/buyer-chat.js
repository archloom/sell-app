// Buyer side of the chat: /chat/<token>. Polls for new seller replies.
(() => {
  const token = location.pathname.split("/").filter(Boolean)[1] || "";
  const base = `/api/public/chats/${encodeURIComponent(token)}`;
  let lastId = 0;
  let info = null;
  let timer = null;

  const fmtTime = (s) => {
    const d = new Date(String(s).replace(" ", "T") + "Z");
    return isNaN(d) ? s : d.toLocaleString(I18N.lang === "es" ? "es-MX" : undefined, { dateStyle: "medium", timeStyle: "short" });
  };

  // Item status words as shown to people (the value itself stays English: it is data).
  const ITEM_STATUS = { draft: t("draft"), listed: t("listed"), reserved: t("reserved"), sold: t("sold"), archived: t("archived") };

  function bubble(m, currency) {
    return `<div class="msg ${m.sender === "buyer" ? "me" : "them"}" data-id="${m.id}">
      <div class="bubble">${m.offer != null ? `<div class="offer-tag">${m.sender === "buyer" ? t("Your offer") : t("Seller's offer")}: ${money(m.offer, currency)}</div>` : ""}${esc(m.body)}</div>
      <div class="meta">${m.sender === "buyer" ? t("You") : t("Seller")} · ${esc(fmtTime(m.created_at))}</div>
    </div>`;
  }

  function renderHeader() {
    const { item, conversation: c } = info;
    $("#chat-item").innerHTML = item ? `
      <div class="chat-item-row">
        <div class="chat-thumb" style="${item.photo ? `background-image:url('${esc(item.photo)}')` : ""}"></div>
        <div>
          <div><b>${esc(item.title || t("Item"))}</b> ${item.status !== "listed" ? `<span class="badge ${esc(item.status)}">${esc(ITEM_STATUS[item.status] || item.status)}</span>` : ""}</div>
          <div class="price">${money(item.price, item.currency)}</div>
          <a class="small" href="/?item=${item.id}">${t("View listing")}</a>
        </div>
      </div>` : `<p class="muted">${t("This item is no longer listed.")}</p>`;
    $("#chat-banner").innerHTML =
      c.status === "agreed" ? `<div class="chat-banner ok">${c.agreed_price != null
        ? (info.whatsapp ? t("Deal agreed at <b>{price}</b>.", { price: money(c.agreed_price, item?.currency) }) : t("Deal agreed at <b>{price}</b>. Use this chat to arrange the handover.", { price: money(c.agreed_price, item?.currency) }))
        : t("Deal agreed. Use this chat to arrange the handover.")}</div>`
      : c.status === "closed" ? `<div class="chat-banner closed">${t("The seller has closed this conversation.")}</div>` : "";
    // How to pay: the seller's details arrive only once a price is agreed.
    const p = info.payment;
    if (p && (p.bank_clabe || p.payment_link || p.cash)) $("#chat-banner").innerHTML += `<div class="pay-box">
      <h3>${t("How to pay")}</h3>
      ${p.bank_clabe ? `<dl>
        ${c.agreed_price != null ? `<dt>${t("Amount")}</dt><dd>${money(c.agreed_price, item?.currency)}</dd>` : ""}
        ${p.bank_name ? `<dt>${t("Bank")}</dt><dd>${esc(p.bank_name)}</dd>` : ""}
        ${p.bank_holder ? `<dt>${t("Account holder")}</dt><dd>${esc(p.bank_holder)}</dd>` : ""}
        <dt>CLABE</dt><dd><span id="clabe">${esc(p.bank_clabe)}</span> <button type="button" class="ghost small" id="copy-clabe">${t("Copy CLABE")}</button></dd>
        ${item ? `<dt>${t("Reference")}</dt><dd>${t("Item {id}", { id: item.id })}</dd>` : ""}
      </dl>` : ""}
      ${safeUrl(p.payment_link) ? `<p>${extLink(p.payment_link, t("Pay online ↗"), 'class="btn primary"')}</p>` : ""}
      ${p.cash ? `<p class="small muted">${t("Cash on pickup is also accepted.")}</p>` : ""}
      ${p.payment_notes ? `<p class="small">${esc(p.payment_notes)}</p>` : ""}
    </div>`;
    if (info.whatsapp && c.status !== "closed") {
      const text = `${t("Hi! I'm {name}, about: {title}", { name: c.buyer_name, title: item?.title || "" })}\n${location.href}`;
      $("#chat-banner").innerHTML = `<p><a class="btn primary" id="wa-link" target="_blank" rel="noopener" href="https://wa.me/${esc(info.whatsapp)}?text=${encodeURIComponent(text)}">${t("Talk to the seller on WhatsApp ↗")}</a></p>
        <p class="small muted">${t("The conversation is on WhatsApp. This page shows your offer, whether it was accepted, and how to pay.")}</p>` + $("#chat-banner").innerHTML;
      $("#reply").hidden = true;
      document.title = t("Your order");
      const sub = $("header.top .muted"); if (sub) sub.textContent = t("Your order");
      const note = $("main > p.muted"); if (note) note.textContent = t("Keep this page's address private: it shows your offer and how to pay.");
    }
    const pays = info.payments || [];
    const paid = pays.find((x) => x.status === "approved");
    if (paid || pays.length || info.can_pay_online) $("#chat-banner").innerHTML += `<div class="pay-box">
      ${paid ? `<h3>✅ ${t("Paid: {price}", { price: money(paid.amount, paid.currency) })}</h3><p class="small">${t("The seller has been told. Use this chat to arrange the handover.")}</p>`
        : `${info.can_pay_online ? `<p><button type="button" class="primary" id="pay-online">${t("Pay {price} with Mercado Pago", { price: money(c.agreed_price, item?.currency) })}</button></p>` : ""}
           ${pays[0] ? `<p class="small muted">${t("Last attempt")}: ${esc(payLabel(pays[0].status))}</p>` : ""}`}
    </div>`;
    // Pickup time: the buyer chooses one of the seller's times once the price is agreed.
    if (c.status === "agreed" && (info.pickup || info.pickup_slots?.length)) $("#chat-banner").innerHTML += `<div class="pay-box">
      <h3>📅 ${t("Pickup")}</h3>
      ${info.pickup ? `<p>${t("You chose: <b>{slot}</b>", { slot: esc(info.pickup) })}
        <span class="badge ${info.pickup_ok ? "ready" : "ai"}">${info.pickup_ok ? `✓ ${t("Confirmed by the seller")}` : t("Waiting for the seller to confirm")}</span></p>` : ""}
      ${!info.pickup && info.pickup_slots?.length ? `<p class="small muted">${t("Choose a time. It is final once the seller confirms it.")}</p>` : ""}
      ${info.pickup_slots?.length ? `<form id="pickup-form" class="toolbar" style="margin:0">
        <select name="slot" required><option value="">${t("Choose a time…")}</option>${info.pickup_slots.map((s) => `<option ${s === info.pickup ? "selected" : ""}>${esc(s)}</option>`).join("")}</select>
        <button class="primary small" type="submit">${info.pickup ? t("Change time") : t("Confirm")}</button></form>` : ""}
    </div>`;
    // Receipt: once the seller marks it paid, or Mercado Pago confirms the payment.
    if (info.paid_at || paid) {
      const when = new Date(info.paid_at || String(paid.paid_at || paid.created_at).replace(" ", "T") + "Z");
      $("#chat-banner").innerHTML += `<div class="pay-box receipt" id="receipt">
        <h3>🧾 ${t("Proof of purchase")}</h3>
        <dl>
          <dt>${t("Order")}</dt><dd>#${Number(info.order_no)}</dd>
          <dt>${t("Item")}</dt><dd>${esc(item?.title || "")}</dd>
          <dt>${t("Buyer")}</dt><dd>${esc(c.buyer_name)}</dd>
          <dt>${t("Amount paid")}</dt><dd><b>${money(paid ? paid.amount : c.agreed_price ?? item?.price, paid?.currency || item?.currency)}</b></dd>
          <dt>${t("Date")}</dt><dd>${isNaN(when) ? "" : esc(when.toLocaleDateString(I18N.lang === "es" ? "es-MX" : undefined, { dateStyle: "long" }))}</dd>
          ${info.pickup ? `<dt>${t("Pickup")}</dt><dd>${esc(info.pickup)}${info.pickup_ok ? "" : ` (${t("to confirm")})`}</dd>` : ""}
        </dl>
        <p class="no-print"><button type="button" class="small" id="print-receipt">${t("Print or save as PDF")}</button></p>
      </div>`;
    }
    const printBtn = $("#print-receipt");
    if (printBtn) printBtn.onclick = () => window.print();
    const pickupForm = $("#pickup-form");
    if (pickupForm) pickupForm.onsubmit = async (e) => {
      e.preventDefault();
      try { await api(`${base}/pickup`, { method: "POST", body: { slot: pickupForm.slot.value } }); toast(t("Saved")); info = null; poll(); }
      catch (err) { toast(err.message); }
    };
    const payBtn = $("#pay-online");
    if (payBtn) payBtn.onclick = async () => {
      payBtn.disabled = true;
      try { location.href = (await api(`${base}/pay`, { method: "POST" })).checkout_url; }
      catch (err) { toast(err.message); payBtn.disabled = false; }
    };
    const copy = $("#copy-clabe");
    if (copy) copy.onclick = async () => { try { await navigator.clipboard.writeText(p.bank_clabe); toast(t("Copied")); } catch { /* select by hand */ } };
    const form = $("#reply");
    form.hidden = c.status === "closed" || !!info.whatsapp; // on WhatsApp the buyer writes there, not here
    $(".offer-field", form).hidden = c.status !== "open";
  }

  async function poll() {
    try {
      const data = await api(`${base}?after=${lastId}`);
      const paySig = (d) => JSON.stringify([d?.payments?.map((x) => x.status), d?.can_pay_online, d?.pickup, d?.pickup_ok, d?.paid_at, d?.pickup_slots]);
      const statusChanged = !info || info.conversation.status !== data.conversation.status || paySig(info) !== paySig(data);
      info = { ...data, messages: undefined, whatsapp: data.whatsapp, payment: data.payment ?? info?.payment ?? null };
      if (statusChanged || !$("#chat-item").innerHTML) renderHeader();
      if (data.messages.length) {
        const thread = $("#thread");
        const stick = lastId === 0 || thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
        for (const m of data.messages) {
          if (thread.querySelector(`[data-id="${m.id}"]`)) continue;
          thread.insertAdjacentHTML("beforeend", bubble(m, data.item?.currency));
        }
        lastId = data.messages[data.messages.length - 1].id;
        if (stick) thread.scrollTop = thread.scrollHeight;
      }
    } catch (err) {
      if (err.status === 404) {
        clearInterval(timer);
        $("main").innerHTML = `<div class="empty">${t("This chat link is not valid. Check that you copied the whole address.")}</div>`;
      }
    }
  }

  $("#reply").onsubmit = async (e) => {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector("button[type=submit]");
    const body = Object.fromEntries(new FormData(form));
    if (!body.body.trim()) return;
    btn.disabled = true;
    try {
      await api(`${base}/messages`, { method: "POST", body });
      form.reset();
      await poll();
    } catch (err) { toast(err.message); }
    btn.disabled = false;
  };

  poll();
  timer = setInterval(() => { if (!document.hidden) poll(); }, 5000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
})();
