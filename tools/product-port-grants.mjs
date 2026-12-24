// AH-G1 G-11: turns the optional PRM `ports` block of each registry product into product port-grant rows (deterministic, sorted, no timestamps).
// Additive and read-only: it never edits src/common/ports/owner-port-catalogue.ts; it only reads the catalogue to refuse a pay handle that does not exist there.
// CLI: node tools/product-port-grants.mjs --registry <dir with products/<id>/prm.json> [--out file.json | --check file.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CATALOGUE_FILE = path.join(HERE, '..', 'src', 'common', 'ports', 'owner-port-catalogue.ts');
/** Pay handles a product caller may be granted: same list as PAY_PORTS in the workspace PRM validator. */
export const GRANTABLE_PAY_HANDLES = ['payOrder', 'payReads'];

/** Top-level keys of SERVICE_HANDLE_EXPOSURE, read from the catalogue source (two-space indent, `name: {`). */
export function catalogueHandleNames(src = fs.readFileSync(CATALOGUE_FILE, 'utf8')) {
  const start = src.indexOf('export const SERVICE_HANDLE_EXPOSURE');
  if (start < 0) throw new Error('SERVICE_HANDLE_EXPOSURE not found in the catalogue source');
  const names = new Set();
  for (const m of src.slice(start).matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*): \{/gm)) names.add(m[1]);
  return names;
}

/** One grant row for one manifest, or null when the manifest has no `ports`. Throws on a shape the validator would also refuse. */
export function grantFromPrm(prm, handleNames = catalogueHandleNames()) {
  if (!prm?.ports) return null;
  const id = prm.id;
  if (typeof id !== 'string' || !/^kiorly-[a-z][a-z0-9-]{1,30}$/.test(id)) throw new Error(`bad product id: ${String(id)}`);
  const { pay, messaging, ...rest } = prm.ports;
  if (Object.keys(rest).length) throw new Error(`${id}: unknown ports keys: ${Object.keys(rest).join(', ')}`);
  const row = { product: id, caller: `svc:${id}` };
  if (pay !== undefined) {
    if (!Array.isArray(pay) || !pay.length) throw new Error(`${id}: ports.pay must be a non-empty array`);
    for (const h of pay) {
      if (!GRANTABLE_PAY_HANDLES.includes(h)) throw new Error(`${id}: pay handle "${h}" is not grantable`);
      if (!handleNames.has(h)) throw new Error(`${id}: pay handle "${h}" is not in the owner-port catalogue`);
    }
    row.pay = [...new Set(pay)].sort();
  }
  if (messaging !== undefined) {
    const declared = new Set(prm.comms?.templates ?? []);
    if (!Array.isArray(messaging) || !messaging.length) throw new Error(`${id}: ports.messaging must be a non-empty array`);
    for (const t of messaging) if (!declared.has(t)) throw new Error(`${id}: messaging template "${t}" is not in comms.templates`);
    row.messaging = { productKey: prm.comms.productKey, templates: [...new Set(messaging)].sort() };
  }
  return row;
}

/** Rows for every product, sorted by product id. */
export function generateGrants(manifests, handleNames = catalogueHandleNames()) {
  const rows = manifests.map((m) => grantFromPrm(m, handleNames)).filter(Boolean).sort((a, b) => (a.product < b.product ? -1 : 1));
  const seen = new Set();
  for (const r of rows) { if (seen.has(r.product)) throw new Error(`duplicate product ${r.product}`); seen.add(r.product); }
  return { schema: 'product-port-grants/1', grants: rows };
}

export const render = (doc) => `${JSON.stringify(doc, null, 2)}\n`;

export function loadManifests(registryDir) {
  const root = path.join(registryDir, 'products');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((n) => fs.statSync(path.join(root, n)).isDirectory()).sort()
    .map((n) => JSON.parse(fs.readFileSync(path.join(root, n, 'prm.json'), 'utf8')));
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const registry = arg('--registry');
  if (!registry) { console.error('usage: product-port-grants.mjs --registry <dir> [--out f | --check f]'); return 2; }
  let text;
  try { text = render(generateGrants(loadManifests(registry))); } catch (e) { console.error(`product-port-grants: ${e.message}`); return 1; }
  const out = arg('--out'); const check = arg('--check');
  if (check) {
    const have = fs.existsSync(check) ? fs.readFileSync(check, 'utf8') : '';
    if (have !== text) { console.error(`product-port-grants: ${check} is out of date; regenerate with --out`); return 1; }
    console.log('product-port-grants: up to date'); return 0;
  }
  if (out) fs.writeFileSync(out, text); else process.stdout.write(text);
  return 0;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
