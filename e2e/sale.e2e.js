// Flow 3: a full sale, buyer and seller in two browser contexts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { setupE2E, createItem, api, expectToast, requestKind } from "./harness.js";

let env, cookie, bike;
before(async () => {
  env = await setupE2E();
  cookie = await env.apiCookie();
  bike = await createItem(env.server, cookie, {
    title: "Vintage Peugeot road bike", description: "Steel frame, 56 cm, new tyres.", category: "Bikes",
    condition: "good", price: 200, status: "listed",
  }, { photos: 2 });
  await createItem(env.server, cookie, { title: "Desk lamp", category: "Home", price: 15, status: "listed" }, { photos: 1 });
});
after(async () => { await env?.close(); });

test("full sale: inquiry, chat, AI-drafted counter, new offer, accept, reserve, sold, insights, price history", async () => {
  const buyer = await env.page();
  const seller = await env.page();

  // ---- buyer finds the item and sends a message with an offer
  await buyer.goto("/");
  await buyer.locator("#grid .card.item").nth(1).waitFor();
  assert.equal(await buyer.locator("#count").innerText(), "2 items");
  await buyer.locator("#search").fill("peugeot");
  await buyer.waitForFunction(() => document.querySelectorAll("#grid .card.item").length === 1);
  await buyer.locator("#search").fill("no-such-thing");
  await buyer.locator("#empty").waitFor({ state: "visible" });
  await buyer.locator("#search").fill("bike");
  await buyer.locator("#grid .card.item", { hasText: "Peugeot" }).click();
  const modal = buyer.locator(".modal");
  await modal.getByRole("heading", { name: "Vintage Peugeot road bike" }).waitFor();
  assert.match(buyer.url(), new RegExp(`\\?item=${bike.id}$`));
  const ask = modal.locator("#ask");
  await ask.locator("[name=name]").fill("Ana");
  await ask.locator("[name=contact]").fill("ana@example.com");
  await ask.locator("[name=message]").fill("Hi! Would you take 150? I can pick it up Saturday.");
  await ask.locator("[name=offer]").fill("150");
  await ask.getByRole("button", { name: "Send" }).click();
  await modal.locator("#chat-link").click();
  await buyer.waitForURL(/\/chat\/[\w-]+$/);
  const buyerChatUrl = buyer.url();
  await buyer.locator("#thread .msg.me", { hasText: "Would you take 150" }).waitFor();
  assert.match(await buyer.locator("#thread .msg.me .offer-tag").innerText(), /Your offer: \$150/);
  assert.match(await buyer.locator("#chat-item").innerText(), /Vintage Peugeot road bike[\s\S]*\$200/);

  // ---- seller sees the unread chat, lowers the price and sets a private minimum
  await env.loginUI(seller);
  await seller.locator('nav .tab[data-view="chats"] .badge', { hasText: "1" }).waitFor();
  await seller.locator(".stat.chat-unread .v", { hasText: "1" }).waitFor();
  await seller.locator(`#items .card[data-id="${bike.id}"]`).click();
  const form = seller.locator(".modal #f");
  await form.locator("input[name=price]").fill("190");
  await form.getByRole("button", { name: "Save" }).click();
  await expectToast(seller, "Saved");
  const neg = seller.locator(".negotiation-panel");
  await neg.locator("[name=min_price]").fill("170");
  await neg.locator("[name=negotiation_notes]").fill("pickup only, cash");
  await neg.getByRole("button", { name: "Save negotiation settings" }).click();
  await expectToast(seller, "Negotiation settings saved");
  await neg.locator("[data-chats]", { hasText: "1 chat about this item (1 unread)" }).waitFor();
  await neg.locator("[data-chats] a", { hasText: "open Chats" }).click();

  // ---- the chat opens; draft a reply with AI, edit it, send
  const thread = seller.locator("#chat-thread");
  await thread.locator(".msg.them", { hasText: "Would you take 150" }).waitFor();
  assert.match(await thread.locator(".chat-head").innerText(), /your minimum: \$170 \(private\)/);
  await thread.getByRole("button", { name: /Draft reply with AI/ }).click();
  await thread.locator(".draft-info", { hasText: "Counter-offer" }).waitFor();
  const body = thread.locator("#reply-body");
  assert.equal(await body.inputValue(), "Thanks for your offer! I can do 170, pickup only.");
  assert.equal(await thread.locator("#reply-offer").inputValue(), "170");
  const draftReq = env.claude.requests.find((r) => requestKind(r.body) === "chat_draft");
  assert.ok(draftReq, "a chat draft request was sent");
  await body.fill("Thanks Ana! I can do 170, pickup only. Saturday works.");
  await thread.getByRole("button", { name: "Send", exact: true }).click();
  await expectToast(seller, "Reply sent");
  await thread.locator(".msg.me", { hasText: "Saturday works" }).locator(".badge.ai").waitFor();

  // ---- buyer's page shows the reply by polling, then the buyer makes a new offer
  await buyer.locator("#thread .msg.them", { hasText: "Saturday works" }).waitFor({ timeout: 12000 });
  assert.match(await buyer.locator("#thread .msg.them .offer-tag").innerText(), /Seller's offer: \$170/);
  await buyer.locator("#reply textarea").fill("Could you do 180 and I'll bring cash?");
  await buyer.locator("#offer").fill("180");
  await buyer.locator("#reply").getByRole("button", { name: "Send" }).click();
  await buyer.locator("#thread .msg.me", { hasText: "bring cash" }).waitFor();
  assert.equal(await buyer.locator("#offer").inputValue(), "", "form resets after sending");

  // ---- seller accepts and marks reserved
  await seller.locator("#chat-list .chat-row.unread").click();
  await thread.locator(".msg.them", { hasText: "bring cash" }).waitFor();
  const accept = thread.getByRole("button", { name: "Accept $180" });
  await accept.click();
  const acc = seller.locator(".modal");
  await acc.getByRole("heading", { name: "Accept offer" }).waitFor();
  assert.equal(await acc.locator("#acc-price").inputValue(), "180");
  assert.ok(await acc.locator("#acc-reserve").isChecked());
  await acc.locator("#acc-msg").fill("Deal! See you Saturday.");
  await acc.getByRole("button", { name: "Accept", exact: true }).click();
  await expectToast(seller, "Deal agreed - item marked reserved");
  await thread.locator(".chat-head", { hasText: "Agreed at $180" }).waitFor();
  assert.ok(await accept.isHidden());

  // ---- buyer sees the deal; the storefront shows Reserved
  await buyer.locator(".chat-banner.ok", { hasText: "Deal agreed at $180" }).waitFor({ timeout: 12000 });
  await buyer.locator("#thread .msg.them", { hasText: "See you Saturday" }).waitFor();
  assert.ok(await buyer.locator("#offer").isHidden(), "no more offers once agreed");
  await buyer.goto("/");
  await buyer.locator(`#grid .card.item[data-id="${bike.id}"] .badge.reserved`, { hasText: "Reserved" }).waitFor();

  // ---- seller marks it sold with a sold price
  await seller.locator('nav .tab[data-view="items"]').click();
  await seller.locator(`#items .card[data-id="${bike.id}"] .badge.reserved`).waitFor();
  await seller.locator(`#items .card[data-id="${bike.id}"]`).click();
  await form.locator("select[name=status]").selectOption("sold");
  await form.locator("input[name=sold_price]").waitFor({ state: "visible" });
  await form.locator("input[name=sold_price]").fill("180");
  await form.getByRole("button", { name: "Save" }).click();
  await expectToast(seller, "Saved");

  // Price history (in the same editor): 200 -> 190, newest first in the table.
  const pz = seller.locator(".pz-panel");
  await pz.locator("#pz-history svg").waitFor();
  await pz.locator("details.pz-table summary").click();
  const rows = await pz.locator("details.pz-table tr").allInnerTexts();
  assert.equal(rows.length, 3, rows.join("|"));
  assert.match(rows[1], /\$190\s+Edited by you/);
  assert.match(rows[2], /\$200\s+Edited by you/);
  await seller.keyboard.press("Escape");
  await seller.locator(`#items .card[data-id="${bike.id}"] .badge.sold`).waitFor();
  await seller.locator("#stats .stat", { hasText: "Earned" }).locator(".v", { hasText: "$180" }).waitFor();

  // ---- the item left the storefront; its direct link says it is sold, with no message form
  await buyer.goto("/");
  await buyer.locator("#grid .card.item").first().waitFor();
  assert.equal(await buyer.locator(`#grid .card.item[data-id="${bike.id}"]`).count(), 0);
  assert.equal(await buyer.locator("#count").innerText(), "1 item");
  await buyer.goto(`/?item=${bike.id}`);
  await buyer.locator(".modal .badge.sold").waitFor();
  assert.equal(await buyer.locator(".modal #ask").count(), 0);
  // The buyer's chat still works (to arrange the handover).
  await buyer.goto(buyerChatUrl);
  await buyer.locator("#chat-item .badge.sold").waitFor();

  // ---- Insights shows the revenue
  await seller.locator('nav .tab[data-view="insights"]').click();
  const ins = seller.locator("#view-insights");
  await ins.locator(".stat", { hasText: "Earned, last" }).locator(".v", { hasText: "$180" }).waitFor();
  await ins.locator("#pz-rev svg").waitFor();
  assert.match(await ins.locator(".stat", { hasText: "Sold vs. asking" }).innerText(), /95%/); // 180 / 190
  await ins.locator("#pz-cat svg text", { hasText: "Bikes" }).waitFor();

  const stored = (await api(env.server, `/api/items/${bike.id}`, { cookie })).body;
  assert.equal(stored.status, "sold");
  assert.equal(stored.sold_price, 180);
  env.assertClean();
});
