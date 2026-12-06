// Phone layout (iPhone 13 emulation): storefront, item modal, buyer chat, login, and the
// dashboard (grid, editor, chats, insights). Checks horizontal overflow and clipped or
// overlapping buttons, and saves screenshots (outside the repo, see SHOTS_DIR) for review.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupE2E, horizontalOverflow, buttonProblems, boxOverflow, SHOTS_DIR } from "./harness.js";
import { seedEdgeCases } from "./seed.js";

let env, seed;
before(async () => {
  env = await setupE2E();
  seed = await seedEdgeCases(env);
});
after(async () => { await env?.close(); });

// Collect every layout problem on a page, so one run shows all of them.
function checker(page, prefix) {
  const problems = [];
  return {
    problems,
    async check(name, { root = "body", shot = true, fullPage = false } = {}) {
      await page.waitForTimeout(150); // let charts/badges settle
      const o = await horizontalOverflow(page);
      if (o.overflow) problems.push(`${name}: horizontal overflow ${o.scrollWidth} > ${o.clientWidth}: ${o.offenders.join(", ")}`);
      for (const b of await buttonProblems(page, root)) problems.push(`${name}: ${b}`);
      for (const b of await boxOverflow(page, root === "body" ? "body" : root)) problems.push(`${name}: ${b}`);
      if (shot) await env.screenshot(page, `${prefix}-${name}`, { fullPage });
    },
    assertNone() { assert.deepEqual(problems, [], `layout problems (screenshots in ${SHOTS_DIR}):\n${problems.join("\n")}`); },
  };
}

test("phone: storefront, item modal (long title, 12 photos), buyer chat, keyboard close", async () => {
  const page = await env.page({ device: "iPhone 13" });
  const c = checker(page, "phone-store");
  await page.goto("/");
  await page.locator("#grid .card.item").nth(7).waitFor();
  await c.check("grid", { fullPage: true });

  await page.locator(`#grid .card.item[data-id="${seed.items.long.id}"]`).click();
  await page.locator(".modal h2").waitFor();
  await c.check("item-long", { root: ".modal" });
  // The modal's close button stays reachable and the message form is usable.
  const close = page.locator(".modal .close");
  assert.ok(await close.isVisible());
  await page.locator(".modal #ask [name=name]").scrollIntoViewIfNeeded();
  await c.check("item-long-form", { root: ".modal" });
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached" });
  assert.ok(!page.url().includes("?item="), "closing the modal clears ?item=");

  await page.locator(`#grid .card.item[data-id="${seed.items.twelve.id}"]`).click();
  await page.locator(".modal .thumbs .t").nth(11).waitFor();
  await page.locator(".modal .thumbs .t").nth(11).click(); // tap a thumbnail
  await c.check("item-12-photos", { root: ".modal" });
  await close.click();

  await page.goto(seed.chatUrl);
  await page.locator("#thread .msg").nth(2).waitFor();
  await c.check("buyer-chat");
  await page.locator("#reply textarea").scrollIntoViewIfNeeded();
  await c.check("buyer-chat-compose");
  c.assertNone();
  env.assertClean();
});

test("phone: login and dashboard (grid, editor, chats, insights, new item)", async () => {
  const page = await env.page({ device: "iPhone 13" });
  const c = checker(page, "phone-admin");
  await page.goto("/admin");
  await page.locator("#login").waitFor({ state: "visible" });
  await c.check("login");
  await page.locator("#login-form input[name=password]").fill(env.server.password);
  await page.locator("#login-form button[type=submit]").click();
  await page.locator("#items .card").nth(8).waitFor();
  await page.locator(".stat.chat-unread").waitFor();
  await c.check("grid", { fullPage: true });

  await page.locator(`#items .card[data-id="${seed.items.long.id}"]`).click();
  await page.locator("#marketplace-panel .mp-card").nth(2).waitFor();
  await page.locator(".pz-panel").waitFor();
  await c.check("editor", { root: ".modal" });
  await c.check("editor-full", { root: ".modal", fullPage: true, shot: false });
  await page.locator("#marketplace-panel .mp-card").first().scrollIntoViewIfNeeded();
  await c.check("editor-marketplaces", { root: ".modal" });
  await page.locator(".negotiation-panel").scrollIntoViewIfNeeded();
  await c.check("editor-negotiation", { root: ".modal" });
  await page.locator(".modal .close").click();

  await page.locator("#new-item").click();
  await page.locator(".modal #create").waitFor();
  await c.check("new-item", { root: ".modal" });
  await page.keyboard.press("Escape");

  await page.locator('nav .tab[data-view="chats"]').click();
  await page.locator("#chat-list .chat-row").first().click();
  await page.locator("#chat-thread .chat-compose").waitFor();
  await c.check("chats");
  await page.locator("#chat-thread .chat-compose").scrollIntoViewIfNeeded();
  await c.check("chats-compose");

  await page.locator('nav .tab[data-view="insights"]').click();
  await page.locator("#pz-rev svg").waitFor();
  await c.check("insights", { fullPage: true });
  c.assertNone();
  env.assertClean();
});

test("desktop screenshots for comparison", async () => {
  const page = await env.page({ loggedIn: true });
  const c = checker(page, "desktop");
  await page.goto("/");
  await page.locator("#grid .card.item").nth(7).waitFor();
  await c.check("store");
  await page.goto("/admin");
  await page.locator("#items .card").nth(8).waitFor();
  await c.check("admin-grid");
  await page.locator(`#items .card[data-id="${seed.items.long.id}"]`).click();
  await page.locator("#marketplace-panel .mp-card").nth(2).waitFor();
  await c.check("admin-editor", { root: ".modal", fullPage: true });
  await page.keyboard.press("Escape");
  await page.locator('nav .tab[data-view="chats"]').click();
  await page.locator("#chat-list .chat-row").first().click();
  await page.locator("#chat-thread .chat-compose").waitFor();
  await c.check("admin-chats");
  c.assertNone();
  env.assertClean();
});
