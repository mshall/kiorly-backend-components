// AH-D1 stage 1 acceptance: the `comms-core` entry (comms + messaging) no longer reaches the heavy auth module, and every existing import path keeps working.
// Cut (additive, behaviour-preserving): control-plane imported `flagConsoleOf`/`ownsFlagProduct` from the whole `auth/auth-public` barrel (26 auth files, Nest module, guards, session service);
// it now imports the pure `auth/flag-owner-public` facade (2 files). `auth-public` still re-exports the same symbols.
// Static source-level proof; the packed-tarball runtime proof is the `comms-core entry` check in tools/boot-proof.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { entryClosure } from './entry-closure.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = path.join(ROOT, 'src');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/comms-entry-closure.json'), 'utf8'));
const HARD_FORBIDDEN = ['pay', 'commissions', 'patient-pay', 'finance-documents', 'ops', 'enterprise-ops', 'help', 'patient', 'service-ports'];

test('comms-core closure stays inside the allowed modules and never loads a heavy module', () => {
  const { modules, edges } = entryClosure(cfg.entry);
  const extra = [...modules.keys()].filter((m) => !cfg.allowed.includes(m)).sort();
  assert.deepEqual(extra, [], `comms-core now loads ${extra.join(', ')} (first edge: ${[...edges].filter(([k]) => extra.includes(k.split('>')[1])).map(([, v]) => v)[0]}). Cut the import; do not extend the allowed list.`);
  for (const f of [...HARD_FORBIDDEN, ...cfg.forbidden]) assert.ok(!modules.has(f), `forbidden module loaded: ${f}`);
  for (const f of HARD_FORBIDDEN) assert.ok(!cfg.allowed.includes(f), `allowed list contains hard-forbidden ${f}`);
  for (const m of ['comms', 'messaging', 'control-plane']) assert.ok(modules.has(m), `closure must contain ${m} (non-vacuous)`);
});

test('auth is reached only through the pure flag-ownership facade (2 files, not the 26-file barrel)', () => {
  const { files } = entryClosure(cfg.entry);
  assert.deepEqual(files.get('auth'), [...cfg.authFiles].sort(), 'only the flag-ownership table may load from auth; do not import auth-public from comms/messaging/control-plane/channel-config');
});

test('allowed list has no dead entries (it may only shrink)', () => {
  const { modules } = entryClosure(cfg.entry);
  assert.deepEqual(cfg.allowed.filter((m) => !modules.has(m)), []);
});

test('negative control: the analysis sees auth through the barrel, so the cut is what removed it', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'comms-closure-'));
  const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); };
  w('entry/comms-core.ts', `export * as cp from '../control-plane/control-plane-public';`);
  w('control-plane/control-plane-public.ts', `export { C } from './c';`);
  w('control-plane/c.ts', `import { ownsFlagProduct } from '../auth/auth-public';\nexport const C = ownsFlagProduct;`);
  w('auth/auth-public.ts', `export { ownsFlagProduct } from './internal-roles';\nexport { AuthModule } from './auth.module';`);
  w('auth/internal-roles.ts', `export const ownsFlagProduct = 1;`);
  w('auth/auth.module.ts', `import { G } from './guard';\nexport class AuthModule { g = G; }`);
  w('auth/guard.ts', `export const G = 1;`);
  assert.equal(entryClosure('entry/comms-core.ts', d).modules.get('auth'), 4, 'barrel import drags the whole auth graph');
  w('auth/flag-owner-public.ts', `export { ownsFlagProduct } from './internal-roles';`);
  w('control-plane/c.ts', `import { ownsFlagProduct } from '../auth/flag-owner-public';\nexport const C = ownsFlagProduct;`);
  assert.deepEqual(entryClosure('entry/comms-core.ts', d).files.get('auth'), ['auth/flag-owner-public.ts', 'auth/internal-roles.ts']);
  assert.ok(entryClosure('entry/comms.ts').modules.has('patient'), 'control: the wider comms group (with engagement) still reaches patient and so auth; that is the next cut, not part of comms-core');
});

test('compatibility: auth-public still re-exports the flag symbols; existing entries and deep paths unchanged', () => {
  const pub = fs.readFileSync(path.join(SRC, 'auth/auth-public.ts'), 'utf8');
  for (const s of ['flagOwner', 'flagConsoleOf', 'ownsFlagProduct']) assert.match(pub, new RegExp(`\\b${s}\\b`), `auth-public must keep exporting ${s}`);
  const fac = fs.readFileSync(path.join(SRC, 'auth/flag-owner-public.ts'), 'utf8');
  assert.match(fac, /export \{ flagOwner, flagConsoleOf, ownsFlagProduct \} from '\.\/internal-roles'/);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const k of ['.', './core', './pay', './comms', './identity', './messaging', './test-kit', './*', './*.json', './tools/*', './package.json']) assert.ok(pkg.exports[k], `export ${k} must stay`);
  assert.equal(pkg.exports['./comms-core'].default, './dist/entry/comms-core.js');
  const groups = JSON.parse(fs.readFileSync(path.join(ROOT, 'groups.json'), 'utf8'));
  assert.deepEqual(groups.comms, ['comms', 'messaging', 'engagement'], 'the comms group is unchanged (old import `@kiorly/platform/comms` keeps working)');
  assert.deepEqual(groups['comms-core'], ['comms', 'messaging']);
});

test('the generated entry file equals what tools/extract.mjs writes for the comms-core group', () => {
  const camel = (n) => n.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
  const groups = JSON.parse(fs.readFileSync(path.join(ROOT, 'groups.json'), 'utf8'));
  const want = `// generated by tools/extract.mjs\n${groups['comms-core'].map((d) => `export * as ${camel(d)} from '../${d}/${d}-public';`).join('\n')}\n`;
  assert.equal(fs.readFileSync(path.join(SRC, 'entry/comms-core.ts'), 'utf8'), want);
});
