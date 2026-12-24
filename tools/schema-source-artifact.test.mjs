import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkPayload, inspect, main, nameFor, pack, sha256 } from './schema-source-artifact.mjs';

const SCHEMA = 'generator client {\n  provider = "prisma-client"\n}\n\nmodel Thing {\n  id String @id\n}\n';
const MAP = JSON.stringify({ models: { Thing: { db: 'PROVIDER' } } });
const SHA = 'a'.repeat(40);

function fixture(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-test-'));
  fs.writeFileSync(path.join(dir, 'schema.prisma'), over.schema ?? SCHEMA);
  fs.writeFileSync(path.join(dir, 'map.json'), over.map ?? MAP);
  fs.writeFileSync(path.join(dir, 'moved.json'), JSON.stringify({ schemaSource: { repo: 'https://example.invalid/m.git', sha: SHA } }));
  return dir;
}
const run = (dir) => pack({ schemaFile: path.join(dir, 'schema.prisma'), mapFile: path.join(dir, 'map.json'), movedFile: path.join(dir, 'moved.json'), source: 'b'.repeat(40), outDir: path.join(dir, 'out') });

test('names are content-addressed by the schema commit', () => {
  assert.deepEqual(nameFor(SHA), { key: 'aaaaaaaaaaaa', tag: 'schema-source-aaaaaaaaaaaa', tgz: 'kiorly-schema-source-aaaaaaaaaaaa.tgz' });
  assert.throws(() => nameFor('abc'), /40 hex/);
});
test('pack writes a tarball whose files equal the inputs byte for byte, plus a matching .sha256', () => {
  const d = fixture(); const r = run(d);
  assert.equal(r.tag, 'schema-source-aaaaaaaaaaaa');
  assert.match(fs.readFileSync(`${r.out}.sha256`, 'utf8'), new RegExp(`^${r.sha256}  ${r.tgz}\\n$`));
  assert.equal(sha256(fs.readFileSync(r.out)), r.sha256);
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-x-')); execFileSync('tar', ['-xzf', r.out, '-C', x]);
  assert.equal(fs.readFileSync(path.join(x, 'schema-source/schema.prisma'), 'utf8'), SCHEMA);
  assert.equal(fs.readFileSync(path.join(x, 'schema-source/table-database-map.json'), 'utf8'), MAP);
  const rec = JSON.parse(fs.readFileSync(path.join(x, 'schema-source/SOURCE.json'), 'utf8'));
  assert.equal(rec.marketplace.sha, SHA); assert.equal(rec.files['schema.prisma'], sha256(SCHEMA)); assert.equal(rec.producer.sha, 'b'.repeat(40));
  assert.deepEqual(inspect(r.out).problems, []);
  fs.rmSync(d, { recursive: true }); fs.rmSync(x, { recursive: true });
});
test('pack refuses a schema without models, a map without `models`, and a secret shape', () => {
  for (const [over, re] of [[{ schema: 'generator client {}\n' }, /no model block/], [{ map: '{}' }, /no `models` object/], [{ map: 'nope' }, /not JSON/], [{ schema: SCHEMA + '// ghp_' + 'a'.repeat(36) + '\n' }, /GitHub token/]]) {
    const d = fixture(over); assert.throws(() => run(d), re); fs.rmSync(d, { recursive: true });
  }
});
test('inspect refuses an extra entry and a digest that does not match the file', () => {
  const d = fixture(); const r = run(d);
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-y-')); execFileSync('tar', ['-xzf', r.out, '-C', x]);
  fs.writeFileSync(path.join(x, 'schema-source/extra.txt'), 'x'); const t1 = path.join(x, 't1.tgz'); execFileSync('tar', ['-czf', t1, '-C', x, 'schema-source']);
  assert.ok(inspect(t1).problems[0].includes('entries must be exactly'));
  fs.rmSync(path.join(x, 'schema-source/extra.txt')); fs.appendFileSync(path.join(x, 'schema-source/schema.prisma'), '// edited\n'); const t2 = path.join(x, 't2.tgz'); execFileSync('tar', ['-czf', t2, '-C', x, 'schema-source']);
  assert.ok(inspect(t2).problems.some((p) => p.includes('schema.prisma digest differs')));
  fs.rmSync(d, { recursive: true }); fs.rmSync(x, { recursive: true });
});
test('checkPayload needs a recorded commit', () => {
  assert.ok(checkPayload({ schema: SCHEMA, map: MAP, rec: { schema: 1, marketplace: { sha: 'x' }, files: {} } }).some((p) => p.includes('40 hex')));
});
test('main: usage and refusal exit codes', () => {
  assert.equal(main([]), 2); assert.equal(main(['pack']), 2);
  const d = fixture({ map: '{}' });
  assert.equal(main(['pack', '--schema', path.join(d, 'schema.prisma'), '--map', path.join(d, 'map.json'), '--moved', path.join(d, 'moved.json'), '--source', 'b'.repeat(40), '--out', path.join(d, 'o')]), 1);
  fs.rmSync(d, { recursive: true });
});
