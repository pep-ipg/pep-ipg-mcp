// diagnose_integration: given what a merchant saw (request, response, HTTP status, callback URL,
// headers, log lines), explain what went wrong and what to do next. Rule-based, no network.
import type { Corpus } from "./types.js";
import { findEndpoint, type Spec } from "./spec.js";
import { validatePayload } from "./validate.js";
import { decide, type Decision } from "./decision.js";

export interface DiagnoseInput {
  endpoint?: string;
  request?: unknown;
  response?: unknown;
  http_status?: number;
  result_code?: number;
  callback_url?: string;
  headers?: Record<string, string>;
  logs?: string;
}

export interface Finding {
  severity: "error" | "warning" | "info";
  title: string;
  detail: string;
  fix?: string;
  code?: number;
}

export interface Diagnosis {
  endpoint?: string;
  resultCode?: number;
  findings: Finding[];
  next?: Decision;
}

const AUTH = new Set([401, 13001, 13002, 13004, 13008]);
const INFRA_LOG = /(timeout|timed out|etimedout|econnreset|econnrefused|enotfound|socket hang up|eai_again|504|502|503|cURL error 28)/i;

function obj(v: unknown): Record<string, unknown> | undefined {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return undefined; }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function header(h: Record<string, string> | undefined, name: string): string | undefined {
  if (!h) return undefined;
  const k = Object.keys(h).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? String(h[k]) : undefined;
}

