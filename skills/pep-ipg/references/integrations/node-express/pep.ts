// pep.ts — Pasargad IPG (Dorsa) client: token cache, purchase, verify, inquiry, reverse.
// Env: PEP_BASE_URL, PEP_USERNAME, PEP_PASSWORD, PEP_TERMINAL
// Node 18+ (global fetch). No dependencies.

const BASE_URL = mustEnv("PEP_BASE_URL").replace(/\/+$/, "");
const TERMINAL = Number(mustEnv("PEP_TERMINAL"));
const TIMEOUT_MS = 15_000;

export interface PepResponse<T = unknown> {
  resultCode: number;
  resultMsg?: string;
  data?: T;
}
export interface PurchaseData { urlId: string; url: string }
export interface VerifyData {
  invoice: string;
  referenceNumber: string;
  trackId: string;
  maskedCardNumber: string;
  hashedCardNumber: string;
  requestDate: string;
  amount: number;
}
export interface InquiryData { status: number; trackId?: string; referenceNumber?: string; amount?: number }

/** Codes where the call itself did not reach a decision; retry later (never treat as failed). */
export const RETRYABLE = new Set([500, 13005, 13084, 13085, 13087, 13090, 13091, 13096, 13097]);
const AUTH_CODES = new Set([401, 13001, 13002, 13004, 13008]);

let cached: { token: string; exp: number } | null = null;
let inflight: Promise<string> | null = null;

async function getToken(force = false): Promise<string> {
  if (force) cached = null;
  if (cached && cached.exp - 30 > Date.now() / 1000) return cached.token;
  inflight ??= (async () => {
    const body = await post<{ resultCode: number; resultMsg?: string; token?: string }>("/token/getToken", {
      username: mustEnv("PEP_USERNAME"),
      password: mustEnv("PEP_PASSWORD"),
    });
    if (body.resultCode !== 0 || !body.token) throw new Error(`getToken failed: ${body.resultCode} ${body.resultMsg ?? ""}`);
    const claims = JSON.parse(Buffer.from(body.token.split(".")[1], "base64url").toString());
    cached = { token: body.token, exp: Number(claims.exp) || Date.now() / 1000 + 300 };
    return body.token;
  })().finally(() => (inflight = null));
  return inflight;
}

async function post<T>(path: string, data: unknown, token?: string): Promise<T & { httpStatus: number }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { body = { resultCode: res.status === 401 ? 401 : 500, resultMsg: text.slice(0, 200) }; }
  if (res.status === 401) body.resultCode = 401;
  return { ...(body as T), httpStatus: res.status };
}

/** Authenticated call with one re-login on an auth error. Network errors and timeouts become resultCode 500. */
export async function call<T>(path: string, data: unknown): Promise<PepResponse<T>> {
  try {
    let body = await post<PepResponse<T>>(path, data, await getToken());
    if (AUTH_CODES.has(body.resultCode)) body = await post<PepResponse<T>>(path, data, await getToken(true));
    return body;
  } catch (e) {
    return { resultCode: 500, resultMsg: (e as Error).message };
  }
}

export function purchase(p: { invoice: string; amountRial: number; callbackUrl: string; mobile?: string; description?: string }) {
  if (!Number.isInteger(p.amountRial) || p.amountRial <= 0) throw new Error("amountRial must be a positive integer (Rial)");
  return call<PurchaseData>("/api/payment/purchase", {
    invoice: p.invoice,
    invoiceDate: new Date().toISOString().slice(0, 10).replace(/-/g, "/"),
    amount: p.amountRial,
    callbackApi: p.callbackUrl,
    mobileNumber: p.mobile ?? "",
    serviceCode: "8",
    serviceType: "PURCHASE",
    terminalNumber: TERMINAL,
    description: p.description ?? "",
  });
}

export const verifyPayment = (invoice: string, urlId: string) =>
  call<VerifyData>("/api/payment/verify-payment", { invoice, urlId, checkVerify: true });

export const inquiry = (invoice: string) =>
  call<InquiryData>("/api/payment/payment-inquiry", { invoiceId: invoice, checkVerify: true });

export const reverse = (invoice: string, urlId: string) =>
  call("/api/payment/reverse-transactions", { invoice, urlId });

/** Unique numeric invoice per payment attempt (a retry needs a new invoice, otherwise 13003). */
export function newInvoice(): string {
  return `${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, "0")}`;
}

function mustEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}
