// Markdown renderings used by MCP resources.
import type { Corpus } from "./types.js";

const CATEGORY: Record<string, string> = {
  transaction_status: "وضعیت تراکنش",
  auth: "احراز هویت",
  settlement_lifecycle: "تعیین تکلیف",
  request_validation: "اعتبارسنجی درخواست",
  cardholder: "دارنده کارت",
  infrastructure: "زیرساخت",
  general: "عمومی",
};

const esc = (s: unknown) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function errorsMarkdown(corpus: Corpus): string {
  let md = "# کدهای خطا و وضعیت درگاه پاسارگاد (Dorsa v28)\n\n";
  md += "| کد | English | فارسی | دسته | تکرار؟ | اقدام پیشنهادی |\n|---|---|---|---|---|---|\n";
  for (const code of Object.keys(corpus.errors).sort((a, b) => Number(a) - Number(b))) {
    const e = corpus.errors[code];
    md += `| ${code} | ${esc(e.en)} | ${esc(e.fa)} | ${CATEGORY[e.category] ?? e.category} | ${e.retryable ? "بله" : "خیر"} | ${esc(e.hint)} |\n`;
  }
  return md;
}
