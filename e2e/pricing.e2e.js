// Flow 4: stale reminder and price re-check (editor and Insights), applying the new price.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupE2E, createItem, api, gate, expectToast } from "./harness.js";

let env, cookie, headphones, camera;
before(async () => {
  env = await setupE2E();
  cookie = await env.apiCookie();
  headphones = await createItem(env.server, cookie, { title: "Sony WH-1000XM4", category: "Audio", price: 160, status: "listed" }, { photos: 1 });
  camera = await createItem(env.server, cookie, { title: "Canon AE-1 film camera", category: "Cameras", price: 120, status: "listed" }, { photos: 1 });
  await createItem(env.server, cookie, { title: "Fresh item", price: 10, status: "listed" });
  // Pretend both were listed 12 days ago.
  const db = env.db();
  db.prepare("UPDATE items SET listed_at=datetime('now','-12 days'), created_at=datetime('now','-12 days') WHERE id IN (?, ?)").run(headphones.id, camera.id);
  db.close();
});
after(async () => { await env?.close(); });

test("stale reminder, re-check from the editor, edit and apply the new price", async () => {
  const page = await env.page();
  await env.loginUI(page);
  const banner = page.locator("#pz-banner");
  await banner.waitFor();
  assert.match(await banner.innerText(), /2 items listed for more than 7 days/);

  await page.locator(`#items .card[data-id="${headphones.id}"]`).click();
  const pz = page.locator(".pz-panel");
  await pz.locator(".badge.reserved", { hasText: "No sale after 7+ days" }).waitFor();
  assert.match(await pz.locator(".toolbar .small.muted").first().innerText(), /Listed 12 days/);

  const research = gate();
  env.ai.gates.research = research;
  await pz.getByRole("button", { name: "Re-check price" }).click();
  await pz.locator(".step.on", { hasText: "1. Research current market" }).waitFor();
  assert.ok(await pz.locator("#pz-recheck").isDisabled());
  research.open();
  delete env.ai.gates.research;

  const result = pz.locator("#pz-check .panel");
  await result.locator(".badge", { hasText: "Drop price" }).waitFor({ timeout: 10000 });
  assert.match(await result.locator(".pricebar").innerText(), /\$160[\s\S]*\$140[\s\S]*-12%/);
  assert.match(await result.innerText(), /Listed 12 days with no offers/);
  // The decision request got the selling history.
  const decide = env.claude.requests.find((r) => JSON.stringify(r.body?.output_config?.format ?? "").includes("recommendation"));
  assert.match(JSON.stringify(decide.body.messages), /listed for 12 days/);

  await result.locator("#pz-new-price").fill("145");
  await result.getByRole("button", { name: "Apply new price" }).click();
  await expectToast(page, "New price applied");
  await page.locator('.modal #f input[name=price][value="145"]').waitFor();
  const pz2 = page.locator(".pz-panel");
  await pz2.locator(".badge", { hasText: "applied" }).waitFor();
  await pz2.locator("details.pz-table summary").click();
  const rows = await pz2.locator("details.pz-table tr").allInnerTexts();
  assert.match(rows[1], /\$145\s+Re-check applied/);
  assert.match(rows[2], /\$160\s+Edited by you/);
  assert.equal(await pz2.locator("#pz-apply").count(), 0, "no apply button once applied");
  await page.keyboard.press("Escape");
  await page.locator(`#items .card[data-id="${headphones.id}"]`, { hasText: "$145" }).waitFor();
  env.assertClean();
});

test("re-check and one-click apply from the Insights stale list", async () => {
  const page = await env.page({ loggedIn: true });
  await page.goto("/admin");
  await page.locator("#pz-banner").waitFor();
  await page.getByRole("button", { name: "Review in Insights" }).click();
  const ins = page.locator("#view-insights");
  const row = ins.locator(".pz-stale tr", { hasText: "Canon AE-1" });
  await row.waitFor();
  assert.match(await row.innerText(), /12[\s\S]*\$120[\s\S]*Not checked yet/);
  assert.match(await ins.locator(".stat", { hasText: "Need a price check" }).innerText(), /2/);
  // Empty sales state.
  await ins.locator(".pz-card", { hasText: "Revenue by month" }).locator(".empty", { hasText: "No sales yet" }).waitFor();

  await row.getByRole("button", { name: "Re-check" }).click();
  const apply = ins.locator(".pz-stale tr", { hasText: "Canon AE-1" }).getByRole("button", { name: "Apply $140" });
  await apply.waitFor({ timeout: 15000 });
  await apply.click();
  await expectToast(page, "New price applied");
  await ins.locator(".pz-stale tr", { hasText: "Canon AE-1" }).locator(".badge", { hasText: "applied" }).waitFor();
  const item = (await api(env.server, `/api/items/${camera.id}`, { cookie })).body;
  assert.equal(item.price, 140);
  env.assertClean();
});
