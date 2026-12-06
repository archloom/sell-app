// Edge-case data shared by the phone-layout and edge-case e2e files.
import { createItem, api, makeImage, waitFor } from "./harness.js";

export const LONG = "Supercalifragilistic".repeat(30); // 600 chars, no spaces
export const XSS_TITLE = `<img src=x onerror="window.__xss=1"><script>window.__xss=1</script><b>bold</b>`;

/** Creates the edge-case items, a chat with long messages, a sale and marketplace versions. */
export async function seedEdgeCases(env) {
  const cookie = await env.apiCookie();
  const s = env.server;
  const colors = Array.from({ length: 12 }, (_, i) => ({ r: (i * 20) % 255, g: 120, b: 255 - i * 20 }));
  const twelve = await Promise.all(colors.map((color) => makeImage({ color })));
  const items = {};
  items.long = await createItem(s, cookie, {
    title: LONG, description: `${LONG}\n\nSecond paragraph ${LONG}`, category: LONG.slice(0, 80), brand: LONG.slice(0, 120),
    model: "X", price: 99999999, status: "listed", seller_notes: LONG,
  }, { photos: 1 });
  items.twelve = await createItem(s, cookie, { title: "Twelve photos camera kit", price: 450, status: "listed", category: "Cameras" }, { photos: twelve });
  items.nophoto = await createItem(s, cookie, { title: "No photo item", price: 25, status: "listed" });
  items.free = await createItem(s, cookie, { title: "Free moving boxes", price: 0, status: "listed" }, { photos: 1 });
  items.noprice = await createItem(s, cookie, { title: "Price on request", status: "listed" }, { photos: 1 });
  items.eur = await createItem(s, cookie, { title: "Bicicleta urbana", price: 1234.5, currency: "EUR", status: "listed" }, { photos: 1 });
  items.cop = await createItem(s, cookie, { title: "Nevera Samsung", price: 1250000, currency: "COP", status: "reserved" }, { photos: 1 });
  items.xss = await createItem(s, cookie, { title: XSS_TITLE, description: XSS_TITLE, price: 5, status: "listed" }, { photos: 1 });
  items.sold = await createItem(s, cookie, { title: "Sold guitar", category: "Music", price: 300, status: "listed" }, { photos: 1 });
  await api(s, `/api/items/${items.sold.id}`, { method: "PATCH", cookie, body: { status: "sold", sold_price: 280 } });

  // Chat on the long item: long name, long unbroken message, HTML in the message.
  const inq = await api(s, `/api/public/items/${items.long.id}/inquiries`, {
    method: "POST",
    body: { name: "N".repeat(100), contact: `${"c".repeat(150)}@example.com`, message: "M".repeat(2900), offer: "123456789" },
  });
  const token = inq.body.chat_url.split("/").pop();
  await api(s, `/api/public/chats/${token}/messages`, { method: "POST", body: { body: XSS_TITLE } });
  const chats = (await api(s, "/api/chats", { cookie })).body;
  await api(s, `/api/chats/${chats[0].id}/messages`, { method: "POST", cookie, body: { body: `Reply ${LONG}`, offer: 99999 } });

  // Marketplace versions for the long item (fake AI).
  await api(s, `/api/items/${items.long.id}/marketplaces/generate`, { method: "POST", cookie, body: { marketplaces: ["facebook", "ebay", "wallapop"] } });
  await waitFor(async () => (await api(s, `/api/items/${items.long.id}/marketplaces`, { cookie })).body.versions.length === 3, { message: "marketplace versions" });
  return { items, chatUrl: inq.body.chat_url, conversationId: chats[0].id };
}
