// Routes for the buyer chat feature. Registered from server.js via register(app, ctx).
import path from "node:path";
import {
  HttpError, getConv, getConvByToken, messagesFor, buyerMessage, sellerMessage, listConversations,
  unreadSummary, markRead, setStatus, deleteConversation, latestOffer, draftReply, parseOffer,
  publicPostLimit, effectiveFloor,
} from "../chat.js";
import { db, photosFor } from "../db.js";
import { paymentInstructions, getSettings } from "../settings.js";
import { tr } from "../i18n.js";
import { paymentsFor, publicPayment, paymentsEnabled } from "../payments.js";

// Only these columns ever leave the server on the buyer side.
const PUBLIC_ITEM_COLS = "id, title, price, currency, status, condition";
const publicMessage = (m) => ({ id: m.id, sender: m.sender, body: m.body, offer: m.offer, created_at: m.created_at });

export function register(app, { requireAdmin, wrap, getItem, updateItem }) {
  const send = (res, e) => {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    throw e;
  };
  const adminConv = (req, res) => {
    const conv = getConv(req.params.id);
    if (!conv) res.status(404).json({ error: "Conversation not found" });
    return conv;
  };

  // ---------------------------------------------------------- buyer (public, token = access key)
  app.get("/chat/:token", (req, res) => {
    res.set("Referrer-Policy", "no-referrer"); // keep the token out of Referer headers
    res.set("X-Robots-Tag", "noindex");
    res.sendFile(path.resolve("public/chat.html"));
  });

  app.get("/api/public/chats/:token", (req, res) => {
    const conv = getConvByToken(req.params.token);
    if (!conv) return res.status(404).json({ error: "Chat not found" });
    const item = db.prepare(`SELECT ${PUBLIC_ITEM_COLS} FROM items WHERE id=?`).get(conv.item_id);
    const after = Number(req.query.after) || 0;
    res.set("Cache-Control", "no-store");
    res.json({
      conversation: { buyer_name: conv.buyer_name, status: conv.status, agreed_price: conv.agreed_price, created_at: conv.created_at },
      item: item ? { ...item, photo: photosFor(item.id)[0]?.url ?? null } : null,
      messages: messagesFor(conv.id, after).map(publicMessage),
      // How to pay: only for this buyer, and only after the seller agreed a price.
      payment: conv.status === "agreed" ? paymentInstructions() : null,
      pickup: conv.pickup ?? null, pickup_ok: !!conv.pickup_ok, paid_at: conv.paid_at ?? null, order_no: conv.id,
      pickup_slots: conv.status === "agreed" ? getSettings().pickup_slots.split("\n").filter(Boolean) : [],
      whatsapp: getSettings().whatsapp, // when set, the conversation continues on WhatsApp
      // Online payment (Mercado Pago): the buyer's own attempts, and whether a pay button makes sense.
      payments: paymentsFor(conv.id).map(publicPayment),
      can_pay_online: paymentsEnabled() && conv.status === "agreed" && conv.agreed_price != null
        && !paymentsFor(conv.id).some((p) => p.status === "approved"),
    });
  });

  app.post("/api/public/chats/:token/messages", publicPostLimit, (req, res) => {
    const conv = getConvByToken(req.params.token);
    if (!conv) return res.status(404).json({ error: "Chat not found" });
    if (getSettings().whatsapp) return res.status(403).json({ error: "The conversation continues on WhatsApp" });
    try { res.status(201).json(publicMessage(buyerMessage(conv, req.body ?? {}))); }
    catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------- seller (admin)
  app.get("/api/chats", requireAdmin, (req, res) => {
    res.json(listConversations({ itemId: Number(req.query.item_id) || undefined }));
  });

  app.get("/api/chats/unread", requireAdmin, (req, res) => res.json(unreadSummary()));

  app.get("/api/chats/:id", requireAdmin, (req, res) => {
    const conv = adminConv(req, res);
    if (!conv) return;
    const item = getItem(conv.item_id);
    if (req.query.read !== "0") markRead(conv);
    res.json({
      ...conv,
      seller_unread: req.query.read !== "0" ? 0 : conv.seller_unread,
      chat_url: `/chat/${conv.token}`,
      latest_buyer_offer: latestOffer(conv.id, "buyer"),
      item: item && {
        id: item.id, title: item.title, price: item.price, currency: item.currency, status: item.status,
        min_price: item.min_price, negotiation_notes: item.negotiation_notes, floor: effectiveFloor(item),
        photo: item.photos[0]?.url ?? null,
      },
      messages: messagesFor(conv.id),
    });
  });

  app.post("/api/chats/:id/messages", requireAdmin, (req, res) => {
    const conv = adminConv(req, res);
    if (!conv) return;
    try { res.status(201).json(sellerMessage(conv, req.body ?? {})); }
    catch (e) { send(res, e); }
  });

  // Accept an offer: status agreed + agreed_price; optionally mark the item reserved.
  app.post("/api/chats/:id/accept", requireAdmin, (req, res) => {
    const conv = adminConv(req, res);
    if (!conv) return;
    const item = getItem(conv.item_id);
    const yes = (v) => v === true || v === "true";
    try {
      if (conv.status === "closed") throw new HttpError(409, "This chat is closed. Reopen it before accepting an offer.");
      const price = parseOffer(req.body?.price) ?? latestOffer(conv.id, "buyer");
      if (price == null) throw new HttpError(400, "Enter the agreed price");
      if (item.min_price != null && price < item.min_price && !yes(req.body?.override_min)) {
        throw new HttpError(409, tr("That is below your minimum price ({min}). Confirm to accept anyway.", { min: item.min_price }));
      }
      // All or nothing: if the optional message is invalid, the chat is not marked agreed.
      const updated = db.transaction(() => {
        const u = setStatus(conv, "agreed", price);
        if (req.body?.message) sellerMessage(u, { body: req.body.message, ai_drafted: yes(req.body.ai_drafted) });
        return u;
      })();
      if (yes(req.body?.reserve) && ["listed", "draft"].includes(item.status)) updateItem(item.id, { status: "reserved" });
      res.json({ ...updated, item_status: getItem(item.id).status });
    } catch (e) { send(res, e); }
  });

  app.post("/api/chats/:id/status", requireAdmin, (req, res) => {
    const conv = adminConv(req, res);
    if (!conv) return;
    const status = req.body?.status;
    if (status === "agreed") return res.status(400).json({ error: "Use accept to agree on a price" });
    try { res.json(setStatus(conv, status)); } catch (e) { send(res, e); }
  });

  app.delete("/api/chats/:id", requireAdmin, (req, res) => {
    const conv = adminConv(req, res);
    if (!conv) return;
    deleteConversation(conv);
    res.json({ ok: true });
  });

  // AI draft. Nothing is sent: the draft goes back to the seller to edit and send.
  app.post("/api/chats/:id/draft", requireAdmin, wrap(async (req, res) => {
    const conv = adminConv(req, res);
    if (!conv) return;
    const item = getItem(conv.item_id);
    try { res.json(await draftReply(item, conv)); } catch (e) { send(res, e); }
  }));
}
