// Dashboard: how buyers can pay. Bank details are only shown to a buyer in their private chat
// after a price is agreed (see src/settings.js).
$("#pay-settings").onclick = async () => {
  const s = await api("/api/settings");
  const mp = await api("/api/payments");
  const m = openModal(`
    <h2>${t("How buyers pay you")}</h2>
    <p class="small muted">${t("Buyers only see these details in their private chat, after you accept a price.")}</p>
    <form id="pay-form">
      <h3>WhatsApp</h3>
      <input name="whatsapp" inputmode="tel" maxlength="20" value="${esc(s.whatsapp)}" placeholder="52 55 1234 5678" />
      <p class="small muted">${t("Your WhatsApp number. Buyers' offers are saved here and the conversation continues on WhatsApp. Leave it empty to use the built-in chat.")}</p>
      <h3>${t("Bank transfer (SPEI)")}</h3>
      <div class="row">
        <div><label>${t("Bank")}</label><input name="bank_name" maxlength="80" value="${esc(s.bank_name)}" placeholder="BBVA, Banorte, Nu…" /></div>
        <div><label>${t("Account holder")}</label><input name="bank_holder" maxlength="120" value="${esc(s.bank_holder)}" /></div>
      </div>
      <label>${t("CLABE (18 digits)")}</label>
      <input name="bank_clabe" inputmode="numeric" maxlength="40" value="${esc(s.bank_clabe)}" />
      <h3>${t("Payment link (optional)")}</h3>
      <input name="payment_link" type="url" maxlength="300" value="${esc(s.payment_link)}" placeholder="https://mpago.la/…" />
      <p class="small muted">${t("For example a Mercado Pago payment link. The buyer gets a button to open it.")}</p>
      <label style="display:flex;gap:8px;align-items:center;margin-top:10px"><input type="checkbox" name="cash_ok" style="width:auto" ${s.cash_ok === "1" ? "checked" : ""} /> ${t("I also accept cash on pickup")}</label>
      <label style="display:flex;gap:8px;align-items:center;margin-top:6px"><input type="checkbox" name="msi" style="width:auto" ${s.msi === "1" ? "checked" : ""} /> ${t("Tell buyers they can pay with Mercado Pago in months without interest")}</label>
      <label style="display:flex;gap:8px;align-items:center;margin-top:6px"><input type="checkbox" name="show_offers" style="width:auto" ${s.show_offers === "1" ? "checked" : ""} /> ${t("Show the latest offers on each item (amount and date only)")}</label>
      <h3>${t("Selling helpers")}</h3>
      <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="auto_drop" style="width:auto" ${s.auto_drop === "1" ? "checked" : ""} /> ${t("Lower the price by itself when nobody makes an offer")}</label>
      <div class="row">
        <div><label>${t("After this many days without an offer")}</label><input name="drop_days" type="number" min="1" max="90" value="${esc(s.drop_days)}" /></div>
        <div><label>${t("Lower it by (%)")}</label><input name="drop_pct" type="number" min="1" max="50" value="${esc(s.drop_pct)}" /></div>
      </div>
      <p class="small muted">${t("Never below the lowest price you accept for each item. Items without a lowest price are left alone.")}</p>
      <label>${t("Discount for taking 2 or more items (%)")}</label>
      <input name="bundle_pct" type="number" min="0" max="50" value="${esc(s.bundle_pct)}" placeholder="0" />
      <label>${t("Pickup times the buyer can choose (one per line)")}</label>
      <textarea name="pickup_slots" rows="3" maxlength="600" placeholder="${esc(t("e.g. Saturday 10:00–13:00"))}">${esc(s.pickup_slots)}</textarea>
      <label>${t("Note for the buyer (optional)")}</label>
      <textarea name="payment_notes" rows="2" maxlength="500" placeholder="${esc(t("e.g. Send the receipt in this chat"))}">${esc(s.payment_notes)}</textarea>
      <p><button class="primary" type="submit">${t("Save")}</button></p>
    </form>
    <h3>${t("Mercado Pago payments")}</h3>
    ${mp.enabled ? "" : `<p class="small muted">${t("Not connected. Add your Mercado Pago access token as the MP_ACCESS_TOKEN variable to let buyers pay online and to follow each payment here.")}</p>`}
    <div id="mp-list"></div>
    ${mp.enabled ? `<p><button type="button" id="mp-refresh">${t("Check payments now")}</button></p>` : ""}`);
  const list = (rows) => { $("#mp-list", m.el).innerHTML = rows.length ? `<table class="small"><tr><th>${t("Date")}</th><th>${t("Item")}</th><th>${t("Buyer")}</th><th>${t("Amount")}</th><th>${t("Status")}</th><th>${t("You receive")}</th></tr>
    ${rows.map((p) => `<tr><td>${esc(String(p.created_at).slice(0, 16))}</td><td>${esc(p.item_title)}</td><td>${esc(p.buyer_name || "")}<br><span class="muted">${esc(p.buyer_contact || "")}</span></td>
      <td>${money(p.amount, p.currency)}<br><span class="muted">${p.kind === "full" ? t("full price") : t("accepted offer")}</span></td>
      <td><span class="badge ${p.status === "approved" ? "ready" : "ai"}">${esc(payLabel(p.status))}</span></td><td>${p.net_amount != null ? money(p.net_amount, p.currency) : "—"}</td></tr>`).join("")}</table>`
    : `<p class="small muted">${t("No online payments yet.")}</p>`; };
  list(mp.payments);
  const refreshBtn = $("#mp-refresh", m.el);
  if (refreshBtn) refreshBtn.onclick = async () => {
    refreshBtn.disabled = true;
    try { await api("/api/payments/refresh", { method: "POST" }); list((await api("/api/payments")).payments); toast(t("Updated")); }
    catch (err) { toast(err.message); }
    refreshBtn.disabled = false;
  };
  $("#pay-form", m.el).onsubmit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    body.cash_ok = e.target.cash_ok.checked;
    body.msi = e.target.msi.checked;
    body.show_offers = e.target.show_offers.checked;
    body.auto_drop = e.target.auto_drop.checked;
    try { const saved = await api("/api/settings", { method: "PUT", body }); if (state.config) state.config.whatsapp = saved.whatsapp; toast(t("Saved")); m.close(); }
    catch (err) { toast(err.message); }
  };
};
