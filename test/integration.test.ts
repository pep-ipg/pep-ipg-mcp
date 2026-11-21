import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { generateIntegration, loadIntegrations, resolveStack, STACKS } from "../src/integration.js";
import { DATA_DIR } from "../src/tools.js";

test("every stack in index.json has its files and is in STACKS", () => {
  const all = loadIntegrations();
  assert.deepEqual(Object.keys(all).sort(), [...STACKS].sort());
  for (const s of STACKS) {
    for (const f of all[s].files) {
      const p = path.join(DATA_DIR, "integrations", s, f.path);
      assert.ok(fs.existsSync(p), `${s}: ${f.path} exists`);
      assert.ok(fs.readFileSync(p, "utf-8").length > 100, `${s}: ${f.path} is not empty`);
    }
  }
});

test("generated code keeps the safety-critical parts for every stack", () => {
  for (const s of STACKS) {
    const r = generateIntegration(s);
    assert.ok(r.ok, s);
    const t = r.text;
    assert.match(t, /\/api\/payment\/purchase/, `${s}: purchase`);
    assert.match(t, /\/api\/payment\/verify-payment/, `${s}: verify-payment`);
    assert.match(t, /\/api\/payment\/payment-inquiry/, `${s}: payment-inquiry (reconciliation)`);
    assert.match(t, /\/api\/payment\/reverse-transactions/, `${s}: reverse`);
    assert.match(t, /checkVerify/, `${s}: checkVerify for idempotent verify`);
    assert.match(t, /13428/, `${s}: duplicate verify treated as success`);
    assert.match(t, /13029/, `${s}: confirmed treated as success`);
    assert.match(t, /serviceCode["']?\s*(=>|:)\s*["']8["']/, `${s}: serviceCode "8" as string`);
    assert.match(t, /amount/i, `${s}: amount`);
    assert.match(t, /[Rr]ial/, `${s}: amounts in Rial`);
    assert.match(t, /Go-Live/, `${s}: checklist`);
    assert.doesNotMatch(t, /no-referrer"\s*\)/, `${s}: never sets no-referrer`);
    if (s !== "woocommerce") assert.match(t, /Referrer-Policy/, `${s}: Referrer-Policy on redirect`);
  }
});

test("stack aliases", () => {
  assert.equal(resolveStack("WordPress"), "woocommerce");
  assert.equal(resolveStack("ووکامرس"), "woocommerce");
  assert.equal(resolveStack("php"), "laravel");
  assert.equal(resolveStack("Python FastAPI"), "django");
  assert.equal(resolveStack("golang"), "go");
  assert.equal(resolveStack("TypeScript"), "node-express");
  assert.equal(resolveStack("rust"), undefined);
  const r = generateIntegration("rust");
  assert.equal(r.ok, false);
  assert.match(r.text, /node-express/);
});
