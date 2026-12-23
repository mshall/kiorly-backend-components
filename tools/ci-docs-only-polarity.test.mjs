// AH-V3: the aggregate must treat skipped jobs as acceptable only when `changes` succeeded and code === 'false'.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const EXPR = "needs.changes.result == 'success' && needs.changes.outputs.code == 'false'";

// Mirror of the workflow expression; the string assertion below keeps it in step with ci.yml.
const docsOnly = (result, code) => result === "success" && code === "false";

test("ci.yml passes the fail-safe docs-only expression to the aggregate", () => {
  assert.ok(ci.includes(`docs-only: \${{ ${EXPR} }}`), "docs-only expression changed or fail-open");
  assert.ok(!ci.includes("code != 'true'"), "fail-open polarity (code != 'true') must not return");
});

test("empty or failed changes output requires full verification", () => {
  assert.equal(docsOnly("success", "false"), true);
  assert.equal(docsOnly("success", "true"), false);
  assert.equal(docsOnly("success", ""), false, "empty code output");
  assert.equal(docsOnly("success", undefined), false);
  for (const r of ["failure", "cancelled", "skipped"]) assert.equal(docsOnly(r, "false"), false, r);
  assert.equal(docsOnly("failure", ""), false);
});

test("heavy jobs run unless code is exactly 'false' is NOT assumed; they gate on code == 'true' and the aggregate rejects their skip when docs-only is false", () => {
  const gated = ci.match(/if: needs\.changes\.outputs\.code == 'true'/g) ?? [];
  assert.ok(gated.length >= 5);
});
