// Marketplace versions: per-site titles/descriptions in the item editor, plus "posted on" badges
// in the item grid. Uses the SellApp hooks from admin.js and helpers from common.js.
(() => {
  const css = `
  .mp-panel .mp-picks { display: flex; flex-wrap: wrap; gap: 6px 16px; margin: 8px 0; }
  .mp-panel .mp-picks label { display: inline-flex; align-items: center; gap: 6px; margin: 0; color: var(--ink); font-size: 14px; }
  .mp-panel .mp-picks input { width: auto; }
  .mp-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(380px, 1fr)); gap: 14px; margin-top: 12px; }
  .mp-card { border: 1px solid var(--line); border-radius: var(--radius); padding: 14px; background: #fff; }
  .mp-card.posted { border-color: #b9dcc7; }
  .mp-card .mp-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .mp-card .mp-head h4 { margin: 0; font-size: 15px; }
  .mp-card .mp-lbl { display: flex; justify-content: space-between; align-items: baseline; }
  .mp-card .count { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .mp-card .count.over { color: var(--bad); font-weight: 700; }
  .mp-card .mp-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  .mp-card .mp-actions button { padding: 6px 10px; font-size: 13px; }
  .mp-card .mp-post { display: flex; gap: 8px; align-items: center; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--line); }
  .mp-card .mp-post label { display: inline-flex; gap: 6px; align-items: center; margin: 0; color: var(--ink); white-space: nowrap; }
  .mp-card .mp-post input[type=checkbox] { width: auto; }
  .badge.mp-posted { background: #e2f1e8; color: var(--accent); margin: 2px 2px 0 0; }
  @media (max-width: 820px) { .mp-cards { grid-template-columns: 1fr; } }`;
  document.head.insertAdjacentHTML("beforeend", `<style id="marketplaces-css">${css}</style>`);

  let marketsCache = null;
  const loadMarkets = async () => (marketsCache ||= await api("/api/marketplaces"));

  async function copyText(text, msg) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand("copy"); ta.remove();
    }
    toast(msg);
  }

  // ---------------------------------------------------------- editor panel
  SellApp.editorPanels.push((modal, item) => {
    const host = modal.el.querySelector("#feature-panels");
    if (!host) return;
    const panel = document.createElement("div");
    panel.className = "panel mp-panel";
    panel.id = "marketplace-panel";
    panel.innerHTML = `<h3>${t("Marketplace versions")}</h3><p class="small muted"><span class="spinner"></span> ${t("Loading…")}</p>`;
    host.appendChild(panel);
    let timer = null;
    const stop = () => clearInterval(timer);
    modal.root.addEventListener("closed", stop);

    async function load() {
      const data = await api(`/api/items/${item.id}/marketplaces`);
      marketsCache = data.marketplaces;
      render(data);
    }

    function render({ marketplaces, versions, run }) {
      const running = run?.status === "running";
      const byId = Object.fromEntries(marketplaces.map((m) => [m.id, m]));
      const selected = running ? new Set(run.marketplaces) : null;
      panel.innerHTML = `
        <div class="toolbar" style="margin:0">
          <h3 style="margin:0">${t("Marketplace versions")}</h3>
          <span class="small muted">${t("One title and description per site, within its limits")}</span>
        </div>
        ${marketplaces.length ? `
        <div class="mp-picks">
          ${marketplaces.map((m) => `<label><input type="checkbox" value="${esc(m.id)}"
            ${!selected || selected.has(m.id) ? "checked" : ""} ${running ? "disabled" : ""} />
            ${esc(m.name)} <span class="small muted">(${t("{n} chars", { n: m.titleLimit })}${m.language !== state.config?.language ? `, ${esc(m.language)}` : ""})</span></label>`).join("")}
        </div>
        <div class="toolbar" style="margin:0">
          <button class="ai" id="mp-generate" ${running ? "disabled" : ""}>
            ${running ? `<span class="spinner"></span> ${t("Writing versions…")}` : versions.length ? t("Regenerate selected") : t("Generate versions")}</button>
          ${running ? `<span class="small muted">${t("Usually under a minute. You can close this window.")}</span>` : ""}
          ${run?.status === "failed" ? `<span class="error small">${t("Failed: {error}", { error: esc(t(run.error)) })}</span>` : ""}
        </div>
        ${versions.length && !running ? `<p class="small muted" style="margin:6px 0 0">${t("Regenerating replaces the title and description of the selected sites; prices, posted status and URLs are kept.")}</p>` : ""}`
        : `<p class="small muted">${t("No marketplaces enabled. Check the MARKETPLACES setting.")}</p>`}
        <div class="mp-cards">${versions.map((v) => cardHtml(v, byId[v.marketplace])).join("")}</div>`;

      const gen = panel.querySelector("#mp-generate");
      if (gen) gen.onclick = async () => {
        const ids = [...panel.querySelectorAll(".mp-picks input:checked")].map((i) => i.value);
        if (!ids.length) return toast(t("Select at least one marketplace"));
        gen.disabled = true;
        try {
          await api(`/api/items/${item.id}/marketplaces/generate`, { method: "POST", body: { marketplaces: ids } });
          await load();
        } catch (err) { toast(err.message); gen.disabled = false; }
      };

      panel.querySelectorAll(".mp-card").forEach((card) => wireCard(card, versions.find((v) => String(v.id) === card.dataset.id), byId));

      stop();
      if (running) {
        timer = setInterval(async () => {
          if (!document.body.contains(panel)) return stop();
          try {
            const fresh = await api(`/api/marketplace-runs/${run.id}`);
            if (fresh.status !== "running") {
              stop();
              await load();
              if (fresh.status === "done") toast(t("Marketplace versions ready"));
            }
          } catch (err) { console.error(err); }
        }, 2000);
      }
    }

    function cardHtml(v, m) {
      const name = m?.name || v.marketplace;
      const tags = v.extra?.hashtags || [];
      return `<div class="mp-card ${v.posted ? "posted" : ""}" data-id="${v.id}">
        <div class="mp-head">
          <h4>${esc(name)}</h4>
          ${v.posted ? `<span class="badge listed">${t("posted")}</span>` : ""}
          ${m ? `<span class="small muted">${esc(m.language)}</span>` : `<span class="badge">${t("not enabled")}</span>`}
        </div>
        <div class="mp-lbl"><label>${t("Title")}</label><span class="count" data-count="title"></span></div>
        <input name="title" value="${esc(v.title)}" />
        <div class="mp-lbl"><label>${t("Description")}</label><span class="count" data-count="description"></span></div>
        <textarea name="description" rows="7">${esc(v.description)}</textarea>
        ${tags.length ? `<p class="small muted" style="margin:6px 0 0">${tags.map((t) => "#" + esc(t)).join(" ")}</p>` : ""}
        <div class="row" style="align-items:flex-end">
          <div><label>${t("Price ({currency})", { currency: esc(item.currency) })}</label><input name="price" type="number" step="any" min="0" value="${v.price ?? ""}" /></div>
          <div style="flex:2">${v.extra?.category_suggestion ? `<label>${t("Suggested category")}</label><div class="small" style="padding:8px 0">${esc(v.extra.category_suggestion)}</div>` : ""}</div>
        </div>
        ${v.extra?.notes ? `<p class="small muted" style="margin:6px 0 0"><b>${t("Tip:")}</b> ${esc(v.extra.notes)}</p>` : ""}
        <div class="mp-actions">
          <button type="button" data-copy="title">${t("Copy title")}</button>
          <button type="button" data-copy="description">${t("Copy description")}</button>
          <button type="button" data-copy="all">${t("Copy all")}</button>
          <div style="flex:1"></div>
          <button type="button" class="primary" data-save>${t("Save")}</button>
        </div>
        <div class="mp-post">
          <label><input type="checkbox" name="posted" ${v.posted ? "checked" : ""} /> ${t("Posted")}</label>
          <input name="posted_url" placeholder="${t("Listing URL (https://…)")}" value="${esc(v.posted_url)}" />
          ${safeUrl(v.posted_url) ? extLink(v.posted_url, "↗", `class="btn" title="${t("Open listing")}"`) : ""}
        </div>
      </div>`;
    }

    function wireCard(card, v, byId) {
      const m = byId[v.marketplace];
      const f = (n) => card.querySelector(`[name="${n}"]`);
      const counter = (field, limit) => {
        const el = card.querySelector(`[data-count="${field}"]`);
        const n = f(field).value.length;
        el.textContent = limit ? `${n} / ${limit}` : `${n}`;
        el.classList.toggle("over", !!limit && n > limit);
      };
      const updateCounts = () => { counter("title", m?.titleLimit); counter("description", m?.descriptionLimit); };
      f("title").addEventListener("input", updateCounts);
      f("description").addEventListener("input", updateCounts);
      updateCounts();

      const tags = () => (v.extra?.hashtags || []).map((t) => "#" + t).join(" ");
      const descText = () => f("description").value.trim() + (tags() ? `\n\n${tags()}` : "");
      card.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => {
        const what = b.dataset.copy;
        if (what === "title") return copyText(f("title").value, t("Title copied"));
        if (what === "description") return copyText(descText(), t("Description copied"));
        const price = f("price").value;
        copyText(`${f("title").value}\n${price !== "" ? money(Number(price), item.currency) + "\n" : ""}\n${descText()}`, t("Listing copied"));
      }));

      const save = async (body, msg) => {
        try {
          const fresh = await api(`/api/marketplace-versions/${v.id}`, { method: "PATCH", body });
          Object.assign(v, fresh);
          toast(msg);
          return true;
        } catch (err) { toast(err.message); return false; }
      };
      card.querySelector("[data-save]").onclick = () => save({
        title: f("title").value, description: f("description").value, price: f("price").value,
        posted_url: f("posted_url").value, posted: f("posted").checked,
      }, t("Saved"));
      f("posted").onchange = async () => {
        const ok = await save({ posted: f("posted").checked, posted_url: f("posted_url").value },
          f("posted").checked ? t("Marked as posted on {name}", { name: m?.name || v.marketplace }) : t("Marked as not posted"));
        if (!ok) { f("posted").checked = !f("posted").checked; return; }
        card.classList.toggle("posted", v.posted);
        const head = card.querySelector(".mp-head");
        head.querySelector(".badge.listed")?.remove();
        if (v.posted) head.querySelector("h4").insertAdjacentHTML("afterend", `<span class="badge listed">${t("posted")}</span>`);
      };
    }

    load().catch((err) => { panel.innerHTML = `<h3>${t("Marketplace versions")}</h3><p class="error small">${esc(err.message)}</p>`; });
  });

  // ---------------------------------------------------------- "posted on" badges in the item grid
  const grid = document.getElementById("items");
  let badgeTimer;
  async function addPostedBadges() {
    try {
      const [markets, posted] = await Promise.all([loadMarkets(), api("/api/marketplaces/posted")]);
      const label = Object.fromEntries(markets.map((m) => [m.id, m.short || m.name]));
      grid.querySelectorAll(".card.item[data-id]").forEach((card) => {
        const ids = posted[card.dataset.id];
        const slot = card.querySelector(".body .small.muted");
        if (!ids?.length || !slot || slot.querySelector(".mp-posted")) return;
        slot.insertAdjacentHTML("beforeend", ids.map((id) => `<span class="badge mp-posted" title="${t("Posted on {name}", { name: esc(label[id] || id) })}">${esc(label[id] || id)}</span>`).join(""));
      });
    } catch (err) {
      if (err.status !== 401) console.error(err);
    }
  }
  if (grid) {
    new MutationObserver(() => { clearTimeout(badgeTimer); badgeTimer = setTimeout(addPostedBadges, 50); })
      .observe(grid, { childList: true });
  }
})();
