#!/usr/bin/env node
// Generates the per-service Prisma client as the package `@kiorly/prisma-client` (compiled JavaScript + declarations) from a service's own schema.
// @kiorly/platform imports the client only through that package name, so every service (marketplace, provider, platform) brings its own schema and ONE copy of
// the platform code serves them all.
//   node gen-prisma-client.mjs --schema <path to schema.prisma> --out <package directory, inside the repository so node resolves @prisma/client from it>
// Prerequisites in the consumer: devDependencies prisma (or `@prisma/prisma7`, bin `prisma7`, once the consumer adopted the Prisma 8 side-by-side path; the tool picks whichever is installed) + typescript, dependencies @prisma/client and @prisma/adapter-pg (already needed by the service).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePrismaCli, prismaConfigText } from './prisma-cli.mjs';

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const schema = arg('--schema'), out = arg('--out') && path.resolve(arg('--out'));
if (!schema || !out) { console.error('usage: gen-prisma-client.mjs --schema <schema.prisma> --out <dir> [--print-cli]'); process.exit(2); }
const cli = resolvePrismaCli(out);
if (process.argv.includes('--print-cli')) { console.log(JSON.stringify(cli)); process.exit(0); }
const src = path.join(out, 'src');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(src, { recursive: true });
let text = fs.readFileSync(schema, 'utf8');
if (!/^\s*output\s*=/m.test(text)) throw new Error('the schema generator block needs an output line');
text = text.replace(/^(\s*output\s*=\s*)"[^"]*"/m, '$1"./gen"');
// the client is compiled to CommonJS here: extensionless relative imports, whatever tsconfig the surrounding repository has
text = text.replace(/^(\s*output\s*=\s*"\.\/gen"[^\n]*\n)/m, (m) => (/importFileExtension/.test(text) ? m : `${m}  importFileExtension = ""\n`));
const work = path.join(out, '.work'); fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, 'schema.prisma'), text);
fs.writeFileSync(path.join(work, 'prisma.config.ts'), prismaConfigText(cli));
execFileSync('npx', [cli.bin, 'generate', '--config', path.join(work, 'prisma.config.ts')], { cwd: work, stdio: ['ignore', 'inherit', 'inherit'] });
fs.renameSync(path.join(work, 'gen'), path.join(src, 'gen'));
fs.rmSync(work, { recursive: true, force: true });
fs.writeFileSync(path.join(src, 'index.ts'), `export * from './gen/client';\n`);
fs.writeFileSync(path.join(out, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'commonjs', target: 'ES2022', declaration: true, outDir: 'dist', rootDir: 'src', skipLibCheck: true, strict: false, esModuleInterop: true }, include: ['src'] }, null, 1));
execFileSync('npx', ['tsc', '-p', path.join(out, 'tsconfig.json')], { stdio: ['ignore', 'inherit', 'inherit'], cwd: out });
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: '@kiorly/prisma-client', version: '0.0.0-generated', private: true, main: 'dist/index.js', types: 'dist/index.d.ts' }, null, 1) + '\n');
console.log(`gen-prisma-client: ${path.relative(process.cwd(), out)} from ${path.relative(process.cwd(), path.resolve(schema))}`);
