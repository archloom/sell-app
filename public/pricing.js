// Price tracking, AI price re-checks and the Insights tab.
// Uses the extension hooks from admin.js (SellApp.editorPanels / SellApp.tabs) and helpers from common.js.
(() => {
  // ------------------------------------------------------------ styles (injected, scoped to .pz-*)
  const css = `
  .pz-root { --pz-surface:#fff; --pz-series:#257de0; --pz-grid:#e7e7e7; --pz-axis:#c2c2c2; --pz-ink:#191919; --pz-ink-2:#666; }
  .pz-chart { position: relative; width: 100%; }
  .pz-chart svg { display: block; overflow: visible; }
  .pz-chart text { font: 12px system-ui, -apple-system, "Segoe UI", sans-serif; fill: var(--pz-ink-2); font-variant-numeric: tabular-nums; }
  .pz-chart text.pz-val { fill: var(--pz-ink); font-weight: 600; }
  .pz-chart .pz-hit { fill: transparent; cursor: default; outline: none; }
  .pz-chart .pz-hit:hover + .pz-mark, .pz-chart .pz-hit:focus + .pz-mark { opacity: .78; }
  .pz-tip { position: fixed; z-index: 60; pointer-events: none; background: #fff; border: 1px solid rgba(11,11,11,.10);
    box-shadow: 0 4px 16px rgba(0,0,0,.10); border-radius: 8px; padding: 6px 10px; font-size: 12px; color: var(--muted); max-width: 240px; }
  .pz-tip b { display: block; font-size: 14px; color: var(--ink); }
  .pz-tip .k { display: inline-block; width: 12px; height: 2px; background: #257de0; vertical-align: middle; margin-right: 6px; }
  .pz-card { background: var(--card); border-radius: var(--radius); box-shadow: var(--shadow); padding: 16px 20px; margin-bottom: 18px; }
  .pz-card h3 { margin: 0; font-size: 15px; }
  .pz-card .sub { margin: 2px 0 10px; font-size: 13px; color: var(--muted); }
  .pz-cols { display: grid; grid-template-columns: 1.4fr 1fr; gap: 18px; }
  @media (max-width: 900px) { .pz-cols { grid-template-columns: 1fr; } }
  .pz-stat-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .pz-banner { display: flex; gap: 12px; align-items: center; background: #fbf3e8; border: 1px solid #f0dcc2; border-radius: var(--radius);
    padding: 10px 14px; margin-bottom: 16px; font-size: 14px; }
  .pz-banner .spacer { flex: 1; }
  .pz-rec { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .pz-num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .pz-apply-row { display: flex; gap: 8px; align-items: center; margin-top: 10px; flex-wrap: wrap; }
  .pz-apply-row input { width: 120px; }
  .pz-panel .pricebar div { min-width: 110px; }
  details.pz-table summary { margin-top: 6px; }
  details.pz-table table { margin-top: 6px; }
  .pz-table td.n, .pz-table th.n, .pz-stale td.n, .pz-stale th.n { text-align: right; font-variant-numeric: tabular-nums; }
  .pz-stale td { vertical-align: middle; }
  .pz-stale a { cursor: pointer; }
  `;
  document.head.insertAdjacentHTML("beforeend", `<style id="pricing-css">${css}</style>`);

  const SERIES = "#257de0"; // categorical slot 1 (validated against the white chart surface)
  const BUSY = ["queued", "researching", "deciding"];
  const SOURCE_LABELS = { manual: t("Edited by you"), ai: t("AI listing applied"), recheck: t("Re-check applied") };
  const REC = {
    keep: { label: t("Keep price"), cls: "" },
    drop: { label: t("Drop price"), cls: "reserved" },
    raise: { label: t("Raise price"), cls: "listed" },
  };
  const CONF_CLS = { high: "listed", medium: "reserved", low: "sold" };
  const CONF_LABELS = { high: t("high confidence"), medium: t("medium confidence"), low: t("low confidence") };
  // Status codes stay as data (CSS class, API value); only the visible word is translated.
  const STATUS_LABELS = { draft: t("draft"), listed: t("listed"), reserved: t("reserved"), sold: t("sold"), archived: t("archived") };
  const LOCALE = I18N.lang === "es" ? "es-MX" : undefined; // same rule as money() in common.js

  const parseDate = (s) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(" ", "T") + "Z");
  const fmtDate = (s) => parseDate(s).toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric" });
  // Counted phrases: one key for the singular and one for the plural, so each can be translated properly.
  const nSales = (n) => (n === 1 ? t("{n} sale", { n }) : t("{n} sales", { n }));
  const nOffers = (n) => (n === 1 ? t("{n} offer", { n }) : t("{n} offers", { n }));
  const nMessages = (n) => (n === 1 ? t("{n} message", { n }) : t("{n} messages", { n }));
  const svgEl = (tag, attrs = {}) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const compact = (v, c) => {
    if (Math.abs(v) < 10000) return money(v, c);
    try { return new Intl.NumberFormat(LOCALE, { style: "currency", currency: c, notation: "compact", maximumFractionDigits: 1 }).format(v); }
    catch { return String(v); }
  };

  // ------------------------------------------------------------ tooltip (one shared element, textContent only)
  let tipEl;
  function showTip(evt, value, label, { key = false } = {}) {
    if (!tipEl) { tipEl = document.createElement("div"); tipEl.className = "pz-tip"; document.body.appendChild(tipEl); }
    tipEl.replaceChildren();
    const b = document.createElement("b");
    if (key) { const k = document.createElement("span"); k.className = "k"; b.appendChild(k); }
    b.appendChild(document.createTextNode(value));
    const l = document.createElement("div");
    l.textContent = label;
    tipEl.append(b, l);
    tipEl.hidden = false;
    let x, y;
    if (evt.clientX != null && evt.type !== "focus") { x = evt.clientX; y = evt.clientY; }
    else { const r = evt.target.getBoundingClientRect(); x = r.left + r.width / 2; y = r.top; }
    const w = tipEl.offsetWidth, h = tipEl.offsetHeight;
    tipEl.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, x + 12))}px`;
    tipEl.style.top = `${Math.max(8, y - h - 12)}px`;
  }
  const hideTip = () => tipEl && (tipEl.hidden = true);

  // Re-draw a chart at its container's width (so text stays 12px at any size).
  function mount(el, draw) {
    let last = 0;
    const render = () => {
      const w = Math.floor(el.clientWidth);
      if (!w || w === last) return;
      last = w;
      el.replaceChildren(draw(w));
    };
    new ResizeObserver(render).observe(el);
    render();
  }

  function niceTicks(max, count = 4) {
    if (!(max > 0)) return [0, 1];
    const raw = max / count;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
    const ticks = [];
    for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(v);
    if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
    return ticks;
  }

  // Path for a bar with 4px rounded data-end and a square baseline end.
  function colPath(x, y, w, h) {
    const r = Math.min(4, w / 2, h);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }
  function rowPath(x, y, w, h) {
    const r = Math.min(4, h / 2, w);
    return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  }

  // ------------------------------------------------------------ column chart (revenue by month)
  function columnChart(data, { currency, height = 220 }) {
    return (W) => {
      const m = { t: 22, r: 8, b: 26, l: 56 };
      const H = height, pw = W - m.l - m.r, ph = H - m.t - m.b;
      const max = Math.max(0, ...data.map((d) => d.value));
      const ticks = niceTicks(max);
      const top = ticks[ticks.length - 1];
      const y = (v) => m.t + ph - (v / top) * ph;
      const band = pw / data.length;
      const bw = Math.min(24, band * 0.6);
      const svg = svgEl("svg", { width: W, height: H, role: "img", "aria-label": t("Revenue by month, column chart") });

      for (const tick of ticks) { // not "t": that is the translate function
        svg.appendChild(svgEl("line", { x1: m.l, x2: W - m.r, y1: y(tick), y2: y(tick), stroke: tick === 0 ? "var(--pz-axis)" : "var(--pz-grid)", "stroke-width": 1, "shape-rendering": "crispEdges" }));
        const tx = svgEl("text", { x: m.l - 8, y: y(tick) + 4, "text-anchor": "end" });
        tx.textContent = top >= 10000 ? compact(tick, currency) : money(tick, currency);
        svg.appendChild(tx);
      }
      // Direct labels: only the highest month and the latest month.
      const maxIdx = data.findIndex((d) => d.value === max && max > 0);
      const labelIdx = new Set([maxIdx, data.length - 1].filter((i) => i >= 0 && data[i].value > 0));
      data.forEach((d, i) => {
        const cx = m.l + band * i + band / 2;
        const hit = svgEl("rect", { class: "pz-hit", x: m.l + band * i, y: m.t, width: band, height: ph, tabindex: 0, "aria-label": `${d.label}: ${money(d.value, currency)}` });
        const tipLabel = `${d.long} · ${nSales(d.count)}`;
        hit.addEventListener("pointermove", (e) => showTip(e, money(d.value, currency), tipLabel));
        hit.addEventListener("focus", (e) => showTip(e, money(d.value, currency), tipLabel));
        hit.addEventListener("pointerleave", hideTip);
        hit.addEventListener("blur", hideTip);
        svg.appendChild(hit);
        if (d.value > 0) {
          const h = Math.max(1, y(0) - y(d.value));
          svg.appendChild(svgEl("path", { class: "pz-mark", d: colPath(cx - bw / 2, y(0) - h, bw, h), fill: SERIES, "pointer-events": "none" }));
        } else {
          svg.appendChild(svgEl("g", { class: "pz-mark" }));
        }
        if (labelIdx.has(i)) {
          const v = svgEl("text", { x: cx, y: y(d.value) - 6, "text-anchor": "middle", class: "pz-val" });
          v.textContent = compact(d.value, currency);
          svg.appendChild(v);
        }
        const lx = svgEl("text", { x: cx, y: H - 8, "text-anchor": "middle" });
        lx.textContent = d.label;
        svg.appendChild(lx);
      });
      return svg;
    };
  }

  // ------------------------------------------------------------ horizontal bars (sales by category)
  function barChart(data, { currency }) {
    return (W) => {
      const rowH = 30, labelW = Math.min(150, Math.max(90, W * 0.32)), valW = 70;
      const H = data.length * rowH + 4;
      const pw = Math.max(40, W - labelW - valW);
      const max = Math.max(1, ...data.map((d) => d.revenue));
      const bh = 14;
      const svg = svgEl("svg", { width: W, height: H, role: "img", "aria-label": t("Sales by category, bar chart") });
      svg.appendChild(svgEl("line", { x1: labelW, x2: labelW, y1: 0, y2: H, stroke: "var(--pz-axis)", "stroke-width": 1, "shape-rendering": "crispEdges" }));
      data.forEach((d, i) => {
        const yy = i * rowH + 2;
        const hit = svgEl("rect", { class: "pz-hit", x: 0, y: yy, width: W, height: rowH, tabindex: 0, "aria-label": `${d.category}: ${money(d.revenue, currency)}` });
        const tipLabel = `${d.category} · ${nSales(d.count)}`;
        hit.addEventListener("pointermove", (e) => showTip(e, money(d.revenue, currency), tipLabel));
        hit.addEventListener("focus", (e) => showTip(e, money(d.revenue, currency), tipLabel));
        hit.addEventListener("pointerleave", hideTip);
        hit.addEventListener("blur", hideTip);
        svg.appendChild(hit);
        const w = Math.max(d.revenue > 0 ? 2 : 0, (d.revenue / max) * pw);
        svg.appendChild(svgEl("path", { class: "pz-mark", d: rowPath(labelW, yy + (rowH - bh) / 2, w, bh), fill: SERIES, "pointer-events": "none" }));
        const name = d.category.length > 20 ? d.category.slice(0, 19) + "…" : d.category;
        const l = svgEl("text", { x: labelW - 8, y: yy + rowH / 2 + 4, "text-anchor": "end" });
        l.textContent = name;
        svg.appendChild(l);
        const v = svgEl("text", { x: labelW + w + 6, y: yy + rowH / 2 + 4, class: "pz-val" });
        v.textContent = compact(d.revenue, currency);
        svg.appendChild(v);
      });
      return svg;
    };
  }

  // ------------------------------------------------------------ step line (price history)
  function priceLine(history, { currency, height = 150, endAt = null, endLabel = t("Today") }) {
    return (W) => {
      const m = { t: 14, r: 64, b: 24, l: 52 };
      const H = height, pw = W - m.l - m.r, ph = H - m.t - m.b;
      const pts = history.map((h) => ({ ...h, t: parseDate(h.created_at).getTime() }));
      const now = endAt ? parseDate(endAt).getTime() : Date.now();
      const t0 = pts[0].t, t1 = Math.max(now, t0 + 86400000);
      const x = (t) => m.l + ((t - t0) / (t1 - t0)) * pw;
      const prices = pts.map((p) => p.price);
      // Round y range: 3 ticks on a clean step that leaves some air around the prices.
      const pMin = Math.min(...prices), pMax = Math.max(...prices);
      const raw = Math.max((pMax - pMin) * 0.75, pMax * 0.1, 1);
      const mag = 10 ** Math.floor(Math.log10(raw));
      const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((v) => v >= raw);
      let lo = Math.max(0, Math.floor((pMin - step * 0.25) / step) * step);
      let hi = Math.ceil((pMax + step * 0.25) / step) * step;
      if (hi - lo < 2 * step) hi = lo + 2 * step;
      const y = (v) => m.t + ph - ((v - lo) / (hi - lo)) * ph;
      const svg = svgEl("svg", { width: W, height: H, role: "img", "aria-label": t("Price history, step line chart") });

      // grid: 3 horizontal hairlines with price ticks
      for (let v = lo; v <= hi + step * 0.001; v += step) {
        const k = v === lo ? 0 : 1;
        svg.appendChild(svgEl("line", { x1: m.l, x2: m.l + pw, y1: y(v), y2: y(v), stroke: k === 0 ? "var(--pz-axis)" : "var(--pz-grid)", "stroke-width": 1, "shape-rendering": "crispEdges" }));
        const tx = svgEl("text", { x: m.l - 8, y: y(v) + 4, "text-anchor": "end" });
        tx.textContent = money(v, currency);
        svg.appendChild(tx);
      }
      // x labels: first change and today
      for (const [time, label, anchor] of [[t0, fmtDate(history[0].created_at), "start"], [t1, endLabel, "end"]]) {
        const tx = svgEl("text", { x: x(time), y: H - 6, "text-anchor": anchor });
        tx.textContent = label;
        svg.appendChild(tx);
      }
      // step-after path, extended to today
      let d = `M${x(pts[0].t)},${y(pts[0].price)}`;
      for (let i = 1; i < pts.length; i++) d += `H${x(pts[i].t)}V${y(pts[i].price)}`;
      d += `H${x(t1)}`;
      svg.appendChild(svgEl("path", { d, fill: "none", stroke: SERIES, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
      for (const p of pts) {
        svg.appendChild(svgEl("circle", { cx: x(p.t), cy: y(p.price), r: 4, fill: SERIES, stroke: "var(--pz-surface)", "stroke-width": 2 }));
      }
      // end label: current price
      const last = pts[pts.length - 1];
      const end = svgEl("text", { x: x(t1) + 8, y: y(last.price) + 4, class: "pz-val" });
      end.textContent = money(last.price, last.currency || currency);
      svg.appendChild(end);

      // crosshair snapping to the nearest price change
      const cross = svgEl("line", { y1: m.t, y2: m.t + ph, stroke: "var(--pz-axis)", "stroke-width": 1, visibility: "hidden", "pointer-events": "none" });
      svg.appendChild(cross);
      const overlay = svgEl("rect", { x: m.l, y: m.t, width: pw, height: ph, fill: "transparent", tabindex: 0, "aria-label": t("Price history; use the table below for all values") });
      const at = (p) => {
        const prev = pts[pts.indexOf(p) - 1];
        const change = prev ? ` (${p.price > prev.price ? "+" : ""}${money(p.price - prev.price, currency)})` : ` (${t("first price")})`;
        return [money(p.price, p.currency || currency), `${fmtDate(p.created_at)} · ${SOURCE_LABELS[p.source] || p.source}${change}`];
      };
      overlay.addEventListener("pointermove", (e) => {
        const px = e.clientX - svg.getBoundingClientRect().left;
        const p = pts.reduce((a, b) => (Math.abs(x(b.t) - px) < Math.abs(x(a.t) - px) ? b : a));
        cross.setAttribute("x1", x(p.t)); cross.setAttribute("x2", x(p.t)); cross.setAttribute("visibility", "visible");
        const [v, l] = at(p);
        showTip(e, v, l, { key: true });
      });
      overlay.addEventListener("focus", (e) => { const [v, l] = at(last); showTip(e, v, l, { key: true }); });
      const leave = () => { cross.setAttribute("visibility", "hidden"); hideTip(); };
      overlay.addEventListener("pointerleave", leave);
      overlay.addEventListener("blur", leave);
      svg.appendChild(overlay);
      return svg;
    };
  }

  function historyTable(history, currency) {
    return `<details class="pz-table"><summary>${t("Price history as a table ({n})", { n: history.length })}</summary>
      <table><tr><th>${t("Date")}</th><th class="n">${t("Price")}</th><th>${t("Change by")}</th></tr>
      ${history.slice().reverse().map((h) => `<tr><td>${esc(fmtDate(h.created_at))}</td><td class="n">${money(h.price, h.currency || currency)}</td><td>${esc(SOURCE_LABELS[h.source] || h.source)}</td></tr>`).join("")}
      </table></details>`;
  }

  // ------------------------------------------------------------ recommendation summary (shared)
  function recBadges(check) {
    const r = check.result;
    const rec = REC[r.recommendation] || { label: r.recommendation, cls: "" };
    return `<span class="pz-rec"><span class="badge ${rec.cls}">${esc(rec.label)}</span>
      <span class="badge ${CONF_CLS[r.confidence] || ""}">${CONF_LABELS[r.confidence] || t("{level} confidence", { level: esc(r.confidence) })}</span>
      ${check.applied ? `<span class="badge listed">${t("applied")}</span>` : ""}</span>`;
  }
  const canApply = (check, item) => check?.result?.new_price != null && !check.applied && check.result.new_price !== item.price;

  async function applyCheck(check, price) {
    await api(`/api/price-checks/${check.id}/apply`, { method: "POST", body: price != null ? { price } : {} });
    toast(t("New price applied"));
  }

  // ------------------------------------------------------------ editor panel
  let panelTimer = null;
  SellApp.editorPanels.push((modal, item) => {
    const host = modal.el.querySelector("#feature-panels");
    const panel = document.createElement("div");
    panel.className = "panel pz-panel pz-root";
    host.appendChild(panel);
    clearInterval(panelTimer);
    load();

    async function load() {
      let data;
      try { data = await api(`/api/items/${item.id}/pricing`); }
      catch (err) { panel.innerHTML = `<p class="error">${esc(err.message)}</p>`; return; }
      render(data);
    }

    function render(data) {
      const check = data.checks[0];
      const busy = check && BUSY.includes(check.status);
      const closed = ["sold", "archived"].includes(item.status);
      const live = ["listed", "reserved"].includes(item.status);
      const cur = item.currency;
      panel.innerHTML = `
        <div class="toolbar" style="margin:0 0 6px">
          <h3 style="margin:0">${t("Price tracking")}</h3>
          <span class="small muted">${live && data.days_listed != null ? `${data.days_listed === 1 ? t("Listed {n} day", { n: data.days_listed }) : t("Listed {n} days", { n: data.days_listed })} · ` : ""}${nMessages(data.inquiries)} · ${nOffers(data.offers)}${data.best_offer != null ? ` (${t("best {price}", { price: money(data.best_offer, cur) })})` : ""}</span>
          ${data.stale ? `<span class="badge reserved">${t("No sale after {days}+ days", { days: data.price_check_days })}</span>` : ""}
          <div style="flex:1"></div>
          <button class="ai" id="pz-recheck" ${busy || closed ? "disabled" : ""} title="${closed ? t("Only for items that are not sold or archived") : t("Searches the market again and recommends keep, drop or raise")}">
            ${busy ? `<span class="spinner"></span> ${t("Checking…")}` : t("Re-check price")}</button>
        </div>
        ${data.history.length ? `<div class="pz-chart" id="pz-history" aria-hidden="false"></div>${historyTable(data.history, cur)}`
          : `<p class="small muted">${t("No price yet. Set a price and save to start the history.")}</p>`}
        <div id="pz-check">${closed && !check ? `<p class="small muted" style="margin:8px 0 0">${t("Price re-checks are for items that are still for sale.")}</p>` : checkHtml(check, data)}</div>`;

      const soldAt = item.status === "sold" && item.sold_at ? item.sold_at : null;
      if (data.history.length) mount(panel.querySelector("#pz-history"), priceLine(data.history, { currency: cur, endAt: soldAt, endLabel: soldAt ? t("Sold {date}", { date: fmtDate(soldAt) }) : t("Today") }));

      panel.querySelector("#pz-recheck").onclick = async (e) => {
        e.target.disabled = true;
        try {
          await api(`/api/items/${item.id}/price-check`, { method: "POST" });
          load();
        } catch (err) { toast(err.message); e.target.disabled = false; }
      };
      const applyBtn = panel.querySelector("#pz-apply");
      if (applyBtn) applyBtn.onclick = async () => {
        const price = Number(panel.querySelector("#pz-new-price").value);
        if (!Number.isFinite(price) || price < 0) return toast(t("Enter a valid price"));
        applyBtn.disabled = true;
        try {
          await applyCheck(check, price);
          modal.close();
          SellApp.openEditor(item.id); // reload the form so it shows the new price
        } catch (err) { toast(err.message); applyBtn.disabled = false; }
      };

      clearInterval(panelTimer);
      if (busy) {
        panelTimer = setInterval(async () => {
          if (!document.body.contains(panel)) return clearInterval(panelTimer);
          const fresh = await api(`/api/price-checks/${check.id}`).catch(() => null);
          if (fresh && fresh.status !== check.status) { clearInterval(panelTimer); load(); }
        }, 2500);
      }
    }

    function checkHtml(check, data) {
      if (!check) {
        return `<p class="small muted" style="margin:8px 0 0">${t("The re-check agent searches the web for current comparables, looks at how long the item has been listed, the messages and offers you got, and its price history, then recommends keeping, dropping or raising the price. Nothing changes until you apply it.")}</p>`;
      }
      const when = `<span class="small muted">${check.trigger === "auto" ? t("Automatic check") : t("Check")} · ${esc(fmtDate(check.created_at))}</span>`;
      if (BUSY.includes(check.status)) {
        const st = (name, label) => {
          const order = ["researching", "deciding"];
          const curIdx = order.indexOf(check.status === "queued" ? "researching" : check.status);
          const me = order.indexOf(name);
          return `<span class="step ${me < curIdx ? "ok" : me === curIdx ? "on" : ""}">${label} ${me === curIdx ? '<span class="spinner"></span>' : ""}</span>`;
        };
        return `<div class="steps">${st("researching", t("1. Research current market"))}${st("deciding", t("2. Recommend a price"))}</div>
          <p class="small muted">${t("This usually takes 1–3 minutes. You can close this window; it keeps running.")}</p>`;
      }
      if (check.status === "failed") return `<p class="error small">${t("Last re-check failed:")} ${esc(check.error)}</p>${when}`;
      const r = check.result;
      if (!r) return "";
      const cur = item.currency;
      const showApply = r.new_price != null && !check.applied;
      return `
        <div class="panel" style="background:#fff;margin-top:10px">
          <div class="toolbar" style="margin:0 0 6px"><b>${t("Latest re-check")}</b> ${recBadges(check)}<div style="flex:1"></div>${when}</div>
          <div class="pricebar">
            <div><small>${t("Price at check")}</small><b>${money(check.context?.current_price, cur)}</b></div>
            <div><small>${t("Recommended")}</small><b>${r.new_price != null ? money(r.new_price, cur) : t("Keep")}</b></div>
            ${check.context?.current_price && r.new_price != null ? `<div><small>${t("Change")}</small><b>${r.new_price >= check.context.current_price ? "+" : ""}${Math.round((r.new_price / check.context.current_price - 1) * 100)}%</b></div>` : ""}
          </div>
          <p class="small"><b>${t("Why:")}</b> ${esc(r.rationale)}</p>
          <p class="small"><b>${t("Market:")}</b> ${esc(r.market_summary)}</p>
          ${showApply ? `<div class="pz-apply-row"><label style="margin:0">${t("New price")}</label>
            <input type="number" step="any" min="0" id="pz-new-price" value="${esc(r.new_price)}" />
            <button class="primary" id="pz-apply">${t("Apply new price")}</button>
            <span class="small muted">${t("Current: {price}", { price: money(item.price, cur) })}</span></div>` : ""}
          ${check.sources?.length ? `<details><summary>${t("Pages searched ({n})", { n: check.sources.length })}</summary><ul class="small">
            ${check.sources.map((s) => `<li>${extLink(s.url, s.title || s.url)}</li>`).join("")}</ul></details>` : ""}
          ${check.research ? `<details><summary>${t("Research notes")}</summary><pre class="notes">${esc(check.research)}</pre></details>` : ""}
          ${check.usage ? `<details><summary>${t("Usage")}</summary><pre class="notes">${esc(JSON.stringify(check.usage, null, 2))}</pre></details>` : ""}
        </div>`;
    }
  });

  // ------------------------------------------------------------ Insights tab
  let insightsTimer = null;
  SellApp.tabs.push({ id: "insights", label: t("Insights"), render: renderInsights });

  async function renderInsights(root) {
    root.classList.add("pz-root");
    if (!root.firstChild) root.innerHTML = `<p class="muted">${t("Loading…")}</p>`;
    else root.style.opacity = ".6"; // keep the previous frame while refetching
    let s;
    try { s = await api("/api/insights"); }
    catch (err) { root.style.opacity = ""; root.innerHTML = `<p class="error">${esc(err.message)}</p>`; return; }
    root.style.opacity = "";
    const c = s.currency;
    const pct = (r) => (r == null ? "—" : `${Math.round(r * 100)}%`);
    const months = s.revenue_by_month.map((m) => {
      const d = new Date(`${m.month}-01T00:00:00Z`);
      const short = d.toLocaleDateString(LOCALE, { month: "short", timeZone: "UTC" });
      return {
        label: d.getUTCMonth() === 0 || m === s.revenue_by_month[0] ? `${short} ’${String(d.getUTCFullYear()).slice(2)}` : short,
        long: d.toLocaleDateString(LOCALE, { month: "long", year: "numeric", timeZone: "UTC" }),
        value: m.revenue, count: m.count, month: m.month,
      };
    });
    const periodRevenue = months.reduce((a, m) => a + m.value, 0);

    root.innerHTML = `
      <div class="stats">
        <div class="stat"><div class="k">${t("Earned, last {n} months", { n: months.length })}</div><div class="v">${money(periodRevenue, c)}</div>
          <div class="pz-stat-sub">${nSales(months.reduce((a, m) => a + m.count, 0))} · ${t("{total} all time", { total: money(s.revenue_total, c) })}</div></div>
        <div class="stat"><div class="k">${t("Avg. days to sell")}</div><div class="v">${s.avg_days_to_sell == null ? "—" : Math.round(s.avg_days_to_sell)}</div>
          <div class="pz-stat-sub">${t("from listing to sale")} · ${nSales(s.days_to_sell_n)}</div></div>
        <div class="stat"><div class="k">${t("Sold vs. asking")}</div><div class="v">${pct(s.sold_vs_asking.ratio)}</div>
          <div class="pz-stat-sub">${s.sold_vs_asking.n ? t("of the final asking price · {pct} of the first", { pct: pct(s.sold_vs_first_asking.ratio) }) : t("no sales with both prices yet")}</div></div>
        <div class="stat"><div class="k">${t("Listed value")}</div><div class="v">${money(s.listed_value, c)}</div>
          <div class="pz-stat-sub">${s.listed_count === 1 ? t("{n} item listed or reserved", { n: s.listed_count }) : t("{n} items listed or reserved", { n: s.listed_count })}</div></div>
        <div class="stat"><div class="k">${t("Need a price check")}</div><div class="v">${s.stale.length}</div>
          <div class="pz-stat-sub">${t("listed over {days} days, unsold", { days: s.price_check_days })}</div></div>
      </div>
      <div class="pz-cols">
        <div class="pz-card"><h3>${t("Revenue by month")}</h3><p class="sub">${t("Sold price (or asking price if not recorded), by month of sale, {currency}", { currency: esc(c) })}</p>
          ${s.sold_count ? `<div class="pz-chart" id="pz-rev"></div>` : `<p class="empty" style="padding:40px 0">${t("No sales yet. Mark an item as sold to see revenue here.")}</p>`}
          <details class="pz-table"><summary>${t("Show as table")}</summary><table><tr><th>${t("Month")}</th><th class="n">${t("Sales")}</th><th class="n">${t("Revenue")}</th></tr>
            ${months.slice().reverse().map((m) => `<tr><td>${esc(m.long)}</td><td class="n">${m.count}</td><td class="n">${money(m.value, c)}</td></tr>`).join("")}</table></details>
        </div>
        <div class="pz-card"><h3>${t("Sales by category")}</h3><p class="sub">${t("Revenue from sold items, all time")}</p>
          ${s.sales_by_category.length ? `<div class="pz-chart" id="pz-cat"></div>` : `<p class="empty" style="padding:40px 0">${t("No sales yet.")}</p>`}
          <details class="pz-table"><summary>${t("Show as table")}</summary><table><tr><th>${t("Category")}</th><th class="n">${t("Sales")}</th><th class="n">${t("Revenue")}</th></tr>
            ${s.sales_by_category.map((r) => `<tr><td>${esc(r.category)}</td><td class="n">${r.count}</td><td class="n">${money(r.revenue, c)}</td></tr>`).join("")}</table></details>
        </div>
      </div>
      <div class="pz-card">
        <h3>${t("Stale items")}</h3>
        <p class="sub">${t("Listed or reserved for more than {days} days without selling.", { days: s.price_check_days })}
          ${s.auto_price_check ? t("Automatic daily re-checks are on.") : t("Automatic re-checks are off (set AUTO_PRICE_CHECK=true to enable; each check costs API credits).")}
          ${t("Prices only change when you apply them.")}</p>
        ${s.stale.length ? `<div style="overflow-x:auto">${staleTable(s.stale, c)}</div>` : `<p class="muted small">${t("Nothing stale. Every listed item is newer than {days} days.", { days: s.price_check_days })}</p>`}
      </div>`;

    if (s.sold_count) mount(root.querySelector("#pz-rev"), columnChart(months, { currency: c }));
    if (s.sales_by_category.length) mount(root.querySelector("#pz-cat"), barChart(s.sales_by_category, { currency: c }));

    root.querySelectorAll("[data-open]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); SellApp.openEditor(a.dataset.open); }));
    root.querySelectorAll("[data-recheck]").forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      try { await api(`/api/items/${b.dataset.recheck}/price-check`, { method: "POST" }); renderInsights(root); }
      catch (err) { toast(err.message); b.disabled = false; }
    }));
    root.querySelectorAll("[data-apply-check]").forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      try {
        await applyCheck({ id: b.dataset.applyCheck });
        SellApp.refresh();
        renderInsights(root);
      } catch (err) { toast(err.message); b.disabled = false; }
    }));

    clearTimeout(insightsTimer);
    if (s.stale.some((x) => x.latest_check && BUSY.includes(x.latest_check.status))) {
      insightsTimer = setTimeout(() => { if (!root.hidden) renderInsights(root); }, 4000);
    }
  }

  function staleTable(rows, c) {
    return `<table class="pz-stale">
      <tr><th>${t("Item")}</th><th class="n">${t("Days listed")}</th><th class="n">${t("Messages")}</th><th class="n">${t("Price")}</th><th>${t("Latest re-check")}</th><th></th></tr>
      ${rows.map((r) => {
        const ch = r.latest_check;
        const busy = ch && BUSY.includes(ch.status);
        let rec = `<span class="small muted">${t("Not checked yet")}</span>`;
        if (busy) rec = `<span class="small muted"><span class="spinner"></span> ${t("Checking…")}</span>`;
        else if (ch?.status === "failed") rec = `<span class="small error">${t("Failed {date}", { date: esc(fmtDate(ch.created_at)) })}</span>`;
        else if (ch?.result) rec = `${recBadges(ch)} <span class="pz-num">${ch.result.new_price != null ? money(ch.result.new_price, r.currency) : ""}</span>
          <div class="small muted">${esc(fmtDate(ch.created_at))}</div>`;
        const apply = canApply(ch, r)
          ? `<button class="primary" data-apply-check="${ch.id}" title="${t("Set the price to {price}", { price: esc(money(ch.result.new_price, r.currency)) })}">${t("Apply {price}", { price: money(ch.result.new_price, r.currency) })}</button>` : "";
        return `<tr>
          <td><a data-open="${r.id}">${esc(r.title || r.seller_notes || t("Untitled item"))}</a> <span class="badge ${esc(r.status)}">${esc(STATUS_LABELS[r.status] || r.status)}</span></td>
          <td class="n">${r.days_listed}</td>
          <td class="n">${r.inquiries}${r.offers ? ` <span class="small muted">(${nOffers(r.offers)})</span>` : ""}</td>
          <td class="n">${money(r.price, r.currency)}</td>
          <td>${rec}</td>
          <td style="text-align:right;white-space:nowrap">${apply} <button data-recheck="${r.id}" ${busy ? "disabled" : ""}>${t("Re-check")}</button></td>
        </tr>`;
      }).join("")}
    </table>`;
  }

  // ------------------------------------------------------------ stale banner in the Items view
  // Updates whenever admin.js re-renders the stats row (i.e. on every refresh).
  let bannerBusy = false;
  async function updateBanner() {
    if (bannerBusy) return;
    bannerBusy = true;
    try {
      const s = await api("/api/pricing/stale");
      let el = document.querySelector("#pz-banner");
      if (!s.items.length) { el?.remove(); return; }
      if (!el) {
        el = document.createElement("div");
        el.id = "pz-banner";
        el.className = "pz-banner";
        document.querySelector("#view-items .toolbar").before(el);
      }
      el.innerHTML = `<span>${s.items.length === 1
        ? t("<b>{n} item</b> listed for more than {days} days without selling.", { n: s.items.length, days: s.price_check_days })
        : t("<b>{n} items</b> listed for more than {days} days without selling.", { n: s.items.length, days: s.price_check_days })}
        ${t("A price re-check can tell you whether to drop the price.")}</span><span class="spacer"></span>
        <button id="pz-go-insights">${t("Review in Insights")}</button>`;
      el.querySelector("#pz-go-insights").onclick = () => document.querySelector('nav .tab[data-view="insights"]')?.click();
    } catch { /* not logged in yet */ }
    finally { bannerBusy = false; }
  }
  window.addEventListener("load", () => {
    const stats = document.querySelector("#stats");
    if (stats) new MutationObserver(updateBanner).observe(stats, { childList: true });
  });
})();
