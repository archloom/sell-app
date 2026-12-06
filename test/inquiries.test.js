import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, api, login, createItem } from "./helpers.js";

let server, cookie, listed, draft;
before(async () => {
  server = await startServer();
  cookie = await login(server);
  listed = await createItem(server, cookie, { title: "Bike", price: 100, status: "listed" });
  draft = await createItem(server, cookie, { title: "Hidden", status: "draft" });
});
after(async () => { await server?.stop(); });

const post = (id, body) => api(server, `/api/public/items/${id}/inquiries`, { method: "POST", body });

test("buyers can send an inquiry with an offer (no login)", async () => {
  const r = await post(listed.id, { name: " Ana ", contact: "ana@example.com", message: "Still available?", offer: "80" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
});

test("inquiry validation", async () => {
  for (const body of [{}, { name: "A", contact: "c" }, { name: " ", contact: "c", message: "m" }, { name: "A", contact: "", message: "m" }]) {
    const r = await post(listed.id, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, "Name, contact and message are required");
  }
  const wrongType = await post(listed.id, { name: 123, contact: "c", message: "m" });
  assert.equal(wrongType.status, 400, "non-string fields are a client error, not a crash");
  assert.equal((await post(draft.id, { name: "A", contact: "c", message: "m" })).status, 404, "drafts don't accept inquiries");
  assert.equal((await post(99999, { name: "A", contact: "c", message: "m" })).status, 404);
});

test("long fields are truncated and a non-numeric offer is dropped", async () => {
  const r = await post(listed.id, { name: "B".repeat(500), contact: "c", message: "M".repeat(5000), offer: "lots" });
  assert.equal(r.status, 200);
  const list = (await api(server, "/api/inquiries", { cookie })).body;
  const q = list.find((x) => x.name.startsWith("B"));
  assert.equal(q.name.length, 100);
  assert.equal(q.message.length, 3000);
  assert.equal(q.offer, null);
});

test("admin can list, mark read and delete inquiries", async () => {
  assert.equal((await api(server, "/api/inquiries")).status, 401);
  let list = (await api(server, "/api/inquiries", { cookie })).body;
  const ana = list.find((x) => x.name === "Ana");
  assert.equal(ana.contact, "ana@example.com");
  assert.equal(ana.offer, 80);
  assert.equal(ana.is_read, 0);
  assert.equal(ana.item_title, "Bike");
  assert.equal(ana.item_price, 100);

  const item = (await api(server, `/api/items/${listed.id}`, { cookie })).body;
  assert.ok(item.inquiries.some((x) => x.id === ana.id));
  const unreadBefore = (await api(server, "/api/stats", { cookie })).body.unread;

  assert.equal((await api(server, `/api/inquiries/${ana.id}`, { method: "PATCH", cookie, body: { is_read: true } })).status, 200);
  list = (await api(server, "/api/inquiries", { cookie })).body;
  assert.equal(list.find((x) => x.id === ana.id).is_read, 1);
  assert.equal((await api(server, "/api/stats", { cookie })).body.unread, unreadBefore - 1);
  assert.equal(list.at(-1).id, ana.id, "read inquiries sort last");

  assert.equal((await api(server, `/api/inquiries/${ana.id}`, { method: "DELETE", cookie })).status, 200);
  list = (await api(server, "/api/inquiries", { cookie })).body;
  assert.ok(!list.some((x) => x.id === ana.id));
});

test("deleting an item deletes its inquiries", async () => {
  const it = await createItem(server, cookie, { title: "Temp", status: "listed" });
  await post(it.id, { name: "Z", contact: "z", message: "hi" });
  await api(server, `/api/items/${it.id}`, { method: "DELETE", cookie });
  const list = (await api(server, "/api/inquiries", { cookie })).body;
  assert.ok(!list.some((x) => x.name === "Z"));
});
