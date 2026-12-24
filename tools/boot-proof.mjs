#!/usr/bin/env node
// Proof that ONE copy of @kiorly/platform serves services with DIFFERENT schemas:
//   - two scratch consumers, each with its own `@kiorly/prisma-client` generated from its own schema (the full marketplace schema, and a tiny one);
//   - the packed package is unpacked into each consumer's vendor/ directory, exactly as libs.mjs installs it;
//   - a Nest application context boots PrismaModule from the package in each, runs SELECT 1, and the script checks that every shared runtime module
//     (Nest core/common, the package's service-handles, the Prisma client) was loaded exactly once per consumer.
// Needs DATABASE_URL pointing at any Postgres (no table is read or written).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.DATABASE_URL; if (!DB) { console.error('boot-proof: DATABASE_URL is required'); process.exit(2); }
const tgz = path.join(ROOT, 'dist-pack', fs.readdirSync(path.join(ROOT, 'dist-pack')).find((f) => f.endsWith('.tgz')));
const consumers = {
  full: fs.readFileSync(path.join(ROOT, '.dev/schema.prisma'), 'utf8'),
  tiny: [...fs.readFileSync(path.join(ROOT, '.dev/schema.prisma'), 'utf8').matchAll(/^(generator|datasource) \w+ \{[^}]*\}/gm)].map((m) => m[0]).join('\n\n') + '\n\nmodel Probe {\n  id String @id\n}\n',
};
// outside this repository: inside it, node would resolve '@kiorly/platform' to this checkout by package self-reference instead of the consumer's installed copy
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-proof-'));
const hostNm = path.join(ROOT, 'node_modules');
let failures = 0; const check = (n, ok, d = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ` ${d}`}`); if (!ok) failures += 1; };
// AH-D1 slice 1: source-level acceptance (messaging-only closure + compatibility). Run here because this job is already required and the workflow file needs a token scope this change did not have; move to its own CI step later.
try { execFileSync('node', ['--test', path.join(ROOT, 'tools/messaging-entry-closure.test.mjs')], { stdio: 'inherit' }); check('messaging-only entry closure acceptance test (tools/messaging-entry-closure.test.mjs)', true); } catch { check('messaging-only entry closure acceptance test (tools/messaging-entry-closure.test.mjs)', false, 'see output above'); }
try { execFileSync('node', ['--test', path.join(ROOT, 'tools/comms-entry-closure.test.mjs')], { stdio: 'inherit' }); check('comms-core entry closure acceptance test (tools/comms-entry-closure.test.mjs)', true); } catch { check('comms-core entry closure acceptance test (tools/comms-entry-closure.test.mjs)', false, 'see output above'); }
for (const [name, schemaText] of Object.entries(consumers)) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, 'vendor/kiorly-platform'), { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', path.join(dir, 'vendor/kiorly-platform'), '--strip-components=1']);
  fs.writeFileSync(path.join(dir, 'schema.prisma'), schemaText);
  // this consumer's node_modules: everything is shared with the host install (one copy of Nest), except the consumer's own @kiorly/prisma-client and the platform
  const nm = path.join(dir, 'node_modules'); fs.mkdirSync(path.join(nm, '@kiorly'), { recursive: true });
  for (const e of fs.readdirSync(hostNm)) { if (e === '@kiorly' || e === '.package-lock.json') continue; fs.symlinkSync(path.join(hostNm, e), path.join(nm, e)); }
  for (const e of fs.readdirSync(path.join(hostNm, '@kiorly'))) if (e !== 'prisma-client') fs.symlinkSync(path.join(hostNm, '@kiorly', e), path.join(nm, '@kiorly', e));
  fs.symlinkSync(path.join(dir, 'vendor/kiorly-platform'), path.join(nm, '@kiorly/platform'));
  execFileSync('node', [path.join(dir, 'vendor/kiorly-platform/tools/gen-prisma-client.mjs'), '--schema', path.join(dir, 'schema.prisma'), '--out', path.join(dir, 'prisma-client')], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
  fs.symlinkSync(path.join(dir, 'prisma-client'), path.join(nm, '@kiorly/prisma-client'));
  fs.writeFileSync(path.join(dir, 'boot.cjs'), `
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core'); const { Module } = require('@nestjs/common');
const { PrismaModule } = require('@kiorly/platform/prisma/prisma.module'); const { OutboxModule } = require('@kiorly/platform/outbox/outbox.module'); const { PrismaService } = require('@kiorly/platform/prisma/prisma.service');
for (const e of ['core', 'pay', 'comms', 'identity', 'messaging']) require('@kiorly/platform/' + e);
class Consumer {} Module({ imports: [PrismaModule, OutboxModule] })(Consumer);
(async () => {
  const app = await NestFactory.createApplicationContext(Consumer, { logger: ['error'], abortOnError: false });
  const prisma = app.get(PrismaService); const rows = await prisma.$queryRawUnsafe('select 1 as one');
  const client = require('@kiorly/prisma-client');
  const once = (re) => Object.keys(require.cache).filter((k) => re.test(k.replace(/\\\\/g, '/')));
  const real = (p) => require('fs').realpathSync(p);
  console.log(JSON.stringify({
    select1: Number(rows[0].one), isConsumerClient: Object.getPrototypeOf(PrismaService) === client.PrismaClient, // (the client constructor returns a Proxy, so instanceof would not answer)
    hasProbe: 'probe' in prisma, hasAuditLog: 'auditLog' in prisma,
    nestCore: new Set(once(/@nestjs\\/core\\/index\\.js$/).map(real)).size, nestCommon: new Set(once(/@nestjs\\/common\\/index\\.js$/).map(real)).size,
    handles: once(/kiorly-platform\\/dist\\/common\\/ports\\/service-handles\\.js$/).length, clientCopies: new Set(once(/prisma-client\\/dist\\/index\\.js$/).map(real)).size,
    platformPath: real(require.resolve('@kiorly/platform/prisma/prisma.service')).includes(String.raw\`\${process.cwd()}\`.replace(/\\\\/g, '/')),
  }));
  await app.close();
})().catch((e) => { console.error(e); process.exit(1); });
`);
  // AH-D1 slice 1: the messaging-only entry, loaded alone in a fresh process, must not pull Pay, commissions, ops, auth or the other heavy modules.
  fs.writeFileSync(path.join(dir, 'messaging-only.cjs'), `
require('reflect-metadata');
const m = require('@kiorly/platform/messaging');
const mods = new Set(Object.keys(require.cache).map((k) => k.replace(/\\\\/g, '/')).map((k) => (k.match(/kiorly-platform\\/dist\\/([^/]+)\\//) || [])[1]).filter(Boolean));
console.log(JSON.stringify({ hasHub: typeof m.messaging.MessagingHub === 'function', mods: [...mods].sort() }));
`);
  const mo = JSON.parse(execFileSync('node', ['messaging-only.cjs'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').pop());
  const heavy = ['pay', 'commissions', 'patient-pay', 'finance-documents', 'ops', 'auth', 'help', 'enterprise-ops'];
  check(`[${name}] messaging-only entry exports MessagingHub and loads no heavy module (loaded: ${mo.mods.join(', ')})`, mo.hasHub && !mo.mods.some((x) => heavy.includes(x)), JSON.stringify(mo));
  // AH-D1 stage 1: comms-core (comms + messaging) must not load the Nest auth module (control-plane uses the pure flag-ownership facade) or any heavy module.
  fs.writeFileSync(path.join(dir, 'comms-core-only.cjs'), `
require('reflect-metadata');
const m = require('@kiorly/platform/comms-core');
const keys = Object.keys(require.cache).map((k) => k.replace(/\\\\/g, '/'));
const mods = new Set(keys.map((k) => (k.match(/kiorly-platform\\/dist\\/([^/]+)\\//) || [])[1]).filter(Boolean));
console.log(JSON.stringify({ ok: typeof m.messaging.MessagingHub === 'function' && !!m.comms, authModule: keys.some((k) => /kiorly-platform\\/dist\\/auth\\/(auth\\.module|jwt-auth\\.guard|auth-session\\.service)\\.js$/.test(k)), mods: [...mods].sort() }));
`);
  const cc = JSON.parse(execFileSync('node', ['comms-core-only.cjs'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').pop());
  const heavyCore = ['pay', 'commissions', 'patient-pay', 'finance-documents', 'ops', 'help', 'enterprise-ops', 'patient', 'service-ports', 'engagement'];
  check(`[${name}] comms-core entry loads without the auth module or any heavy module (loaded: ${cc.mods.join(', ')})`, cc.ok && !cc.authModule && !cc.mods.some((x) => heavyCore.includes(x)), JSON.stringify(cc));
  const r = JSON.parse(execFileSync('node', ['boot.cjs'], { cwd: dir, encoding: 'utf8', env: { ...process.env, DATABASE_URL: DB } }).trim().split('\n').pop());
  check(`[${name}] Nest context boots PrismaModule from the packed package and SELECT 1 answers`, r.select1 === 1);
  check(`[${name}] PrismaService is built on THIS consumer's generated client`, r.isConsumerClient && r.clientCopies === 1);
  check(`[${name}] the schema of this consumer decides the client (probe model: ${name === 'tiny'}, audit log model: ${name === 'full'})`, r.hasProbe === (name === 'tiny') && r.hasAuditLog === (name === 'full'), JSON.stringify(r));
  check(`[${name}] one copy at runtime: Nest core ${r.nestCore}, Nest common ${r.nestCommon}, service handles ${r.handles}`, r.nestCore === 1 && r.nestCommon === 1 && r.handles === 1);
}
fs.rmSync(base, { recursive: true, force: true });
console.log(failures ? `boot-proof: FAILED (${failures})` : 'boot-proof: PASSED'); process.exit(failures ? 1 : 0);
