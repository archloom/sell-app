const STATUSES = ["draft", "listed", "reserved", "sold", "archived"];
// Visible names of the statuses (the values themselves stay in English: they are data).
const STATUS_LABELS = { draft: t("draft"), listed: t("listed"), reserved: t("reserved"), sold: t("sold"), archived: t("archived") };
const FILTER_LABELS = { all: t("All"), draft: t("Draft"), listed: t("Listed"), reserved: t("Reserved"), sold: t("Sold"), archived: t("Archived") };
const CONFIDENCE_LABELS = { high: t("high confidence"), medium: t("medium confidence"), low: t("low confidence") };

// Extension points for feature scripts (public/<feature>.js, loaded after this file):
//   SellApp.editorPanels.push((modal, item) => { ... })  - add a panel to the item editor.
//        Append your panel element to modal.el.querySelector("#feature-panels").
//   SellApp.tabs.push({ id, label, render: async (rootEl) => { ... } }) - add a dashboard tab.
//   SellApp.refresh() - reload stats and the item grid.
window.SellApp = { editorPanels: [], tabs: [], refresh: () => refresh(), openEditor: (id) => openEditor(id) };
const state = { filter: "all", q: "", config: null };

// " · AI spend ≈ $1.23 of $150", from the spend summary sent with /api/me.
function spendText() {
  const s = state.config?.spend;
  if (!s) return "";
  const spent = Number(s.spent_usd).toFixed(2);
  return ` · ${s.budget_usd ? t("AI spend ≈ ${spent} of ${budget}", { spent, budget: s.budget_usd }) : t("AI spend ≈ ${spent}", { spent })}`;
}
let pollTimer = null;

// ------------------------------------------------------------ boot / auth
async function boot() {
  const me = await api("/api/me");
  $("#login").hidden = me.admin;
  $("#app").hidden = !me.admin;
  if (!me.admin) $("#login-form input[name=password]").focus(); // autofocus does not apply to a hidden form
  if (me.admin) {
    state.config = me.config;
    document.body.classList.toggle("wa-on", !!me.config?.whatsapp);
    setupTabs();
    refresh();
  }
}

$("#login-form").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("/api/login", { method: "POST", body: Object.fromEntries(new FormData(e.target)) });
    boot();
  } catch (err) { $("#login-error").textContent = err.message; }
};
// A failed API call that nothing caught (e.g. the session ended in another tab): show the
// login form on 401, otherwise the error message, instead of failing silently.
function showLogin(message) {
  $("#modal-root .close")?.click();
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#login-error").textContent = message;
  $("#login-form input[name=password]").focus();
}
window.addEventListener("unhandledrejection", (e) => {
  const err = e.reason;
  if (!err?.status) return;
  e.preventDefault();
  if (err.status === 401) { if (!$("#app").hidden) showLogin(t("Your session has ended. Please log in again.")); }
  else toast(err.message);
});
$("#logout").onclick = async () => { await api("/api/logout", { method: "POST" }); location.reload(); };

function setupTabs() {
  for (const t of SellApp.tabs) {
    if ($(`nav .tab[data-view="${t.id}"]`)) continue;
    $("nav").insertAdjacentHTML("beforeend", `<button class="tab" data-view="${t.id}">${esc(t.label)}</button>`);
    $("main").insertAdjacentHTML("beforeend", `<section id="view-${t.id}" hidden></section>`);
  }
  document.querySelectorAll("nav .tab").forEach((b) => (b.onclick = () => {
    document.querySelectorAll("nav .tab").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll("main > section").forEach((s) => (s.hidden = s.id !== `view-${b.dataset.view}`));
    if (b.dataset.view === "inquiries") loadInquiries();
    const ext = SellApp.tabs.find((t) => t.id === b.dataset.view);
    if (ext) ext.render($(`#view-${ext.id}`));
  }));
}

async function refresh() {
  await Promise.all([loadStats(), loadItems()]);
}

