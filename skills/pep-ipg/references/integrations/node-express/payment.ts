// payment.ts — Express routes for the full flow:
//   POST /pay/:orderId        → purchase, store urlId, redirect the browser to the payment page
//   GET  /payment/callback    → verify on the server (never trust the query string), deliver, reverse on failure
//   reconcilePending()        → run every few minutes: settles payments whose callback never arrived
// Env: APP_URL (e.g. https://shop.example.ir — its domain must be registered for the terminal)
import express, { type Request, type Response } from "express";
import * as pep from "./pep.js";

export type PaymentStatus = "pending" | "paid" | "failed" | "reversed";

export interface Payment {
  invoice: string;        // unique per attempt (DB unique constraint)
  orderId: string;
  amountRial: number;
  urlId?: string;
  status: PaymentStatus;
  referenceNumber?: string;
  trackId?: string;
  maskedCard?: string;
  createdAt: Date;
}

/** Implement with your database. updateIfPending must be atomic (UPDATE ... WHERE status = 'pending'). */
export interface PaymentStore {
  orderAmountRial(orderId: string): Promise<number | null>;
  create(p: Payment): Promise<void>;
  byInvoice(invoice: string): Promise<Payment | null>;
  setUrlId(invoice: string, urlId: string): Promise<void>;
  /** Returns true only for the call that moved the payment out of "pending". */
  updateIfPending(invoice: string, patch: Partial<Payment>): Promise<boolean>;
  setStatus(invoice: string, status: PaymentStatus): Promise<void>;
  pendingOlderThan(minutes: number): Promise<Payment[]>;
}

/** Your fulfilment (mark order paid, send e-mail, ...). Throwing triggers a reverse. */
export type Deliver = (p: Payment) => Promise<void>;

const SETTLED_OK = new Set([13029, 13428]);           // already confirmed / already verified → success (idempotent)
const FINAL_FAIL = new Set([13016, 13025, 13030, 13033]);

export function paymentRouter(store: PaymentStore, deliver: Deliver) {
  const router = express.Router();
  const appUrl = (process.env.APP_URL ?? "").replace(/\/+$/, "");

  router.post("/pay/:orderId", async (req: Request, res: Response) => {
    const orderId = String(req.params.orderId);
    const amountRial = await store.orderAmountRial(orderId);
    if (!amountRial) return res.status(404).send("Order not found");

    const invoice = pep.newInvoice();
    await store.create({ invoice, orderId, amountRial, status: "pending", createdAt: new Date() });

    const r = await pep.purchase({ invoice, amountRial, callbackUrl: `${appUrl}/payment/callback`, description: `order ${orderId}` });
    if (r.resultCode !== 0 || !r.data?.url) {
      await store.setStatus(invoice, "failed");
      console.error("purchase failed", invoice, r.resultCode, r.resultMsg);
      return res.status(502).send(`Payment gateway error (${r.resultCode}). Please try again.`);
    }
    await store.setUrlId(invoice, r.data.urlId);
    // The gateway checks the Referer (13402): never send "no-referrer" on the way to the payment page.
    res.setHeader("Referrer-Policy", "origin-when-cross-origin");
    return res.redirect(302, r.data.url);
  });

  router.get("/payment/callback", async (req: Request, res: Response) => {
    const invoice = String(req.query.invoiceId ?? "");
    const status = String(req.query.status ?? "").toLowerCase();
    const p = invoice ? await store.byInvoice(invoice) : null;
    if (!p) return res.status(404).send("Unknown payment");

    if (p.status === "paid") return res.redirect(`/orders/${p.orderId}?paid=1`);
    if (p.status !== "pending") return res.redirect(`/orders/${p.orderId}?paid=0`);

    if (status === "success") {
      const outcome = await settle(store, deliver, p);
      return res.redirect(`/orders/${p.orderId}?paid=${outcome === "paid" ? 1 : outcome === "pending" ? "pending" : 0}`);
    }
    if (status === "unknown") return res.redirect(`/orders/${p.orderId}?paid=pending`); // reconcilePending decides
    await store.updateIfPending(invoice, { status: "failed" });                        // failed / cancel / expire
    return res.redirect(`/orders/${p.orderId}?paid=0`);
  });

  return router;
}