export function diagnose(corpus: Corpus, spec: Spec, input: DiagnoseInput): Diagnosis {
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);
  const ep = input.endpoint ? findEndpoint(spec, input.endpoint) : undefined;
  const req = obj(input.request);
  const res = obj(input.response);

  // ---- result code ----
  let code: number | undefined = input.result_code;
  if (code === undefined && res && res.resultCode !== undefined && res.resultCode !== null) code = Number(res.resultCode);
  if (code === undefined && input.http_status === 401) code = 401;

  if (input.endpoint && !ep)
    add({ severity: "warning", title: "سرویس ناشناخته", detail: `«${input.endpoint}» در مستند نیست.`, fix: `یکی از این‌ها: ${spec.endpoints.map((e) => e.id).join(", ")}` });

  if (code !== undefined && code !== 0) {
    const e = corpus.errors[String(code)];
    if (e)
      add({
        severity: e.retryable ? "warning" : "error",
        title: `کد ${code}: ${e.fa}`,
        detail: `${e.en}${e.retryable ? " — خطای موقت/زیرساختی (قابل تکرار)." : ""}`,
        fix: e.hint ?? (e.retryable ? "با backoff تکرار کنید؛ تراکنش را ناموفق حساب نکنید و با payment-inquiry تعیین تکلیف کنید." : undefined),
        code,
      });
    else add({ severity: "warning", title: `کد ${code} در جدول خطاهای مستند نیست`, detail: "شاید کد HTTP یا کد سیستم شما باشد.", code });
  }

  // ---- HTTP / network ----
  if (input.http_status && input.http_status >= 500)
    add({ severity: "warning", title: `HTTP ${input.http_status}`, detail: "پاسخ سرور درگاه خطای سمت سرور است.", fix: "تراکنش را ناموفق ثبت نکنید؛ با backoff تکرار و در صورت نیاز payment-inquiry." });
  if (input.http_status === 404 && ep)
    add({ severity: "error", title: "HTTP 404", detail: `مسیر صحیح ${ep.path} است (POST).`, fix: "base URL را بدون مسیر اضافه تنظیم کنید و مسیر را دقیقاً مطابق مستند بزنید." });
  if (input.http_status === 405)
    add({ severity: "error", title: "HTTP 405", detail: "همه سرویس‌ها POST با بدنه JSON هستند.", fix: "متد POST و Content-Type: application/json." });
  if (input.logs && INFRA_LOG.test(input.logs))
    add({ severity: "warning", title: "خطای شبکه/timeout در لاگ", detail: "درخواست به پاسخ قطعی نرسیده است.", fix: "اگر روی verify بوده، تکرار verify امن است (checkVerify=true). سفارش را pending نگه دارید و با payment-inquiry تعیین تکلیف کنید." });

  // ---- request validation ----
  if (ep && input.request !== undefined) {
    const report = validatePayload(spec, ep, req ?? input.request);
    for (const i of report.issues)
      add({ severity: i.severity, title: `فیلد ${i.field ?? "body"}`, detail: i.message, ...(i.likelyCode ? { code: i.likelyCode } : {}) });
  }
  if (req && typeof req.amount === "number" && req.amount > 0 && req.amount < 10_000 && (!ep || ep.fields.some((f) => f.name === "amount")))
    add({ severity: "info", title: "مبلغ کم است", detail: `amount=${req.amount} ریال (= ${req.amount / 10} تومان).`, fix: "مطمئن شوید مبلغ به ریال است، نه تومان." });

  // ---- auth ----
  if (code !== undefined && AUTH.has(code)) {
    const auth = header(input.headers, "authorization");
    if (input.headers && !auth) add({ severity: "error", title: "هدر Authorization ارسال نشده", detail: "سرویس‌ها (به‌جز getToken) توکن می‌خواهند.", fix: "Authorization: Bearer <token>" });
    else if (auth && !/^Bearer\s+\S+/.test(auth)) add({ severity: "error", title: "فرمت Authorization غلط است", detail: `مقدار فعلی با «Bearer » شروع نمی‌شود.`, fix: "Authorization: Bearer <token>" });
    add({ severity: "info", title: "مدیریت توکن", detail: "اعتبار پیش‌فرض توکن ۱۰ دقیقه است (claim exp).", fix: "توکن را کش کنید، ۳۰ ثانیه قبل از exp تمدید کنید و روی 401 یک‌بار دوباره getToken و تکرار." });
  }

  // ---- code specific ----
  if (code === 13402) {
    const referer = header(input.headers, "referer");
    const policy = header(input.headers, "referrer-policy") ?? (input.logs?.match(/referrer-policy[:=]\s*([\w-]+)/i)?.[1]);
    if (policy && /no-referrer|same-origin/i.test(policy) && !/when-cross-origin/i.test(policy))
      add({ severity: "error", title: `Referrer-Policy: ${policy}`, detail: "با این policy مرورگر Referer را به درگاه نمی‌فرستد.", fix: "روی صفحه/پاسخی که کاربر را به درگاه می‌برد Referrer-Policy: origin-when-cross-origin (یا origin) بگذارید." });
    if (input.headers && !referer)
      add({ severity: "warning", title: "Referer خالی است", detail: "هدایت از سمت سرور یا WebView/اپ موبایل Referer ندارد.", fix: "هدایت را در مرورگر کاربر (redirect/فرم) انجام دهید؛ در اپ از یک صفحه واسط روی دامنه ثبت‌شده عبور دهید." });
  }
  if (code === 13028 && req?.callbackApi) {
    try {
      const u = new URL(String(req.callbackApi));
      add({ severity: "error", title: `دامنه callback: ${u.hostname}`, detail: "این دامنه دقیقاً باید در ثبت‌نام ترمینال باشد.", fix: `در پنل پذیرندگی «${u.hostname}» را ثبت کنید${u.hostname.startsWith("www.") ? " (یا www را حذف کنید)" : " (اگر www هم استفاده می‌شود، آن را هم)"}.` });
    } catch { /* invalid URL reported by validation */ }
  }
  if (code === 13003)
    add({ severity: "error", title: "invoice تکراری", detail: `invoice «${req?.invoice ?? "?"}» قبلاً استفاده شده است.`, fix: "برای هر تلاش پرداخت یک ردیف/فاکتور جدید بسازید؛ ستون invoice را UNIQUE کنید." });
  if (code === 13422)
    add({ severity: "error", title: "IP سرور مجاز نیست", detail: "درخواست از IPی آمده که برای ترمینال ثبت نشده.", fix: "IP خروجی واقعی (پشت NAT/لود بالانسر/Docker) را با `curl ifconfig.me` روی همان سرور بگیرید و ثبت کنید." });

  // ---- response shape ----
  if (res && ep && code === 0) {
    if (ep.id === "topup-bill" && typeof res.data === "object")
      add({ severity: "info", title: "شکل پاسخ pre-transaction", detail: "در این سرویس data رشته (آدرس صفحه پرداخت) است.", fix: "urlId را بخش انتهایی مسیر URL بگیرید." });
    if (ep.id === "purchase" && typeof res.data === "string")
      add({ severity: "warning", title: "شکل پاسخ purchase", detail: "در purchase، data آبجکت {urlId, url} است.", fix: "کاربر را به data.url هدایت و data.urlId را ذخیره کنید." });
  }

  // ---- callback ----
  let callbackStatus: string | undefined;
  if (input.callback_url) {
    try {
      const u = new URL(input.callback_url, "https://merchant.example");
      callbackStatus = u.searchParams.get("status")?.toLowerCase() ?? undefined;
      const inv = u.searchParams.get("invoiceId");
      if (!inv) add({ severity: "warning", title: "invoiceId در callback نیست", detail: "پارامترهای callback: invoiceId، status، referenceNumber، trackId.", fix: "ممکن است فریم‌ورک QueryString را حذف کرده باشد (redirect با trailing slash یا rewrite)." });
      add({ severity: "info", title: `callback: status=${callbackStatus ?? "?"}`, detail: "پارامترهای callback از مرورگر می‌آیند و قابل جعل‌اند.", fix: callbackStatus === "success" ? "verify-payment سمت سرور با invoice و urlId ذخیره‌شده؛ مبلغ را تطبیق دهید و فقط بعد از آن خدمت بدهید." : "verify نزنید؛ اگر unknown است با payment-inquiry تعیین تکلیف کنید." });
    } catch {
      add({ severity: "warning", title: "callback_url قابل parse نیست", detail: input.callback_url });
    }
  }

  // ---- inquiry status ----
  let inquiryStatus: number | undefined;
  if (res && ep && /payment-inquiry/.test(ep.id) && code === 0) {
    const st = obj(res.data)?.status;
    if (st !== undefined) {
      inquiryStatus = Number(st);
      add({ severity: "info", title: `وضعیت تراکنش (data.status) = ${inquiryStatus}`, detail: "resultCode وضعیت فراخوانی است و data.status وضعیت تراکنش؛ resultCode=0 به معنی پرداخت موفق نیست." });
    }
  }

  // ---- verify amount ----
  if (res && ep?.id === "verify-payment" && code === 0) {
    const paid = Number(obj(res.data)?.amount);
    if (Number.isFinite(paid)) add({ severity: "info", title: `مبلغ پرداخت‌شده: ${paid} ریال`, detail: "قبل از تحویل خدمت با مبلغ سفارش تطبیق دهید.", fix: "اگر برابر نبود، reverse بزنید و خدمت ندهید." });
  }

  // ---- next action ----
  let next: Decision | undefined;
  if (ep && /verify|confirm/.test(ep.id) && code !== undefined) next = decide({ verify_result_code: code });
  else if (inquiryStatus !== undefined) next = decide({ inquiry_status: inquiryStatus });
  else if (callbackStatus) next = decide({ callback_status: callbackStatus });

  if (!findings.length)
    add({ severity: "info", title: "مشکلی پیدا نشد", detail: "با داده‌های داده‌شده خطای مشخصی دیده نمی‌شود.", fix: "request و response کامل (بدون رمز و توکن)، endpoint و کد HTTP را بدهید." });

  const order = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  return { ...(ep ? { endpoint: ep.id } : {}), ...(code !== undefined ? { resultCode: code } : {}), findings, ...(next ? { next } : {}) };
}

export function formatDiagnosis(d: Diagnosis): string {
  const icon = { error: "❌", warning: "⚠️", info: "ℹ️" };
  const lines = [`# عیب‌یابی${d.endpoint ? ` — ${d.endpoint}` : ""}${d.resultCode !== undefined ? ` (resultCode ${d.resultCode})` : ""}`, ""];
  for (const f of d.findings) {
    lines.push(`${icon[f.severity]} **${f.title}** — ${f.detail}`);
    if (f.fix) lines.push(`   ↳ راه‌حل: ${f.fix}`);
  }
  if (d.next) {
    lines.push("", `## اقدام بعدی: \`${d.next.action}\` (تحویل خدمت: ${d.next.deliver})`);
    if (d.next.endpoint) lines.push(`سرویس: \`${d.next.endpoint}\``);
    for (const r of d.next.reasons) lines.push(`- ${r}`);
  }
  return lines.join("\n");
}