// ------------------------------------------------------------ dashboard
async function loadStats() {
  const s = await api("/api/stats");
  const c = s.currency;
  $("#stats").innerHTML = [
    [t("Listed"), (s.byStatus.listed || 0) + (s.byStatus.reserved || 0)],
    [t("Drafts"), s.byStatus.draft || 0],
    [t("Sold"), s.byStatus.sold || 0],
    [t("Value listed"), money(s.listedValue, c)],
    [t("Earned"), money(s.soldTotal, c)],
    ...(state.config?.whatsapp ? [] : [[t("Unread messages"), s.unread]]),
  ].map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");
  $("#unread-badge").innerHTML = s.unread ? `<span class="badge sold">${s.unread}</span>` : "";

  $("#status-filter").innerHTML = ["all", ...STATUSES].map((st) =>
    `<button class="tab ${state.filter === st ? "active" : ""}" data-st="${st}">${FILTER_LABELS[st]}</button>`).join(" ");
  document.querySelectorAll("#status-filter button").forEach((b) => (b.onclick = () => { state.filter = b.dataset.st; loadStats(); loadItems(); }));
}

async function loadItems() {
  const params = new URLSearchParams({ status: state.filter, q: state.q });
  const items = await api(`/api/items?${params}`);
  $("#items-empty").hidden = items.length > 0;
  $("#items").innerHTML = items.map((i) => `
    <div class="card item" data-id="${i.id}" tabindex="0" role="button">
      <div class="thumb" style="${i.photos[0] ? `background-image:url('${i.photos[0].url}')` : ""}">
        ${i.photos[0] ? "" : t("No photo")}
        <span class="badge ${esc(i.status)}">${esc(STATUS_LABELS[i.status] || i.status)}</span>
      </div>
      <div class="body">
        <p class="title">${esc(i.title || i.seller_notes || t("Untitled item"))}</p>
        <div class="price">${money(i.status === "sold" && i.sold_price != null ? i.sold_price : i.price, i.currency)}</div>
        <div class="small muted">
          ${AI_BUSY.includes(i.ai_status) ? `<span class="badge ai">${t("AI working…")}</span>` : ""}
          ${i.status === "draft" && i.ai_status === "done" && i.title ? `<span class="badge ready">${t("Ready to review")}</span>` : ""}
          ${i.ai_status === "failed" && !i.title ? `<span class="badge failed">${t("AI failed")}</span>` : ""}
          ${i.status !== "draft" && (i.views || i.wa_clicks) ? `<span class="interest" title="${t("People who opened it · taps on WhatsApp · taps on Buy")}">👁 ${i.views || 0} · 💬 ${i.wa_clicks || 0} · 🛒 ${i.buy_clicks || 0}</span>` : ""}
          ${i.unread && !state.config?.whatsapp ? `<span class="badge sold">${i.unread === 1 ? t("1 new msg") : t("{n} new msg", { n: i.unread })}</span>` : ""}
        </div>
      </div>
    </div>`).join("");
  document.querySelectorAll("#items .card").forEach((c) => {
    c.onclick = () => openEditor(c.dataset.id);
    c.onkeydown = (e) => { if (e.target === c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); c.click(); } };
  });
  // While the AI works on an item, refresh the list so its card fills in by itself.
  clearTimeout(listTimer);
  if (items.some((i) => AI_BUSY.includes(i.ai_status))) {
    listTimer = setTimeout(() => { if (!$("#modal-root").firstElementChild) refresh(); else loadItems(); }, 5000);
  }
}
const AI_BUSY = ["queued", "researching", "writing"];
let listTimer;

