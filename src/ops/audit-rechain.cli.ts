/**
 * One-shot cutover step: re-chain the whole-log audit chain (see audit-rechain.ts). Run it AFTER `prisma migrate deploy` and BEFORE the new application pods start:
 *   node dist/ops/audit-rechain.cli.js            re-chain (resumable, a second run is a no-op)
 *   node dist/ops/audit-rechain.cli.js --restore  roll back to the backed-up old chain
 * Exit code 1 on any failure; the chain is only ever changed segment by segment, atomically, so a failed run can simply be re-run.
 */
import { PrismaService } from '../prisma/prisma.service';
import { rechainAudit, restoreAuditBackup } from './audit-rechain';
import { PrismaRechainStore } from './audit-rechain.store';

async function main() {
  const prisma = new PrismaService();
  await prisma.$connect();
  try {
    const store = new PrismaRechainStore(prisma);
    const out = process.argv.includes('--restore') ? await restoreAuditBackup(store) : await rechainAudit(store);
    console.log(JSON.stringify(out));
    if (!('verified' in out) || !out.verified) process.exitCode = 1;
  } finally { await prisma.$disconnect(); }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
