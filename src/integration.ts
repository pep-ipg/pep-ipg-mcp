// generate_integration: complete, reviewed integration code for a stack, from data/integrations/.
// The code there is linted in CI (tsc, php -l, py_compile, go vet) and the Node version runs against the sandbox.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./tools.js";

export const STACKS = ["node-express", "laravel", "django", "go", "woocommerce"] as const;
export type Stack = (typeof STACKS)[number];

interface StackInfo {
  title: string;
  requires: string;
  files: Array<{ path: string; lang: string; role: string }>;
  setup: string[];
}

export function loadIntegrations(dataDir: string = DATA_DIR): Record<Stack, StackInfo> {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "integrations", "index.json"), "utf-8"));
}

/** Map common user wording to a stack id ("php", "wordpress", "fastapi"...). */
export function resolveStack(input: string): Stack | undefined {
  const s = input.trim().toLowerCase();
  if ((STACKS as readonly string[]).includes(s)) return s as Stack;
  const aliases: Array<[RegExp, Stack]> = [
    [/woo|wordpress|wp\b|وردپرس|ووکامرس/, "woocommerce"],
    [/laravel|لاراول|php/, "laravel"],
    [/django|جنگو|python|پایتون|fastapi|flask/, "django"],
    [/\bgo\b|golang|گو\b/, "go"],
    [/node|express|typescript|\bts\b|javascript|\bjs\b|nest|next/, "node-express"],
  ];
  return aliases.find(([re]) => re.test(s))?.[1];
}

const FLOW = `## فلو
1. **POST /pay** — یک ردیف پرداخت با \`invoice\` یکتا (هر تلاش، فاکتور جدید) ← \`getToken\` (کش‌شده) ← \`purchase\` ← ذخیره \`urlId\` ← هدایت **مرورگر** به \`data.url\` با \`Referrer-Policy: origin-when-cross-origin\`.
2. **GET callback** — \`status\` در QueryString قابل جعل است: فقط اگر \`success\` بود \`verify-payment\` سمت سرور (با \`checkVerify: true\`) و **تطبیق مبلغ**؛ بعد تحویل خدمت. \`unknown\` را به job تعیین تکلیف بسپارید.
3. **تحویل خدمت** — فقط بعد از verify موفق، و idempotent (\`13029\` و \`13428\` یعنی قبلاً موفق شده). اگر تحویل شکست خورد → \`reverse-transactions\` در مهلت (پیش‌فرض ۲۵ دقیقه).
4. **job تعیین تکلیف (هر ۵ دقیقه)** — پرداخت‌های pending با \`payment-inquiry\`: \`0\` ← verify، \`13029\`/\`13034\` ← موفق، \`13016\`/\`13025\`/\`13033\` ← ناموفق، \`2\` ← بعداً.
5. **خطاهای زیرساختی** (\`500\`، \`13005\`، \`13084\`، \`13085\`، \`13096\`، timeout) هیچ‌وقت «ناموفق» حساب نمی‌شوند؛ پرداخت pending می‌ماند تا job تصمیم بگیرد.`;

const SANDBOX = `## تست با شبیه‌ساز (بدون درگاه واقعی)
\`\`\`bash
npx -y -p pep-ipg-mcp pep-ipg-sandbox        # http://127.0.0.1:8787
\`\`\`
\`PEP_BASE_URL=http://127.0.0.1:8787\`، \`PEP_USERNAME=sandbox\`، \`PEP_PASSWORD=sandbox\`، \`PEP_TERMINAL=1234567\`.
سناریوها را با ابزارهای \`sandbox_*\` اجرا کنید: پرداخت موفق، لغو، نامشخص (\`unknown\`)، timeout در verify (\`sandbox_inject\`)، verify اعمال‌شده با پاسخ خطا (\`applied_then_error\`) و Referer سخت‌گیر (\`sandbox_configure\`).`;

const CHECKLIST = `## چک‌لیست قبل از Go-Live
- [ ] \`amount\` عدد صحیح و **به ریال** است (تومان × ۱۰).
- [ ] ستون \`invoice\` در دیتابیس UNIQUE است و \`urlId\` کنار آن ذخیره می‌شود.
- [ ] تحویل خدمت فقط بعد از verify موفق و تطبیق مبلغ؛ هرگز بر اساس \`status\` در callback.
- [ ] job تعیین تکلیف هر ۵ دقیقه اجرا می‌شود.
- [ ] دامنه callback (دقیقاً، با/بدون www)، Referer و IP خروجی سرور در پنل پذیرندگی ثبت شده‌اند (13028، 13402، 13422).
- [ ] هیچ صفحه‌ای در مسیر پرداخت \`Referrer-Policy: no-referrer\` نمی‌فرستد.
- [ ] شماره کارت، CVV2، PIN و توکن در لاگ‌ها نیست.`;

export function generateIntegration(stackInput: string, dataDir: string = DATA_DIR): { ok: true; text: string; stack: Stack } | { ok: false; text: string } {
  const stack = resolveStack(stackInput);
  const all = loadIntegrations(dataDir);
  if (!stack) {
    const list = STACKS.map((s) => `- \`${s}\` — ${all[s].title}`).join("\n");
    return { ok: false, text: `پشتهٔ «${stackInput}» پشتیبانی نمی‌شود. گزینه‌ها:\n${list}\n\nبرای زبان‌های دیگر، نسخه Node یا Go را مرجع بگیرید و \`get_auth_flow\` را برای کلاینت توکن ببینید.` };
  }
  const info = all[stack];
  const dir = path.join(dataDir, "integrations", stack);
  const files = info.files.map((f) => {
    const code = fs.readFileSync(path.join(dir, f.path), "utf-8").trimEnd();
    return `### \`${f.path}\`\n${f.role}\n\n\`\`\`${f.lang}\n${code}\n\`\`\``;
  });
  const setup = info.setup.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const text = [
    `# پیاده‌سازی کامل درگاه پاسارگاد — ${info.title}`,
    `پیش‌نیاز: ${info.requires}. کد کامل است و فقط باید لایه دیتابیس و تحویل خدمت را به سیستم خودتان وصل کنید.`,
    FLOW,
    `## راه‌اندازی\n${setup}`,
    `## فایل‌ها\n\n${files.join("\n\n")}`,
    SANDBOX,
    CHECKLIST,
    `> مرجع: مستند Dorsa v28. برای جزئیات هر سرویس \`get_doc\` (purchase، verify-payment، payment-inquiry، reverse-payment) و برای هر کد خطا \`get_error_code\` را ببینید. اگر خطا گرفتید، \`diagnose_integration\` را با request/response صدا بزنید.`,
  ].join("\n\n");
  return { ok: true, text, stack };
}