// ------------------------------------------------------------ quick add: photos only
// One drop = one item (or one item per photo). No form: the autopilot does the rest.
async function quickAdd(files) {
  const sort = $("#quick-sort").checked;
  files = files.filter((f) => f.type.startsWith("image/")).slice(0, sort ? 30 : 12);
  if (!files.length) return;
  const zone = $("#quick-drop");
  if (sort) {
    // One upload: the server asks the AI which photos belong together and makes one item per group.
    zone.classList.add("busy");
    const fd = new FormData();
    files.forEach((f) => fd.append("photos", f));
    try {
      const r = await api("/api/items/bulk", { method: "POST", body: fd });
      toast(r.items.length === 1 ? t("1 item added. The AI is working on it (1–3 minutes).")
        : t("{n} items added. The AI is working on them (1–3 minutes).", { n: r.items.length }));
    } catch (err) { toast(err.message); }
    zone.classList.remove("busy");
    $("input[type=file]", zone).value = "";
    return refresh();
  }
  const groups = $("#quick-split").checked ? files.map((f) => [f]) : [files];
  zone.classList.add("busy");
  let created = 0, problem = "";
  for (const group of groups) {
    const fd = new FormData();
    group.forEach((f) => fd.append("photos", f));
    fd.append("run_ai", "true");
    try {
      const item = await api("/api/items", { method: "POST", body: fd });
      created++;
      if (item.ai_error) problem = t(item.ai_error);
    } catch (err) { problem = err.message; }
  }
  zone.classList.remove("busy");
  $("input[type=file]", zone).value = "";
  toast(problem || (created === 1
    ? t("1 item added. The AI is working on it (1–3 minutes).")
    : t("{n} items added. The AI is working on them (1–3 minutes).", { n: created })));
  refresh();
}
dropzone($("#quick-add"), quickAdd);

let qTimer;
$("#q").addEventListener("input", (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { state.q = e.target.value; loadItems(); }, 250); });

