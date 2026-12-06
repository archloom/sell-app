// Flows 5 and 6: Inquiries tab (mark read, delete) and auth (wrong password, logout, expired session).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupE2E, createItem, api } from "./harness.js";

let env, cookie, item;
before(async () => {
  env = await setupE2E();
  cookie = await env.apiCookie();
  item = await createItem(env.server, cookie, { title: "Bookshelf", price: 40, status: "listed" }, { photos: 1 });
  for (const [name, message, offer] of [["Bob", "Is it solid wood?", ""], ["Carla", "Would you take 30?", "30"]]) {
    const r = await api(env.server, `/api/public/items/${item.id}/inquiries`, { method: "POST", body: { name, contact: `${name.toLowerCase()}@example.com`, message, offer } });
    assert.equal(r.status, 200);
  }
});
after(async () => { await env?.close(); });

test("Inquiries tab: unread badge, mark read, delete (cancel and confirm), empty state", async () => {
  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  await page.locator("#unread-badge .badge", { hasText: "2" }).waitFor();
  await page.locator("#stats .stat", { hasText: "Unread messages" }).locator(".v", { hasText: "2" }).waitFor();
  await page.locator(`#items .card[data-id="${item.id}"] .badge.sold`, { hasText: "2 new msg" }).waitFor();

  await page.getByRole("button", { name: /^Inquiries/ }).click();
  const list = page.locator("#inquiries");
  await list.locator(".inq").nth(1).waitFor();
  assert.equal(await list.locator(".inq.unread").count(), 2);
  const carla = list.locator(".inq", { hasText: "Carla" });
  assert.match(await carla.innerText(), /Offer: \$30/);
  assert.equal(await carla.locator("a[href^='mailto:']").getAttribute("href"), "mailto:carla@example.com");

  await carla.getByRole("button", { name: "Mark read" }).click();
  await page.locator("#unread-badge .badge", { hasText: "1" }).waitFor();
  await list.locator(".inq:not(.unread)", { hasText: "Carla" }).waitFor();
  assert.equal(await list.locator(".inq", { hasText: "Carla" }).getByRole("button", { name: "Mark read" }).count(), 0);

  // Cancelling the confirm keeps it.
  env.onDialog = (d) => d.dismiss();
  await list.locator(".inq", { hasText: "Bob" }).getByRole("button", { name: "Delete" }).click();
  await page.waitForTimeout(300);
  assert.equal(await list.locator(".inq").count(), 2);
  env.onDialog = null;

  await list.locator(".inq", { hasText: "Bob" }).getByRole("button", { name: "Delete" }).click();
  await page.waitForFunction(() => document.querySelectorAll("#inquiries .inq").length === 1);
  await page.locator("#unread-badge .badge").waitFor({ state: "detached" });
  await list.locator(".inq", { hasText: "Carla" }).getByRole("button", { name: "Delete" }).click();
  await list.locator(".empty", { hasText: "No messages yet" }).waitFor();
  const left = (await api(env.server, "/api/inquiries", { cookie })).body;
  assert.equal(left.length, 0);
  env.assertClean();
});

test("auth: wrong password, Enter submits, logout returns to login", async () => {
  const page = await env.page();
  await page.goto("/admin");
  await page.locator("#login").waitFor({ state: "visible" });
  assert.ok(await page.locator("#app").isHidden());
  const pw = page.locator("#login-form input[name=password]");
  assert.ok(await pw.evaluate((el) => el === document.activeElement), "password field is focused");
  env.allowOnce(/status of 401 .*\/api\/login/);
  await pw.fill("not-the-password");
  await pw.press("Enter");
  await page.locator("#login-error", { hasText: "Wrong password" }).waitFor();
  assert.ok(await page.locator("#app").isHidden());

  await pw.fill(env.server.password);
  await pw.press("Enter");
  await page.locator("#app").waitFor({ state: "visible" });
  await page.locator("#stats .stat").first().waitFor();
  assert.ok(await page.locator("#login").isHidden());

  // Dashboard requests still in flight when the session ends may fail with 401.
  env.allowOnce(/status of 401/);
  await page.getByRole("button", { name: "Log out" }).click();
  await page.locator("#login").waitFor({ state: "visible" });
  assert.ok(await page.locator("#app").isHidden());
  env.assertClean();
  // Reloading stays logged out, and the login page makes no failing API calls.
  await page.reload();
  await page.locator("#login").waitFor({ state: "visible" });
  await page.waitForTimeout(800);
  env.assertClean();
});

test("auth: expired session - dashboard actions show the login form instead of failing silently", async () => {
  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  await page.locator(`#items .card[data-id="${item.id}"]`).waitFor();
  // The session ends (cookie cleared, e.g. logged out in another tab or password changed).
  await page.context().clearCookies();
  env.allowOnce(/status of 401/);
  await page.locator(`#items .card[data-id="${item.id}"]`).click();
  await page.locator("#login").waitFor({ state: "visible", timeout: 5000 });
  await page.locator("#login-error", { hasText: /log in again/i }).waitFor();
  assert.ok(await page.locator("#app").isHidden());
  // Logging in again brings the dashboard back.
  await page.locator("#login-form input[name=password]").fill(env.server.password);
  await page.locator("#login-form input[name=password]").press("Enter");
  await page.locator(`#items .card[data-id="${item.id}"]`).waitFor();
  env.assertClean();
});
