import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanAuditGuard, scanAuditGuardDir, stripComments } from './audit-guard';

const f = (p: string, content: string) => ({ path: p, content });
const rules = (files: ReturnType<typeof f>[]) => scanAuditGuard(files).map((v) => `${v.rule}@${v.file}:${v.line}`);

describe('audit guard (T10)', () => {
  it('G1: fails on $transaction([ ... auditLog ... ]) with the line number, in any spacing', () => {
    const src = `async function x() {\n  await this.prisma.$transaction([\n    this.prisma.tenant.update({ where: { id } }),\n    this.prisma.auditLog.create({ data }),\n  ]);\n}`;
    expect(rules([f('src/a.ts', src)])).toEqual(['G1_BATCH_TRANSACTION_WITH_AUDITLOG@src/a.ts:2']);
    expect(rules([f('src/b.ts', 'await p.$transaction( [ p.auditLog.createMany({ data: [] }) ])')])).toHaveLength(1);
  });
  it('G1: nested arrays and brackets inside strings do not hide the audit call', () => {
    const src = `await p.$transaction([ p.a.create({ data: { x: [1, 2, "]"] } }), p.auditLog.create({ data: {} }) ]);`;
    expect(rules([f('src/n.ts', src)])).toHaveLength(1);
  });
  it('G1: the interactive form and a batch without auditLog pass', () => {
    expect(rules([f('src/ok.ts', 'await p.$transaction(async (tx) => { await tx.tenant.update({}); await tx.auditLog.create({ data }); });')])).toEqual([]);
    expect(rules([f('src/ok2.ts', 'await p.$transaction([ p.tenant.update({}), p.invoice.create({}) ]);')])).toEqual([]);
    // auditLog AFTER the closing bracket belongs to another statement
    expect(rules([f('src/ok3.ts', 'await p.$transaction([ p.tenant.update({}) ]); await p.auditLog.create({ data });')])).toEqual([]);
  });
  it('G2: fails on a raw INSERT INTO "AuditLog" (quoted, schema-qualified, any case) in source; allowed in migrations and seed', () => {
    const q = 'await p.$executeRaw`INSERT INTO "AuditLog" ("id") VALUES (1)`;';
    expect(rules([f('src/r.ts', q)])).toEqual(['G2_RAW_AUDITLOG_INSERT@src/r.ts:1']);
    expect(rules([f('src/r2.ts', 'p.$executeRawUnsafe(`insert into public."AuditLog" (id) values ($1)`)')])).toHaveLength(1);
    expect(rules([f('prisma/migrations/2026_x/migration.sql', 'INSERT INTO "AuditLog" (id) SELECT 1;')])).toEqual([]);
    expect(rules([f('prisma/seed.ts', 'INSERT INTO "AuditLog" (id) VALUES (1)')])).toEqual([]);
  });
  it('comments are ignored (line numbers preserved); generated, dist and node_modules are skipped; other file kinds are skipped', () => {
    const src = `// await p.$transaction([ p.auditLog.create({}) ]);\n/* INSERT INTO "AuditLog" */\nawait p.$transaction([ p.auditLog.create({}) ]);`;
    expect(rules([f('src/c.ts', src)])).toEqual(['G1_BATCH_TRANSACTION_WITH_AUDITLOG@src/c.ts:3']);
    expect(rules([f('node_modules/x/a.ts', src), f('dist/a.js', src), f('src/generated/a.ts', src), f('README.md', src)])).toEqual([]);
    expect(stripComments('a // b\nc /* d\ne */ f').split('\n')).toHaveLength(3);
    expect(stripComments('const u = "http://x/y"; // c')).toContain('http://x/y');
  });
  it('scanAuditGuardDir walks a tree and reports relative paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-guard-'));
    try {
      fs.mkdirSync(path.join(dir, 'billing'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'billing', 'dunning.ts'), 'await p.$transaction([\n p.auditLog.create({ data })\n]);');
      fs.writeFileSync(path.join(dir, 'clean.ts'), 'export const a = 1;');
      const v = scanAuditGuardDir(dir);
      expect(v.map((x) => `${x.rule}@${x.file}:${x.line}`)).toEqual(['G1_BATCH_TRANSACTION_WITH_AUDITLOG@billing/dunning.ts:1']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('known limit is stated: a batch array passed by variable name is not detected', () => {
    expect(rules([f('src/v.ts', 'const ops = [p.auditLog.create({})]; await p.$transaction(ops);')])).toEqual([]);
  });
});