// ------------------------------------------------------------ new item
function dropzone(root, onFiles) {
  const dz = $(".dropzone", root);
  const input = $("input[type=file]", root);
  dz.onclick = () => input.click();
  input.onchange = () => onFiles([...input.files]);
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("over"); };
  dz.ondragleave = () => dz.classList.remove("over");
  dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove("over"); onFiles([...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"))); };
  // Take a photo with the device camera (phones open the rear camera; computers show a file chooser).
  const cam = document.createElement("div");
  cam.className = "camera-row";
  cam.innerHTML = `<button type="button" class="camera-btn">📸 ${t("Take a photo")}</button><input type="file" accept="image/*" capture="environment" hidden />`;
  dz.after(cam);
  const camInput = $("input", cam);
  $("button", cam).onclick = () => camInput.click();
  camInput.onchange = () => { onFiles([...camInput.files]); camInput.value = ""; };
}

$("#new-item").onclick = () => {
  let files = [];
  const m = openModal(`
    <h2>${t("New item")}</h2>
    <p class="muted small">${t("Add photos (front, back, labels/serial numbers, any damage) and anything you know. The AI agents will identify the item, research prices online, and write the listing.")}</p>
    <div class="dropzone">📷 ${t("Click or drop photos here")}<input type="file" accept="image/*" multiple hidden /></div>
    <div class="thumbs" id="previews"></div>
    <label>${t("What is it? Anything the buyer should know? (optional)")}</label>
    <textarea id="notes" placeholder="${esc(t("e.g. Sony noise-cancelling headphones, bought 2023, small scratch on left cup, includes case and cable"))}"></textarea>
    <label style="display:flex;gap:8px;align-items:center;color:var(--ink)"><input type="checkbox" id="run-ai" checked style="width:auto" /> ${t("Generate the listing with AI right away")}</label>
    <p><button class="primary" id="create">${t("Create item")}</button></p>`, { narrow: true });

  dropzone(m.el, (fs) => {
    files = files.concat(fs).slice(0, 12);
    $("#previews", m.el).innerHTML = files.map((f) => `<div class="t" style="background-image:url('${URL.createObjectURL(f)}')"></div>`).join("");
  });

  $("#create", m.el).onclick = async (e) => {
    const notes = $("#notes", m.el).value.trim();
    const runAi = $("#run-ai", m.el).checked;
    if (runAi && !files.length && !notes) return toast(t("Add a photo or a description first"));
    e.target.disabled = true;
    e.target.innerHTML = `<span class="spinner"></span> ${t("Uploading…")}`;
    const fd = new FormData();
    files.forEach((f) => fd.append("photos", f));
    fd.append("seller_notes", notes);
    fd.append("run_ai", String(runAi));
    try {
      const item = await api("/api/items", { method: "POST", body: fd });
      m.close();
      refresh();
      openEditor(item.id);
    } catch (err) {
      toast(err.message);
      e.target.disabled = false;
      e.target.textContent = t("Create item");
    }
  };
};

// ------------------------------------------------------------ item editor
async function openEditor(id) {
  clearInterval(pollTimer);
  const item = await api(`/api/items/${id}`);
  const run = item.runs[0];
  const m = openModal(`
    <div class="two-col">
      <div>
        <div id="gal">${gallery(item.photos, { removable: true })}</div>
        <p class="small muted" style="margin:6px 0">${t('Click a thumbnail, then <a href="#" id="make-cover">make it the cover</a>.')}</p>
        ${state.config?.cutout && item.photos.length ? `<p style="margin:6px 0"><button type="button" class="ai" id="make-pretty">✨ ${t("White background")}</button>
          <span class="small muted">${t("Cuts out the selected photo and makes it the cover. The original stays.")}</span></p>` : ""}
        <div class="dropzone" style="padding:12px">${t("+ Add photos")}<input type="file" accept="image/*" multiple hidden /></div>
        ${item.inquiries.length ? `<div class="panel"><h3>${t("Messages ({n})", { n: item.inquiries.length })}</h3>
          ${item.inquiries.map(inquiryHtml).join("")}</div>` : ""}
      </div>
      <form id="f">
        <div class="row">
          <div style="flex:2"><label>${t("Status")}</label><select name="status">${STATUSES.map((s) => `<option value="${s}" ${s === item.status ? "selected" : ""}>${STATUS_LABELS[s]}</option>`).join("")}</select></div>
          <div><label>${t("Condition")}</label><select name="condition">${Object.entries(CONDITION_LABELS).map(([k, v]) => `<option value="${k}" ${k === item.condition ? "selected" : ""}>${v}</option>`).join("")}</select></div>
        </div>
        <label>${t("Title")}</label><input name="title" value="${esc(item.title)}" maxlength="140" />
        <div class="row">
          <div><label>${t("Price")}</label><input name="price" type="number" step="any" min="0" value="${item.price ?? ""}" /></div>
          <div><label>${t("Currency")}</label><input name="currency" value="${esc(item.currency)}" maxlength="3" /></div>
          <div id="sold-wrap" ${item.status === "sold" ? "" : "hidden"}><label>${t("Sold for")}</label><input name="sold_price" type="number" step="any" min="0" value="${item.sold_price ?? ""}" /></div>
        </div>
        ${item.price_low != null ? `<p class="small muted" style="margin:4px 0">${t("AI market range: {low} – {high}", { low: money(item.price_low, item.currency), high: money(item.price_high, item.currency) })}</p>` : ""}
        <div class="row">
          <div><label>${t("Category")}</label><input name="category" value="${esc(item.category)}" /></div>
          <div><label>${t("Brand")}</label><input name="brand" value="${esc(item.brand)}" /></div>
          <div><label>${t("Model")}</label><input name="model" value="${esc(item.model)}" /></div>
        </div>
        <label>${t("Description")}</label><textarea name="description" rows="9">${esc(item.description)}</textarea>
        <label>${t("Keywords (comma separated)")}</label><input name="keywords" value="${esc(item.keywords.join(", "))}" />
        <label>${t("Private notes (only you see these; the AI reads them)")}</label><textarea name="seller_notes" rows="3">${esc(item.seller_notes)}</textarea>
        <div class="toolbar" style="margin-top:14px">
          ${item.status === "draft" ? `<button type="button" class="primary" id="publish">${t("Publish to my store")}</button>` : ""}
          <button class="${item.status === "draft" ? "" : "primary"}" type="submit">${t("Save")}</button>
          <button type="button" id="copy">${t("Copy listing text")}</button>
          ${["listed", "reserved", "sold"].includes(item.status) ? `<a class="btn" href="/?item=${item.id}" target="_blank">${t("Store page ↗")}</a>` : ""}
          <div style="flex:1"></div>
          <button type="button" class="danger ghost" id="del">${t("Delete")}</button>
        </div>
      </form>
    </div>
    <div class="panel ai" id="ai-panel"></div>
    <div id="feature-panels"></div>`);

  m.root.addEventListener("closed", () => { clearInterval(pollTimer); refresh(); });
  wireGallery(m.el);
  const form = $("#f", m.el);
  form.status.onchange = () => ($("#sold-wrap", m.el).hidden = form.status.value !== "sold");

  // photos
  dropzone(m.el, async (files) => {
    if (!files.length) return;
    const fd = new FormData();
    files.forEach((f) => fd.append("photos", f));
    toast(t("Uploading…"));
    await api(`/api/items/${id}/photos`, { method: "POST", body: fd });
    m.close(); openEditor(id);
  });
  m.el.querySelectorAll("[data-remove]").forEach((b) => (b.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm(t("Delete this photo?"))) return;
    await api(`/api/photos/${b.dataset.remove}`, { method: "DELETE" });
    m.close(); openEditor(id);
  }));
  const pretty = $("#make-pretty", m.el);
  if (pretty) pretty.onclick = async () => {
    const active = $(".thumbs .t.active", m.el);
    if (!active) return;
    pretty.disabled = true;
    pretty.textContent = t("Working…");
    try { await api(`/api/photos/${active.dataset.id}/pretty`, { method: "POST" }); toast(t("Done. The new photo is the cover.")); m.close(); openEditor(id); }
    catch (err) { toast(err.message); pretty.disabled = false; pretty.textContent = `✨ ${t("White background")}`; }
  };
  $("#make-cover", m.el).onclick = async (e) => {
    e.preventDefault();
    const active = $(".thumbs .t.active", m.el);
    if (!active) return;
    await api(`/api/photos/${active.dataset.id}/cover`, { method: "POST" });
    m.close(); openEditor(id);
  };

  // save / delete / copy
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/api/items/${id}`, { method: "PATCH", body: Object.fromEntries(new FormData(form)) });
      toast(t("Saved"));
      refresh();
    } catch (err) { toast(err.message); }
  };
  const publish = $("#publish", m.el);
  if (publish) publish.onclick = async () => {
    try {
      const body = Object.fromEntries(new FormData(form));
      delete body.status;
      await api(`/api/items/${id}`, { method: "PATCH", body });
      await api(`/api/items/${id}/publish`, { method: "POST" });
      toast(t("Published. It is now on your store page."));
      m.close();
      openEditor(id);
    } catch (err) { toast(err.message); }
  };
  $("#del", m.el).onclick = async () => {
    if (!confirm(t("Delete this item, its photos and messages?"))) return;
    await api(`/api/items/${id}`, { method: "DELETE" });
    m.close();
  };
  $("#copy", m.el).onclick = async () => {
    const f = Object.fromEntries(new FormData(form));
    const text = `${f.title}\n${money(f.price, f.currency)}\n${t("Condition")}: ${CONDITION_LABELS[f.condition]}\n\n${f.description}${f.keywords ? `\n\n${f.keywords.split(",").map((k) => "#" + k.trim().replace(/\s+/g, "")).join(" ")}` : ""}`;
    await navigator.clipboard.writeText(text);
    toast(t("Copied - paste it into any marketplace"));
  };

  m.el.querySelectorAll("[data-read]").forEach((b) => (b.onclick = async () => {
    await api(`/api/inquiries/${b.dataset.read}`, { method: "PATCH", body: { is_read: true } });
    b.closest(".inq").classList.remove("unread"); b.remove();
  }));

  renderAi(m, item, run);
  for (const panel of SellApp.editorPanels) {
    try { panel(m, item); } catch (err) { console.error(err); }
  }
}

// ------------------------------------------------------------ AI panel
function renderAi(m, item, run) {
  const panel = $("#ai-panel", m.el);
  const busy = run && ["queued", "researching", "writing"].includes(run.status);
  const stepCls = (name) => {
    const order = ["researching", "writing", "done"];
    if (!run) return "";
    const cur = order.indexOf(run.status === "queued" ? "researching" : run.status);
    const me = order.indexOf(name);
    if (run.status === "failed") return "";
    return me < cur ? "ok" : me === cur ? (name === "done" ? "ok" : "on") : "";
  };

  panel.innerHTML = `
    <div class="toolbar" style="margin:0">
      <h3 style="margin:0">✨ ${t("AI listing assistant")}</h3>
      <span class="small muted">${esc(state.config?.model || "")}${spendText()} · ${t("prices in {currency}", { currency: esc(state.config?.currency || "") })} · ${esc(state.config?.language || "")}</span>
    </div>
    ${run ? `<div class="steps">
        <span class="step ${stepCls("researching")}">${t("1. Identify & research prices")} ${run.status === "researching" || run.status === "queued" ? '<span class="spinner"></span>' : ""}</span>
        <span class="step ${stepCls("writing")}">${t("2. Write listing")} ${run.status === "writing" ? '<span class="spinner"></span>' : ""}</span>
        <span class="step ${stepCls("done")}">${t("3. Ready to review")}</span>
      </div>` : `<p class="small muted">${t("The research agent identifies your item from the photos and searches the web for comparable sold listings. The listing agent then writes the title and description and suggests a price.")}</p>`}
    ${run?.status === "failed" ? `<p class="error">${t("Failed: {error}", { error: esc(t(run.error || "")) })}</p>` : ""}
    ${busy ? `<p class="small muted">${t("This usually takes 1–3 minutes. You can close this window; it keeps running.")}${run.auto ? " " + t("When it finishes, the item is filled in for you.") : ""}</p>` : ""}
    ${run?.result ? suggestionHtml(run, item) : ""}
    ${run?.status === "writing" && run.research ? `<details open><summary>${t("Research notes so far")}</summary><pre class="notes">${esc(run.research)}</pre></details>` : ""}
    <div class="row" style="align-items:flex-end;margin-top:10px">
      <div style="flex:3"><label>${t("Extra instructions (optional)")}</label><input id="extra" placeholder="${esc(t('e.g. "It is the 256GB version", "price to sell fast", "write it in Spanish"'))}" /></div>
      <div style="flex:1"><button class="ai" id="run-ai" ${busy ? "disabled" : ""} style="width:100%;justify-content:center">${run ? t("Run again") : t("Generate listing")}</button></div>
    </div>`;

  $("#run-ai", panel).onclick = async (e) => {
    e.target.disabled = true;
    try {
      const newRun = await api(`/api/items/${item.id}/ai`, { method: "POST", body: { extra_notes: $("#extra", panel).value } });
      renderAi(m, item, newRun);
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };

  const answerRun = $("#answer-run", panel);
  if (answerRun) answerRun.onclick = async () => {
    const qs = run.result.questions_for_seller;
    const answers = [...panel.querySelectorAll("[data-answer]")]
      .filter((i) => i.value.trim()).map((i) => `${qs[i.dataset.answer]} ${i.value.trim()}`).join("\n");
    if (!answers) return toast(t("Type at least one answer first."));
    answerRun.disabled = true;
    try {
      const newRun = await api(`/api/items/${item.id}/ai`, { method: "POST", body: { answers, auto: "replace" } });
      // Keep the open form in step, so saving it meanwhile does not drop the answers.
      const notes = $("[name=seller_notes]", m.el);
      if (notes) notes.value = [notes.value.trim(), answers].filter(Boolean).join("\n");
      toast(t("Thanks. The AI is rewriting the listing with your answers."));
      renderAi(m, item, newRun);
    } catch (err) { toast(err.message); answerRun.disabled = false; }
  };

  panel.querySelectorAll("[data-apply]").forEach((b) => (b.onclick = async () => {
    const fields = { all: [], text: ["title", "description", "category", "brand", "model", "condition", "keywords"], price: ["price", "price_low", "price_high", "currency"] }[b.dataset.apply];
    await api(`/api/runs/${run.id}/apply`, { method: "POST", body: { fields } });
    toast(t("Applied to item"));
    m.close();
    openEditor(item.id);
  }));

  clearInterval(pollTimer);
  if (busy) {
    pollTimer = setInterval(async () => {
      if (!document.body.contains(panel)) return clearInterval(pollTimer);
      const fresh = await api(`/api/runs/${run.id}`);
      if (fresh.status === "done" && fresh.auto) { clearInterval(pollTimer); m.close(); return openEditor(item.id); }
      if (fresh.status !== run.status) renderAi(m, item, fresh);
    }, 2500);
  }
}

function suggestionHtml(run, item) {
  const r = run.result;
  const c = r.currency || item.currency;
  return `
    <div class="panel" style="background:#fff;margin-top:8px">
      <div class="toolbar" style="margin:0 0 6px">
        <b>${t("Suggestion")}</b>
        <span class="badge ${r.confidence === "high" ? "listed" : r.confidence === "medium" ? "reserved" : "sold"}">${CONFIDENCE_LABELS[r.confidence] || t("{level} confidence", { level: esc(r.confidence) })}</span>
        ${run.applied ? `<span class="badge listed">${t("applied")}</span>` : ""}
        <div style="flex:1"></div>
        <button class="ai" data-apply="all">${t("Apply all")}</button>
        <button data-apply="text">${t("Apply text only")}</button>
        <button data-apply="price">${t("Apply price only")}</button>
      </div>
      <div class="pricebar">
        <div><small>${t("Suggested")}</small><b>${money(r.price_suggested, c)}</b></div>
        <div><small>${t("Quick sale")}</small><b>${money(r.quick_sale_price, c)}</b></div>
        <div><small>${t("Market range")}</small><b>${money(r.price_low, c)} – ${money(r.price_high, c)}</b></div>
      </div>
      <p class="small"><b>${t("Why:")}</b> ${esc(r.pricing_rationale)}</p>
      <h3 style="margin-top:14px">${esc(r.title)}</h3>
      <p class="small muted">${esc(r.brand)} ${esc(r.model)} · ${esc(r.category)} · ${esc(CONDITION_LABELS[r.condition])}</p>
      <p class="desc small">${esc(r.description)}</p>
      <p class="small muted">${r.keywords.map((k) => `#${esc(k)}`).join(" ")}</p>
      <div class="extras small">
        ${r.questions_for_seller?.length ? `<div class="answers"><h4>${t("Optional: answer to sell faster")}</h4>
          ${r.questions_for_seller.map((q, n) => `<label>${esc(q)}<input data-answer="${n}" placeholder="${esc(t("Short answer, or leave empty"))}" /></label>`).join("")}
          <button type="button" class="ai" id="answer-run">${t("Update the listing with my answers")}</button></div>` : ""}
        ${r.photo_tips?.length ? `<div><h4>${t("Photos worth adding")}</h4><ul>${r.photo_tips.map((q) => `<li>${esc(q)}</li>`).join("")}</ul></div>` : ""}
        ${r.buyer_faq?.length ? `<div><h4>${t("Questions buyers will ask")}</h4><dl>${r.buyer_faq.map((q) => `<dt>${esc(q.question)}</dt><dd>${esc(q.answer)}</dd>`).join("")}</dl></div>` : ""}
        ${r.shipping_note || r.social_caption ? `<div>${r.shipping_note ? `<h4>${t("Shipping")}</h4><p>${esc(r.shipping_note)}</p>` : ""}
          ${r.social_caption ? `<h4>${t("Caption to share")}</h4><p>${esc(r.social_caption)}</p>` : ""}</div>` : ""}
      </div>
      ${r.comparables?.length ? `<details open><summary>${t("Comparable listings ({n})", { n: r.comparables.length })}</summary>
        <table><tr><th>${t("Listing")}</th><th>${t("Price")}</th><th>${t("Type")}</th><th>${t("Source")}</th></tr>
        ${r.comparables.map((x) => `<tr><td>${extLink(x.url, x.title)}</td>
          <td>${money(x.price, c)}</td><td>${x.sold ? t("Sold") : t("Asking")}</td><td>${esc(x.source)}</td></tr>`).join("")}
        </table></details>` : ""}
      ${run.sources?.length ? `<details><summary>${t("Pages the research agent searched ({n})", { n: run.sources.length })}</summary><ul class="small">
        ${run.sources.map((s) => `<li>${extLink(s.url, s.title || s.url)}</li>`).join("")}</ul></details>` : ""}
      ${run.research ? `<details><summary>${t("Full research notes")}</summary><pre class="notes">${esc(run.research)}</pre></details>` : ""}
      ${run.usage ? `<details><summary>${t("Usage")}</summary><pre class="notes">${esc(JSON.stringify(run.usage, null, 2))}</pre></details>` : ""}
    </div>`;
}

// ------------------------------------------------------------ inquiries
function inquiryHtml(q) {
  return `<div class="inq ${q.is_read ? "" : "unread"}" data-id="${q.id}">
    <div class="meta">${esc(q.name)} · <a href="${esc(/@/.test(q.contact) ? `mailto:${q.contact}` : `tel:${String(q.contact).replace(/[^\d+]/g, "")}`)}">${esc(q.contact)}</a> · ${esc(q.created_at)} UTC
      ${q.offer != null ? ` · <b>${t("Offer: {amount}", { amount: money(q.offer, q.currency || "USD") })}</b>` : ""}
      ${q.item_title !== undefined ? ` · <a href="#" data-open="${q.item_id}">${esc(q.item_title || t("item"))}</a>` : ""}</div>
    <div class="desc">${esc(q.message)}</div>
    <div>${q.is_read ? "" : `<button class="ghost small" data-read="${q.id}">${t("Mark read")}</button>`}
      ${q.item_title !== undefined ? `<button class="ghost small danger" data-delq="${q.id}">${t("Delete")}</button>` : ""}</div>
  </div>`;
}

async function loadInquiries() {
  const list = await api("/api/inquiries");
  const root = $("#inquiries");
  root.innerHTML = list.length ? list.map(inquiryHtml).join("") : `<div class="empty">${t("No messages yet. Buyers can message you from the store page.")}</div>`;
  root.querySelectorAll("[data-read]").forEach((b) => (b.onclick = async () => {
    await api(`/api/inquiries/${b.dataset.read}`, { method: "PATCH", body: { is_read: true } });
    loadInquiries(); loadStats();
  }));
  root.querySelectorAll("[data-delq]").forEach((b) => (b.onclick = async () => {
    if (!confirm(t("Delete this message?"))) return;
    await api(`/api/inquiries/${b.dataset.delq}`, { method: "DELETE" });
    loadInquiries(); loadStats();
  }));
  root.querySelectorAll("[data-open]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); openEditor(a.dataset.open); }));
}

window.addEventListener("load", boot); // after feature scripts have registered
