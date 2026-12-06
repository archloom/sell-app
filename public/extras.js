// Dashboard side of the selling helpers (see src/extras.js): condition checklist, video and
// sharing in the item editor, and the "Week" tab (weekly summary + people waiting for a
// lower price). Uses the SellApp hooks from admin.js and helpers from common.js.
(() => {
  const waNum = (c) => { if (/@/.test(c)) return ""; const d = String(c).replace(/\D/g, ""); return d.length === 10 ? `52${d}` : d.length >= 11 && d.length <= 15 ? d : ""; };
  const itemUrl = (id) => `${location.origin}/?item=${id}`;

  // ------------------------------------------------------------ item editor panels
  SellApp.editorPanels.push((modal, item) => {
    const host = modal.el.querySelector("#feature-panels");
    if (!host) return;

    // ---- share
    const shareText = `${item.title}${item.price != null ? ` · ${money(item.price, item.currency)}` : ""}\n${itemUrl(item.id)}`;
    const fullText = [item.title, item.price != null ? money(item.price, item.currency) : "", "", item.description, "", itemUrl(item.id)].join("\n");
    const share = document.createElement("div");
    share.className = "panel";
    share.innerHTML = `<h3 style="margin-top:0">${t("Share")}</h3>
      ${item.status === "listed" || item.status === "reserved" ? "" : `<p class="small muted">${t("Publish the item first: the link only works for published items.")}</p>`}
      <div class="toolbar" style="margin:0">
        <a class="btn primary small" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(shareText)}">💬 ${t("Share on WhatsApp")}</a>
        <button type="button" class="small" data-share>${t("Share…")}</button>
        <button type="button" class="small" data-copy-link>${t("Copy link")}</button>
        <button type="button" class="small" data-copy-text>${t("Copy text for Facebook Marketplace")}</button>
      </div>`;
    host.appendChild(share);
    const copy = async (text) => { try { await navigator.clipboard.writeText(text); toast(t("Copied")); } catch { toast(t("Could not copy")); } };
    $("[data-copy-link]", share).onclick = () => copy(itemUrl(item.id));
    $("[data-copy-text]", share).onclick = () => copy(fullText);
    const shareBtn = $("[data-share]", share);
    if (!navigator.share) shareBtn.remove();
    else shareBtn.onclick = () => navigator.share({ title: item.title, text: shareText, url: itemUrl(item.id) }).catch(() => {});

    // ---- condition checklist
    const ck = item.checklist || {};
    const sel = (key, options) => `<select data-ck="${key}"><option value="">${t("Not shown")}</option>${options.map(([v, label]) => `<option value="${v}" ${ck[key] === v ? "selected" : ""}>${label}</option>`).join("")}</select>`;
    const yn = [["yes", t("Yes")], ["no", t("No")]];
    const check = document.createElement("div");
    check.className = "panel";
    check.innerHTML = `<h3 style="margin-top:0">${t("Condition checklist")}</h3>
      <p class="small muted">${t("Shown to buyers as short lines. The AI fills it in from the photos; correct it here.")}</p>
      <div class="row">
        <div><label>${t("Works properly")}</label>${sel("works", yn)}</div>
        <div><label>${t("With original box")}</label>${sel("original_box", yn)}</div>
        <div><label>${t("Accessories complete")}</label>${sel("accessories", yn)}</div>
        <div><label>${t("Cosmetic wear")}</label>${sel("cosmetic", [["none", t("None")], ["light", t("Light")], ["visible", t("Visible")]])}</div>
      </div>`;
    host.appendChild(check);
    check.querySelectorAll("[data-ck]").forEach((s) => (s.onchange = async () => {
      const checklist = Object.fromEntries([...check.querySelectorAll("[data-ck]")].map((x) => [x.dataset.ck, x.value]).filter(([, v]) => v));
      try { await api(`/api/items/${item.id}`, { method: "PATCH", body: { checklist } }); toast(t("Saved")); } catch (err) { toast(err.message); }
    }));

    // ---- video
    const video = document.createElement("div");
    video.className = "panel";
    const renderVideo = (url) => {
      video.innerHTML = `<h3 style="margin-top:0">${t("Video")}</h3>
        ${url ? `<video class="item-video" controls preload="metadata" src="${esc(url)}"></video>
          <p><button type="button" class="small danger" data-del>${t("Remove video")}</button></p>`
          : `<p class="small muted">${t("A short clip of the item working answers the most common question. MP4 or MOV, up to 60 MB.")}</p>
          <p><button type="button" class="small" data-pick>🎬 ${t("Add a video")}</button><input type="file" accept="video/mp4,video/quicktime,video/webm" hidden /></p>`}`;
      const pick = $("[data-pick]", video);
      if (pick) {
        const input = $("input", video);
        pick.onclick = () => input.click();
        input.onchange = async () => {
          const f = input.files[0];
          if (!f) return;
          if (f.size > 60 * 1024 * 1024) return toast(t("The video is larger than 60 MB. Record a shorter clip."));
          pick.disabled = true; pick.textContent = t("Uploading…");
          const fd = new FormData(); fd.append("video", f);
          try { const it = await api(`/api/items/${item.id}/video`, { method: "POST", body: fd }); renderVideo(`/uploads/${it.video}`); }
          catch (err) { toast(err.message); renderVideo(null); }
        };
      }
      const del = $("[data-del]", video);
      if (del) del.onclick = async () => { try { await api(`/api/items/${item.id}/video`, { method: "DELETE" }); renderVideo(null); } catch (err) { toast(err.message); } };
    };
    renderVideo(item.video ? `/uploads/${item.video}` : null);
    host.appendChild(video);
  });

  // ------------------------------------------------------------ "Week" tab
  async function renderWeek(root) {
    root.innerHTML = `<div class="card" style="padding:16px 20px"><p class="muted">${t("Loading…")}</p></div>`;
    let w, watchers;
    try { [w, watchers] = await Promise.all([api("/api/summary/weekly"), api("/api/watchers")]); }
    catch (err) { root.innerHTML = `<div class="empty">${esc(err.message)}</div>`; return; }
    const cur = state.config?.currency;
    const list = (rows, line) => rows.length ? `<ul>${rows.map((r) => `<li><a href="#" data-open="${r.id}">${esc(r.title || t("Untitled item"))}</a> ${line(r)}</li>`).join("")}</ul>` : "";
    const own = state.config?.whatsapp;
    root.innerHTML = `
      <div class="card week" style="padding:16px 20px">
        <h3 style="margin-top:0">${t("Your week")}</h3>
        <div class="stats">
          <div class="stat"><div class="k">${t("Sold")}</div><div class="v">${w.sold.length}</div></div>
          <div class="stat"><div class="k">${t("Earned")}</div><div class="v">${money(w.sold_total, cur)}</div></div>
          <div class="stat"><div class="k">${t("New offers")}</div><div class="v">${w.offers}</div></div>
        </div>
        ${w.sold.length ? `<h4>${t("Sold")}</h4>${list(w.sold, (r) => `· ${money(r.price, r.currency)}`)}` : ""}
        ${w.drops.length ? `<h4>${t("Prices lowered automatically:")}</h4>${list(w.drops, (r) => `→ ${money(r.price, r.currency)}`)}` : ""}
        ${w.no_offers.length ? `<h4>${t("Seen but no offers yet:")}</h4>${list(w.no_offers, (r) => `· ${t("{n} views", { n: r.views })}`)}` : ""}
        ${w.stale.length ? `<h4>${t("Listed a long time, consider a lower price:")}</h4>${list(w.stale, (r) => `· ${t("{n} days", { n: r.days })}`)}` : ""}
        <div class="toolbar" style="margin:12px 0 0">
          ${own ? `<a class="btn primary small" target="_blank" rel="noopener" href="https://wa.me/${esc(own)}?text=${encodeURIComponent(w.text)}">💬 ${t("Send it to my WhatsApp")}</a>` : ""}
          <button type="button" class="small" id="week-copy">${t("Copy summary")}</button>
          <button type="button" class="small" id="drops-run">${t("Lower prices now")}</button>
        </div>
        <p class="small muted">${t("Automatic price drops are set up in Payments. They never go below each item's private minimum.")}</p>
      </div>
      <div class="card" style="padding:16px 20px;margin-top:16px">
        <h3 style="margin-top:0">${t("Waiting for a lower price")} (${watchers.length})</h3>
        ${watchers.length ? "" : `<p class="small muted">${t("Nobody yet. Buyers join with the “Tell me if the price drops” button on each item.")}</p>`}
        ${watchers.map((x) => {
          const msg = x.pending === "available"
            ? t("Hi {name}! {title} is available again ({price}).", { name: x.name, title: x.item_title, price: money(x.item_price, x.currency) })
            : t("Hi {name}! {title} is now {price}.", { name: x.name, title: x.item_title, price: money(x.item_price, x.currency) });
          const text = `${msg}\n${itemUrl(x.item_id)}`;
          const href = waNum(x.contact) ? `https://wa.me/${waNum(x.contact)}?text=${encodeURIComponent(text)}` : `mailto:${encodeURIComponent(x.contact)}?subject=${encodeURIComponent(x.item_title)}&body=${encodeURIComponent(text)}`;
          return `<div class="watch-row ${x.pending ? "pending" : ""}">
            <div><b>${esc(x.name)}</b> · <span class="muted">${esc(x.contact)}</span>
              ${x.pending ? `<span class="badge sold">${x.pending === "available" ? t("Available again") : t("Price dropped")}</span>` : ""}
              <div class="small"><a href="#" data-open="${x.item_id}">${esc(x.item_title || t("Untitled item"))}</a> · ${money(x.item_price, x.currency)}</div></div>
            <div class="toolbar" style="margin:0">
              <a class="btn small ${x.pending ? "primary" : ""}" target="_blank" rel="noopener" href="${esc(href)}" data-told="${x.id}">${t("Tell them")}</a>
              <button type="button" class="ghost small danger" data-unwatch="${x.id}">${t("Delete")}</button>
            </div></div>`;
        }).join("")}
      </div>`;
    root.querySelectorAll("[data-open]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); SellApp.openEditor(a.dataset.open); }));
    $("#week-copy", root).onclick = async () => { try { await navigator.clipboard.writeText(w.text); toast(t("Copied")); } catch { toast(t("Could not copy")); } };
    $("#drops-run", root).onclick = async () => {
      try {
        const r = await api("/api/price-drops/run", { method: "POST" });
        toast(r.dropped.length ? t("{n} prices lowered", { n: r.dropped.length }) : t("No price to lower right now"));
        if (r.dropped.length) { SellApp.refresh(); renderWeek(root); }
      } catch (err) { toast(err.message); }
    };
    root.querySelectorAll("[data-told]").forEach((a) => a.addEventListener("click", () => {
      api(`/api/watchers/${a.dataset.told}/done`, { method: "POST" }).then(() => setTimeout(() => renderWeek(root), 800)).catch(() => {});
    }));
    root.querySelectorAll("[data-unwatch]").forEach((b) => (b.onclick = async () => {
      try { await api(`/api/watchers/${b.dataset.unwatch}`, { method: "DELETE" }); renderWeek(root); } catch (err) { toast(err.message); }
    }));
  }
  SellApp.tabs.push({ id: "week", label: t("Week"), render: renderWeek });
})();
