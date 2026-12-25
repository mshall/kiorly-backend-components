import type { IssueRequest, IssuerAdapter, WalletOperation } from './types';
import { WALLET_DEVICE_CLASSES, WALLET_ERROR_CODES, WALLET_TEMPLATE_IDS, type WalletResult } from './vocabulary';

const OPS: readonly WalletOperation[] = ['issue', 'update', 'revoke', 'status'];
const SECRET_SHAPES = [/-----BEGIN [A-Z ]*(PRIVATE|CERTIFICATE)/i, /private[_-]?key/i, /\bsecret\b/i, /\bpassword\b/i, /\bBearer\s+[A-Za-z0-9._-]{16,}/, /AKIA[0-9A-Z]{16}/];
/**
 * Conformance checks every issuer adapter must pass (design section 10), including the fake and, later, the Apple, Google and Huawei skeletons (WN-03). Returns the list of problems: empty = conforms.
 * It never calls a network on its own: `sample` is the request used for the issue probe, so a real adapter is only probed by the test that chooses to.
 * Rules checked: describe() is pure and closed; every listed operation has a method and every method is listed (absence means explicit UNSUPPORTED, not silent success);
 * health() carries no secret-looking key; a failure result is a closed code with no provider text; an artifact is not key material.
 */
export async function adapterConformanceProblems(adapter: IssuerAdapter, sample?: IssueRequest): Promise<string[]> {
  const problems: string[] = [];
  const d = adapter.describe();
  if (JSON.stringify(adapter.describe()) !== JSON.stringify(d)) problems.push('describe() is not stable (must be pure)');
  for (const [t, def] of Object.entries(d.types)) {
    if (!(WALLET_TEMPLATE_IDS as readonly string[]).includes(t)) problems.push(`unknown template id ${t}`);
    if (!def || def.versions.some((v) => !Number.isInteger(v) || v < 1)) problems.push(`bad versions for ${t}`);
    for (const op of def?.operations ?? []) {
      if (!OPS.includes(op)) problems.push(`unknown operation ${op}`);
      else if (typeof (adapter as unknown as Record<string, unknown>)[op] !== 'function') problems.push(`operation ${op} is listed but the method is absent`);
    }
  }
  const listed = new Set(Object.values(d.types).flatMap((x) => x?.operations ?? []));
  for (const op of OPS) if (typeof (adapter as unknown as Record<string, unknown>)[op] === 'function' && op !== 'issue' && !listed.has(op)) problems.push(`method ${op} exists but is not listed in describe()`);
  for (const r of d.regions) if (!/^[A-Z]{2}$/.test(r)) problems.push(`bad region ${r}`);
  for (const c of d.deviceClasses) if (!(WALLET_DEVICE_CLASSES as readonly string[]).includes(c)) problems.push(`bad device class ${c}`);
  if (d.evidence === 'DEVICE_VERIFIED' && d.regions.length === 0) problems.push('DEVICE_VERIFIED with no verified region');
  const h = await adapter.health();
  if (typeof h.configured !== 'boolean') problems.push('health().configured must be boolean');
  if (SECRET_SHAPES.some((re) => re.test(JSON.stringify(h)))) problems.push('health() carries secret-looking content');
  if (sample) {
    const r: WalletResult<{ artifact: string }> = await adapter.issue(sample);
    if (r.ok) { if (typeof r.value.artifact !== 'string' || r.value.artifact.length === 0 || SECRET_SHAPES.some((re) => re.test(r.value.artifact))) problems.push('artifact is empty or looks like key material'); }
    else {
      if (!(WALLET_ERROR_CODES as readonly string[]).includes(r.code)) problems.push(`failure code ${String(r.code)} is not closed`);
      if (r.reason !== undefined && !/^[A-Z0-9_]{1,64}$/.test(r.reason)) problems.push('failure reason must be a closed constant, not provider text');
    }
  }
  return problems;
}
