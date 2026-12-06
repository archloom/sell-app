// Buyer side of the chat: /chat/<token>. Polls for new seller replies.
(() => {
  const token = location.pathname.split("/").filter(Boolean)[1] || "";
  const base = `/api/public/chats/${encodeURIComponent(token)}`;
  let lastId = 0;
  let info = null;
  let timer = null;

  const fmtTime = (s) => {
    const d = new Date(String(s).replace(" ", "T") + "Z");
    return isNaN(d) ? s : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  };

  function bubble(m, currency) {
    return `<div class="msg ${m.sender === "buyer" ? "me" : "them"}" data-id="${m.id}">
      <div class="bubble">${m.offer != null ? `<div class="offer-tag">${m.sender === "buyer" ? "Your offer" : "Seller's offer"}: ${money(m.offer, currency)}</div>` : ""}${esc(m.body)}</div>
      <div class="meta">${m.sender === "buyer" ? "You" : "Seller"} · ${esc(fmtTime(m.created_at))}</div>
    </div>`;
  }

  function renderHeader() {
    const { item, conversation: c } = info;
    $("#chat-item").innerHTML = item ? `
      <div class="chat-item-row">
        <div class="chat-thumb" style="${item.photo ? `background-image:url('${esc(item.photo)}')` : ""}"></div>
        <div>
          <div><b>${esc(item.title || "Item")}</b> ${item.status !== "listed" ? `<span class="badge ${esc(item.status)}">${esc(item.status)}</span>` : ""}</div>
          <div class="price">${money(item.price, item.currency)}</div>
          <a class="small" href="/?item=${item.id}">View listing</a>
        </div>
      </div>` : `<p class="muted">This item is no longer listed.</p>`;
    $("#chat-banner").innerHTML =
      c.status === "agreed" ? `<div class="chat-banner ok">Deal agreed${c.agreed_price != null ? ` at <b>${money(c.agreed_price, item?.currency)}</b>` : ""}. Use this chat to arrange the handover.</div>`
      : c.status === "closed" ? `<div class="chat-banner closed">The seller has closed this conversation.</div>` : "";
    const form = $("#reply");
    form.hidden = c.status === "closed";
    $(".offer-field", form).hidden = c.status !== "open";
  }

  async function poll() {
    try {
      const data = await api(`${base}?after=${lastId}`);
      const statusChanged = !info || info.conversation.status !== data.conversation.status;
      info = { ...data, messages: undefined };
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
        $("main").innerHTML = `<div class="empty">This chat link is not valid. Check that you copied the whole address.</div>`;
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
