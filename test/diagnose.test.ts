import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCorpus } from "../src/tools.js";
import { loadSpec } from "../src/spec.js";
import { diagnose, formatDiagnosis } from "../src/diagnose.js";

const corpus = loadCorpus();
const spec = loadSpec();
const titles = (d: ReturnType<typeof diagnose>) => d.findings.map((f) => f.title).join(" | ");

test("verify with full url instead of urlId → 13009 explained + field error", () => {
  const d = diagnose(corpus, spec, {
    endpoint: "verify-payment",
    request: { invoice: "1", urlId: "https://pay.example/abc" },
    response: { resultCode: 13009 },
  });
  assert.equal(d.resultCode, 13009);
  assert.equal(d.findings[0].severity, "error");
  assert.match(titles(d), /13009/);
  assert.ok(d.findings.some((f) => f.title.includes("urlId") && f.code === 13009));
  assert.equal(d.next?.action, "ESCALATE");
});

test("13402 with no-referrer policy and no Referer", () => {
  const d = diagnose(corpus, spec, { endpoint: "purchase", result_code: 13402, headers: { "referrer-policy": "no-referrer" } });
  assert.match(titles(d), /Referrer-Policy: no-referrer/);
  assert.match(titles(d), /Referer خالی/);
});

test("13028 names the callback domain", () => {
  const d = diagnose(corpus, spec, {
    endpoint: "purchase",
    request: { invoice: "1", invoiceDate: "x", amount: 10000, callbackApi: "https://www.shop.ir/cb", serviceCode: "8", serviceType: "PURCHASE", terminalNumber: 1 },
    response: JSON.stringify({ resultCode: 13028 }),
  });
  assert.match(titles(d), /www\.shop\.ir/);
});

test("inquiry: resultCode 0 with failed status is not a success", () => {
  const d = diagnose(corpus, spec, { endpoint: "payment-inquiry", response: { resultCode: 0, data: { status: 13025 } } });
  assert.equal(d.next?.action, "DO_NOT_DELIVER");
  assert.match(titles(d), /13025/);
});

test("callback success + timeout in logs → verify, keep pending", () => {
  const d = diagnose(corpus, spec, { callback_url: "/cb?invoiceId=9&status=success&referenceNumber=1&trackId=2", logs: "verify failed: ETIMEDOUT" });
  assert.equal(d.next?.action, "VERIFY");
  assert.match(titles(d), /timeout/);
  assert.ok(!d.findings.some((f) => f.title.includes("invoiceId")));
});

test("auth errors check the Authorization header", () => {
  const d = diagnose(corpus, spec, { endpoint: "purchase", http_status: 401, headers: { Authorization: "abc" } });
  assert.equal(d.resultCode, 401);
  assert.match(titles(d), /Authorization/);
});

test("retryable verify error → RETRY_VERIFY, not failed", () => {
  const d = diagnose(corpus, spec, { endpoint: "verify-payment", result_code: 13005 });
  assert.equal(d.next?.action, "RETRY_VERIFY");
  assert.equal(d.findings[0].severity, "warning");
});

test("nothing to go on → asks for more data; output is readable", () => {
  const d = diagnose(corpus, spec, {});
  assert.equal(d.findings.length, 1);
  assert.match(formatDiagnosis(d), /request و response/);
  assert.match(formatDiagnosis(diagnose(corpus, spec, { endpoint: "verify-payment", result_code: 13029 })), /DELIVER/);
});
