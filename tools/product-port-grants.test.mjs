// Tests for tools/product-port-grants.mjs (AH-G1 G-11), including negative fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GRANTABLE_PAY_HANDLES, catalogueHandleNames, generateGrants, grantFromPrm, render } from './product-port-grants.mjs';

const CLI = fileURLToPath(new URL('./product-port-grants.mjs', import.meta.url));
const NAMES = catalogueHandleNames();
const prm = (id, ports) => ({ id, comms: { productKey: id, templates: ['templates/welcome.json', 'templates/reminder.json'] }, ports });

test('every grantable pay handle exists in the real owner-port catalogue (drift guard)', () => {
  for (const h of GRANTABLE_PAY_HANDLES) assert.ok(NAMES.has(h), `${h} missing from SERVICE_HANDLE_EXPOSURE`);
  assert.ok(NAMES.size > 10, 'catalogue parse found too few handles');
});

test('no ports block gives no row (backward compatible)', () => {
  assert.equal(grantFromPrm({ id: 'kiorly-demo' }, NAMES), null);
  assert.deepEqual(generateGrants([{ id: 'kiorly-demo' }], NAMES), { schema: 'product-port-grants/1', grants: [] });
});

test('pay and messaging rows are sorted, deduplicated and keyed by svc:<id>', () => {
  const row = grantFromPrm(prm('kiorly-demo', { pay: ['payReads', 'payOrder'], messaging: ['templates/welcome.json'] }), NAMES);
  assert.deepEqual(row, { product: 'kiorly-demo', caller: 'svc:kiorly-demo', pay: ['payOrder', 'payReads'], messaging: { productKey: 'kiorly-demo', templates: ['templates/welcome.json'] } });
});

test('output is deterministic and independent of input order', () => {
  const a = prm('kiorly-aaa', { pay: ['payOrder'] }); const b = prm('kiorly-bbb', { messaging: ['templates/reminder.json'] });
  assert.equal(render(generateGrants([a, b], NAMES)), render(generateGrants([b, a], NAMES)));
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(render(generateGrants([a, b], NAMES))), 'no timestamps');
});

for (const [name, p, re] of [
  ['unknown pay handle', prm('kiorly-demo', { pay: ['payRefundCredit'] }), /not grantable/],
  ['handle missing from the catalogue', prm('kiorly-demo', { pay: ['payOrder'] }), /not in the owner-port catalogue/],
  ['messaging template not declared in comms', prm('kiorly-demo', { messaging: ['templates/x.json'] }), /not in comms\.templates/],
  ['unknown ports key', prm('kiorly-demo', { sms: ['x'] }), /unknown ports keys/],
  ['empty pay array', prm('kiorly-demo', { pay: [] }), /non-empty/],
  ['bad product id', prm('Demo', { pay: ['payOrder'] }), /bad product id/],
]) {
  test(`NEGATIVE: ${name} is refused`, () => {
    const names = name.startsWith('handle missing') ? new Set(['payReads']) : NAMES;
    assert.throws(() => grantFromPrm(p, names), re);
  });
}

test('NEGATIVE: duplicate product ids are refused', () => {
  const a = prm('kiorly-demo', { pay: ['payOrder'] });
  assert.throws(() => generateGrants([a, structuredClone(a)], NAMES), /duplicate product/);
});

test('CLI: --out then --check passes, a stale file fails, a bad manifest exits 1', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-'));
  const put = (id, m) => { fs.mkdirSync(path.join(d, 'reg', 'products', id), { recursive: true }); fs.writeFileSync(path.join(d, 'reg', 'products', id, 'prm.json'), JSON.stringify(m)); };
  put('kiorly-demo', prm('kiorly-demo', { pay: ['payOrder'] }));
  const out = path.join(d, 'grants.json');
  assert.equal(spawnSync('node', [CLI, '--registry', path.join(d, 'reg'), '--out', out]).status, 0);
  assert.equal(spawnSync('node', [CLI, '--registry', path.join(d, 'reg'), '--check', out]).status, 0);
  fs.appendFileSync(out, ' ');
  assert.equal(spawnSync('node', [CLI, '--registry', path.join(d, 'reg'), '--check', out]).status, 1);
  put('kiorly-demo', prm('kiorly-demo', { pay: ['nope'] }));
  assert.equal(spawnSync('node', [CLI, '--registry', path.join(d, 'reg')]).status, 1);
  assert.equal(spawnSync('node', [CLI]).status, 2);
});
