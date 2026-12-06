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
  $("#count").textContent = `${items.length} item${items.length === 1 ? "" : "s"}`;
  $("#empty").hidden = shown.length > 0;
  $("#grid").innerHTML = shown.map((i) => `
    <div class="card item" data-id="${i.id}" tabindex="0" role="button">
      <div class="thumb" style="${i.photos[0] ? `background-image:url('${i.photos[0].url}')` : ""}">
        ${i.photos[0] ? "" : "No photo"}
        ${i.status === "reserved" ? '<span class="badge reserved">Reserved</span>' : ""}
      </div>
      <div class="body">
        <p class="title">${esc(i.title || "Untitled")}</p>
        <div class="price">${money(i.price, i.currency)}</div>
        <div class="muted small">${esc(CONDITION_LABELS[i.condition] || "")}${i.category ? " · " + esc(i.category) : ""}</div>
      </div>
    </div>`).join("");
  document.querySelectorAll(".card.item").forEach((c) => {
    c.onclick = () => openItem(c.dataset.id);
    c.onkeydown = (e) => { if (e.target === c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); c.click(); } };
  });
}

async function openItem(id) {
  let item;
  try { item = await api(`/api/public/items/${id}`); } catch { return toast("This item is no longer available"); }
  history.replaceState(null, "", `?item=${id}`);
  const canAsk = item.status === "listed" || item.status === "reserved";
  const m = openModal(`
    <div class="two-col">
      <div>${gallery(item.photos)}</div>
      <div>
        ${item.status !== "listed" ? `<span class="badge ${item.status}">${esc(item.status)}</span>` : ""}
        <h2>${esc(item.title)}</h2>
        <div class="price" style="font-size:24px">${money(item.price, item.currency)}</div>
        <p class="muted small">${esc(CONDITION_LABELS[item.condition] || "")}
          ${item.brand ? " · " + esc(item.brand) : ""}${item.model ? " " + esc(item.model) : ""}</p>
        <p class="desc">${esc(item.description)}</p>
        ${canAsk ? `
        <div class="panel">
          <h3>Interested? Send a message</h3>
          <form id="ask">
            <div class="row">
              <div><label>Your name</label><input name="name" required maxlength="100" /></div>
              <div><label>Email or phone</label><input name="contact" required maxlength="200" /></div>
            </div>
            <label>Message</label>
            <textarea name="message" required maxlength="3000">Hi! Is this still available?</textarea>
            <label>Your offer (optional)</label>
            <input name="offer" type="number" min="0" step="any" placeholder="${item.price ?? ""}" />
            <p><button class="primary" type="submit">Send</button></p>
          </form>
        </div>` : ""}
      </div>
    </div>`);
  m.root.addEventListener("closed", () => history.replaceState(null, "", location.pathname));
  wireGallery(m.el);
  const form = $("#ask", m.el);
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api(`/api/public/items/${id}/inquiries`, { method: "POST", body: Object.fromEntries(new FormData(form)) });
      form.outerHTML = r.chat_url
        ? `<p><b>Thanks! Your message was sent.</b> Follow the conversation and see the seller's replies here
            (bookmark this private link, it is the only way back to your chat):</p>
            <p><a class="btn primary" id="chat-link" href="${esc(safeUrl(r.chat_url))}">Open your chat ↗</a></p>`
        : `<p><b>Thanks! Your message was sent.</b> The seller will contact you soon.</p>`;
    } catch (err) { toast(err.message); }
  };
}

$("#search").addEventListener("input", render);
load();
