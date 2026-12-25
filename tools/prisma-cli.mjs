// Which Prisma 7 CLI does the consumer have? (W503, R1 of docs PRISMA_8_ROLLOUT_PLAN)
// A consumer that adopted the Prisma 8 side-by-side path installs Prisma 7 as `@prisma/prisma7` (bin `prisma7`, config module `@prisma/prisma7/config`)
// because the bin `prisma` then means Prisma 8. Every other consumer keeps `prisma` / `prisma/config`. The generator needs the Prisma 7 CLI in both cases.
import fs from 'node:fs';
import path from 'node:path';

const hasPackage = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', '@prisma', 'prisma7', 'package.json'), 'utf8')).name === '@prisma/prisma7'; } catch { return false; }
};

/** Walks up from `from` (like node resolution) and returns the CLI to call. Pure, offline, no install needed. */
export function resolvePrismaCli(from = process.cwd()) {
  let dir = path.resolve(from);
  for (;;) {
    if (hasPackage(dir)) return { bin: 'prisma7', configModule: '@prisma/prisma7/config' };
    const up = path.dirname(dir);
    if (up === dir) return { bin: 'prisma', configModule: 'prisma/config' };
    dir = up;
  }
}

/** The throw-away prisma config the generator writes next to the schema copy. */
export function prismaConfigText({ configModule }) {
  return `import { defineConfig } from '${configModule}';\nexport default defineConfig({ schema: 'schema.prisma', datasource: { url: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/placeholder' } });\n`;
}
