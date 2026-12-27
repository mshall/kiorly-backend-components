import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanAuditChainGuard, scanAuditChainGuardDir } from './audit-chain-guard';

const f = (p: string, content: string) => ({ path: p, content });
const rules = (files: ReturnType<typeof f>[], opts?: Parameters<typeof scanAuditChainGuard>[1]) => scanAuditChainGuard(files, opts).map((v) => `${v.rule}@${v.file}:${v.line}`);

describe('P12-30 audit chain guard (static; Marketplace producer roots must not write checkpoints or call seal)', () => {
  it('C1: every checkpoint delegate write is flagged with its line; reads are allowed', () => {
    for (const method of ['create', 'createMany', 'upsert', 'update', 'updateMany', 'delete', 'deleteMany']) {
      const src = `async function x(p) {\n  await p.auditChainCheckpoint.${method}({ data });\n}`;
      expect(rules([f('apps/api/src/a.ts', src)])).toEqual([`C1_CHECKPOINT_DELEGATE_WRITE@apps/api/src/a.ts:2`]);
      expect(rules([f('apps/api/src/spaced.ts', `await p.auditChainCheckpoint . ${method} ( {} )`)])).toEqual([`C1_CHECKPOINT_DELEGATE_WRITE@apps/api/src/spaced.ts:1`]);
    }
    const reads = `const a = await p.auditChainCheckpoint.findMany({}); const b = await p.auditChainCheckpoint.findFirst({}); const c = await p.auditChainCheckpoint.count({});`;
    expect(rules([f('apps/api/src/reads.ts', reads)])).toEqual([]);
  });

  it('C2: raw INSERT INTO / UPDATE / DELETE FROM "AuditChainCheckpoint" is flagged (any case, quoted or public-qualified); allowed in migrations, seeds and test files', () => {
    expect(rules([f('apps/api/src/r.ts', 'await p.$executeRaw`INSERT INTO "AuditChainCheckpoint" (id) VALUES (1)`;')])).toEqual(['C2_RAW_CHECKPOINT_WRITE@apps/api/src/r.ts:1']);
    expect(rules([f('apps/api/src/r2.ts', 'p.$executeRawUnsafe(`insert into public."auditchaincheckpoint" (id) values ($1)`)')])).toHaveLength(1);
    expect(rules([f('apps/api/src/r3.ts', 'q(`UPDATE "AuditChainCheckpoint" SET rowCount = 0`)')])).toHaveLength(1);
    expect(rules([f('apps/api/src/r4.ts', 'q(`DELETE FROM "AuditChainCheckpoint" WHERE id=$1`)')])).toHaveLength(1);
    expect(rules([f('prisma/migrations/2027_x/migration.sql', 'UPDATE "AuditChainCheckpoint" SET "seq" = "seq";')])).toEqual([]);
    expect(rules([f('prisma/seed.ts', 'DELETE FROM "AuditChainCheckpoint"')])).toEqual([]);
    expect(rules([f('apps/api/test/chain.spec.ts', 'UPDATE "AuditChainCheckpoint" SET x=1')])).toEqual([]);
  });

  it('C3: seal calls on audit/integrity/chain receivers, this.<...>.seal( in a file that mentions AuditIntegrityService/CommsAuditChain, and direct engine sealAudit calls are flagged', () => {
    expect(rules([f('src/comms/comms.service.ts', 'await this.admin.auditChain.seal("system:comms").catch(warn);')])).toEqual(['C3_SEAL_CALL_IN_PRODUCER@src/comms/comms.service.ts:1']);
    expect(rules([f('src/ops/x.ts', 'await this.integrity.seal("u1");')])).toEqual(['C3_SEAL_CALL_IN_PRODUCER@src/ops/x.ts:1']);
    expect(rules([f('src/ops/c.ts', 'import { AuditIntegrityService } from "x";\nclass C { m() { return this.svc.seal(u.sub); } }')])).toEqual(['C3_SEAL_CALL_IN_PRODUCER@src/ops/c.ts:2']);
    expect(rules([f('src/ops/c2.ts', 'const s: CommsAuditChain = x;\nObject.seal(obj);')])).toEqual([]); // Object.seal is not a chain call
    expect(rules([f('src/ops/c3.ts', 'CommsAuditChain; pdf.seal();')])).toEqual([]); // a non-this receiver that is not named audit/integrity/chain is a stated limit
    expect(rules([f('src/ops/c4.ts', 'declare const svc: CommsAuditChain;\nclass C { m() { return this.chainOwner.seal(x); } }')])).toEqual(['C3_SEAL_CALL_IN_PRODUCER@src/ops/c4.ts:2']);
    expect(rules([f('src/ops/e.ts', 'await auditChain.sealAudit(store, "kiorly", opts);')])).toEqual(['C3_SEAL_CALL_IN_PRODUCER@src/ops/e.ts:1']);
    expect(rules([f('src/ops/ok.ts', 'const a = await auditChain.verify(); const b = await integrity.latest({ chain: "kiorly" });')])).toEqual([]);
  });

  it('owner path fragments exempt C1/C3 (the owner module and owner admin slice) but never C2 raw SQL', () => {
    const src = 'await p.auditChainCheckpoint.createMany({ data });\nawait auditChain.sealAudit(store, "kiorly", opts);';
    expect(rules([f('src/outbox/audit-chain/audit-chain-owner.ts', src)])).toHaveLength(2);
    expect(rules([f('src/outbox/audit-chain/audit-chain-owner.ts', src)], { owner: /audit-chain\// })).toEqual([]);
    expect(rules([f('src/outbox/audit-chain/audit-chain-owner.ts', 'INSERT INTO "AuditChainCheckpoint" (id) VALUES (1)')], { owner: /audit-chain\// })).toEqual(['C2_RAW_CHECKPOINT_WRITE@src/outbox/audit-chain/audit-chain-owner.ts:1']);
  });

  it('comments are ignored (line numbers kept), generated/dist/node_modules are skipped, other file kinds are skipped, template text is scanned', () => {
    const src = `// await p.auditChainCheckpoint.create({});\n/* auditChain.seal() */\nconst sql = \`INSERT INTO "AuditChainCheckpoint" (id) VALUES ($1)\`;`;
    expect(rules([f('src/x.ts', src)])).toEqual(['C2_RAW_CHECKPOINT_WRITE@src/x.ts:3']);
    expect(rules([f('node_modules/x/a.ts', 'p.auditChainCheckpoint.create({})'), f('dist/a.js', 'p.auditChainCheckpoint.create({})'), f('src/generated/a.ts', 'p.auditChainCheckpoint.create({})'), f('README.md', 'p.auditChainCheckpoint.create({})')])).toEqual([]);
  });

  it('scanAuditChainGuardDir walks a tree and reports relative paths; the current comms service carries no seal call, and the owner controller is flagged unless declared owner', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-chain-guard-'));
    try {
      fs.mkdirSync(path.join(dir, 'billing'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'billing', 'dunning.ts'), 'await p.auditChainCheckpoint.update({ where: { id }, data });');
      fs.writeFileSync(path.join(dir, 'clean.ts'), 'export const a = 1;');
      expect(scanAuditChainGuardDir(dir).map((x) => `${x.rule}@${x.file}:${x.line}`)).toEqual(['C1_CHECKPOINT_DELEGATE_WRITE@billing/dunning.ts:1']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    const root = path.resolve(__dirname, '..', '..');
    const commsService = fs.readFileSync(path.join(root, 'comms', 'comms.service.ts'), 'utf8');
    expect(commsService).not.toMatch(/auditChain\s*\.\s*seal\s*\(/);
    expect(commsService).not.toMatch(/lastSealAt/);
    expect(scanAuditChainGuard([{ path: 'src/comms/comms.service.ts', content: commsService }])).toEqual([]);
    const opsController = fs.readFileSync(path.join(root, 'ops', 'audit-integrity.controller.ts'), 'utf8');
    expect(scanAuditChainGuard([{ path: 'src/ops/audit-integrity.controller.ts', content: opsController }]).map((v) => v.rule)).toEqual(['C3_SEAL_CALL_IN_PRODUCER']);
    expect(scanAuditChainGuard([{ path: 'src/ops/audit-integrity.controller.ts', content: opsController }], { owner: /^src\/ops\// }).map((v) => v.rule)).toEqual([]);
  });
});
