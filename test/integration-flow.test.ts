// Runs the generated Node/Express integration (data/integrations/node-express) against the sandbox:
// the code we hand to merchants must actually work end to end.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startSandbox, type Sandbox } from "../src/sandbox/server.js";

type Mod = typeof import("../data/integrations/node-express/payment.js");
type Payment = import("../data/integrations/node-express/payment.js").Payment;

let sb: Sandbox;
let app: Server | undefined;
let base = "";
let mod: Mod;
const payments = new Map<string, Payment>();
const delivered: string[] = [];
let failDelivery = false;

const store = {
  orderAmountRial: async (id: string) => (id.startsWith("order") ? 250_000 : null),
  create: async (p: Payment) => void payments.set(p.invoice, { ...p }),
  byInvoice: async (inv: string) => (payments.has(inv) ? { ...payments.get(inv)! } : null),
  setUrlId: async (inv: string, urlId: string) => void (payments.get(inv)!.urlId = urlId),
  updateIfPending: async (inv: string, patch: Partial<Payment>) => {
    const p = payments.get(inv);
    if (!p || p.status !== "pending") return false;
    Object.assign(p, patch);
    return true;
  },
  setStatus: async (inv: string, status: Payment["status"]) => void (payments.get(inv)!.status = status),
  pendingOlderThan: async (min: number) =>
    [...payments.values()].filter((p) => p.status === "pending" && Date.now() - p.createdAt.getTime() >= min * 60_000).map((p) => ({ ...p })),
};
const deliver = async (p: Payment) => {
  if (failDelivery) throw new Error("warehouse down");
  delivered.push(p.invoice);
};

before(async () => {
  sb = await startSandbox({ port: 0, config: { refererCheck: "off" } });
  let express: typeof import("express").default;
  try {
    express = (await import("express")).default;
  } catch {
    return; // express is a runtime dependency; only missing in a partial local install
  }
  const srv = express();
  app = srv.listen(0, "127.0.0.1");
  await new Promise<void>((r) => app!.once("listening", () => r()));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    PEP_BASE_URL: sb.baseUrl, PEP_USERNAME: "sandbox", PEP_PASSWORD: "sandbox", PEP_TERMINAL: "1234567", APP_URL: base,
  });
  mod = await import("../data/integrations/node-express/payment.js");
  srv.use(mod.paymentRouter(store, deliver));
});

after(async () => {
  await sb?.close();
  app?.closeAllConnections();
  await new Promise<void>((r) => (app ? app.close(() => r()) : r()));
});

/** Merchant checkout → gateway page → cardholder picks an outcome. Returns the callback URL. */
async function checkout(orderId: string, outcome: string) {
  const pay = await fetch(`${base}/pay/${orderId}`, { method: "POST", redirect: "manual" });
  assert.equal(pay.status, 302, await pay.clone().text());
  assert.equal(pay.headers.get("referrer-policy"), "origin-when-cross-origin");
  const pageUrl = pay.headers.get("location")!;
  assert.equal((await fetch(pageUrl)).status, 200);
  const res = await fetch(pageUrl, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `outcome=${outcome}`,
  });
  assert.equal(res.status, 302);
  const cb = new URL(res.headers.get("location")!);
  assert.equal(cb.origin + cb.pathname, `${base}/payment/callback`);
  return cb;
}
const follow = async (u: URL) => {
  const r = await fetch(u, { redirect: "manual" });
  assert.equal(r.status, 302);
  return r.headers.get("location")!;
};

test("success: server-side verify, delivered once, replayed callback does not deliver again", async (t) => {
  if (!app) return t.skip("express not installed");
  const cb = await checkout("order-1", "success");
  const inv = cb.searchParams.get("invoiceId")!;
  assert.match(await follow(cb), /paid=1/);
  const p = payments.get(inv)!;
  assert.equal(p.status, "paid");
  assert.ok(p.referenceNumber && p.maskedCard);
  assert.match(await follow(cb), /paid=1/);
  assert.deepEqual(delivered.filter((d) => d === inv), [inv]);
});

test("forged callback status=success for a cancelled payment is not trusted", async (t) => {
  if (!app) return t.skip("express not installed");
  const cb = await checkout("order-2", "cancel");
  const inv = cb.searchParams.get("invoiceId")!;
  cb.searchParams.set("status", "success");
  assert.match(await follow(cb), /paid=0/);
  assert.equal(payments.get(inv)!.status, "failed");
  assert.ok(!delivered.includes(inv));
});

test("delivery failure after verify → reverse", async (t) => {
  if (!app) return t.skip("express not installed");
  failDelivery = true;
  try {
    const cb = await checkout("order-3", "success");
    const inv = cb.searchParams.get("invoiceId")!;
    await follow(cb);
    assert.equal(payments.get(inv)!.status, "reversed");
  } finally {
    failDelivery = false;
  }
});

test("callback never arrives → reconciliation verifies and delivers", async (t) => {
  if (!app) return t.skip("express not installed");
  const cb = await checkout("order-4", "success"); // user closes the browser: callback not followed
  const inv = cb.searchParams.get("invoiceId")!;
  assert.equal(payments.get(inv)!.status, "pending");
  await mod.reconcilePending(store, deliver, 0);
  assert.equal(payments.get(inv)!.status, "paid");
  assert.ok(delivered.includes(inv));
});

test("verify timeout keeps the payment pending; reconciliation settles it later", async (t) => {
  if (!app) return t.skip("express not installed");
  sb.store.addFault({ endpoint: "verify-payment", mode: "error", code: 13005, delaySec: 0, remaining: 1 });
  const cb = await checkout("order-5", "success");
  const inv = cb.searchParams.get("invoiceId")!;
  assert.match(await follow(cb), /paid=pending/);
  assert.equal(payments.get(inv)!.status, "pending");
  await mod.reconcilePending(store, deliver, 0);
  assert.equal(payments.get(inv)!.status, "paid");
});
