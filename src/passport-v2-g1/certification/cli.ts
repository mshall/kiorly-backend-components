/** `npx ts-node --transpile-only src/passport-v2-g1/certification/cli.ts [outDir]` writes compat-report.json and compat-report.md and exits 1 on any failure. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_SEVEN } from './registry';
import { compatReport, toMarkdown } from './runner';

(async () => {
  const out = process.argv[2] ?? 'passport-sdk-report';
  const r = await compatReport(ALL_SEVEN);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'compat-report.json'), JSON.stringify(r, null, 2));
  writeFileSync(join(out, 'compat-report.md'), toMarkdown(r));
  for (const p of r.products) console.log(`${p.result} ${p.product} pass=${p.counts.pass} fail=${p.counts.fail} n/a=${p.counts.notApplicable}`);
  process.exit(r.overall === 'PASS' ? 0 : 1);
})();