/** Verify one pending payment and act on the result. Safe to call repeatedly. */
export async function settle(store: PaymentStore, deliver: Deliver, p: Payment): Promise<PaymentStatus> {
  if (!p.urlId) return "pending";
  const v = await pep.verifyPayment(p.invoice, p.urlId);

  if (v.resultCode === 0 && v.data) {
    if (Number(v.data.amount) !== p.amountRial) {
      console.error("amount mismatch, reversing", p.invoice, v.data.amount, p.amountRial);
      await pep.reverse(p.invoice, p.urlId);
      await store.updateIfPending(p.invoice, { status: "reversed" });
      return "reversed";
    }
    return markPaidAndDeliver(store, deliver, p, {
      referenceNumber: v.data.referenceNumber, trackId: v.data.trackId, maskedCard: v.data.maskedCardNumber,
    });
  }
  if (SETTLED_OK.has(v.resultCode)) return markPaidAndDeliver(store, deliver, p, {});
  if (FINAL_FAIL.has(v.resultCode)) {
    await store.updateIfPending(p.invoice, { status: "failed" });
    return "failed";
  }
  if (v.resultCode === 13075) return resolveByInquiry(store, deliver, p, false); // verify window passed
  // Retryable or unexpected: keep pending; reconcilePending() tries again.
  console.warn("verify not decided, will retry", p.invoice, v.resultCode, v.resultMsg);
  return "pending";
}

async function markPaidAndDeliver(store: PaymentStore, deliver: Deliver, p: Payment, extra: Partial<Payment>): Promise<PaymentStatus> {
  const won = await store.updateIfPending(p.invoice, { status: "paid", ...extra });
  if (!won) return (await store.byInvoice(p.invoice))?.status ?? "pending"; // another request already handled it
  try {
    await deliver({ ...p, status: "paid", ...extra });
    return "paid";
  } catch (e) {
    // Fulfilment failed after a successful verify: give the money back (only within the reverse window, default 25 min).
    console.error("delivery failed, reversing", p.invoice, e);
    const r = await pep.reverse(p.invoice, p.urlId!);
    await store.setStatus(p.invoice, r.resultCode === 0 ? "reversed" : "paid");
    if (r.resultCode !== 0) console.error("reverse failed: refund manually", p.invoice, r.resultCode);
    return r.resultCode === 0 ? "reversed" : "paid";
  }
}

async function resolveByInquiry(store: PaymentStore, deliver: Deliver, p: Payment, mayVerify = true): Promise<PaymentStatus> {
  const q = await pep.inquiry(p.invoice);
  if (q.resultCode !== 0 || !q.data) return "pending";
  switch (q.data.status) {
    case 0: return mayVerify ? settle(store, deliver, p) : "pending"; // paid, not verified yet → verify
    case 13029: case 13034: return markPaidAndDeliver(store, deliver, p, {});
    case 13016: case 13025: case 13033:
      await store.updateIfPending(p.invoice, { status: "failed" });
      return "failed";
    default: return "pending";                                        // 2 = unknown → try later
  }
}

/** Cron every 5 minutes. Settles payments whose user closed the browser or whose callback failed. */
export async function reconcilePending(store: PaymentStore, deliver: Deliver, olderThanMinutes = 5): Promise<void> {
  for (const p of await store.pendingOlderThan(olderThanMinutes)) {
    if (!p.urlId) { await store.updateIfPending(p.invoice, { status: "failed" }); continue; } // purchase never succeeded
    await resolveByInquiry(store, deliver, p);
  }
}
