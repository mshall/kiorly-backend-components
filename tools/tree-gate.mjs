#!/usr/bin/env node
// Tree hygiene gate for the public kiorly-provider-services repo. Zero exceptions, no allowlist, no baseline.
// Fails when any tracked file path or content contains the retired brand word (any case, or its \u / \x escaped form),
// or when a forbidden file kind is tracked (vendor tarballs, env files, keys, private findings folders).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
const legacy = new RegExp(['kior', 'e(?:x|\\\\u0078|\\\\x78)'].join(''), 'i');
const forbidden = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|tgz|tar|zip)|vendor\/.*|_private-findings\/.*)$/i;
const bad = [];
for (const f of files) {
  if (forbidden.test(f) && !/\.env\.example$/.test(f)) bad.push(`forbidden path: ${f}`);
  if (legacy.test(f)) bad.push(`legacy name in path: ${f}`);
  if (!fs.existsSync(f)) continue;
  const t = fs.readFileSync(f);
  if (t.includes(0)) continue;
  if (legacy.test(t.toString('utf8'))) bad.push(`legacy name in content: ${f}`);
}
if (bad.length) { console.error(bad.join('\n')); console.error(`tree-gate: FAIL (${bad.length})`); process.exit(1); }
console.log(`tree-gate: OK (${files.length} files)`);
