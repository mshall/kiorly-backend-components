#!/usr/bin/env node
// Shared CHECK constraint judge (AH-C2 criterion 7 tooling, written once; consumers pin this package by version or SHA and import it, they never copy it).
// `prisma migrate diff` does not model CHECK constraints, so a migrated database is compared with a committed golden list instead.
//
// Golden file (same shape Provider PR 190 committed): { "count": N, "constraints": [ { "table", "name", "definition", "validated", "expires"?, "reason"? } ] }
//   - EXACT compare by table + name: an unlisted, missing, renamed, redefined, duplicated or validated-flag-flipped CHECK fails, and so does a count that does not match the list.
//   - Definitions are compared after collapsing whitespace only. There is no allowlist, no ignore list and no wildcard.
//   - A NOT VALID entry (validated=false) is the only temporary state: it must carry `expires` (YYYY-MM-DD) and `reason`; past its expiry it fails. Remove the date by validating the constraint
//     in a migration and flipping `validated` to true in the same reviewed change.
//
// CLI:  node tools/ci-gates/check-constraint-judge.mjs --golden <file> (--rows <json file> | --database-url <url> [--schema public]) [--today YYYY-MM-DD]
//       node tools/ci-gates/check-constraint-judge.mjs --print-sql [--schema public]
//   --rows is a JSON array of {table,name,definition,validated} (CHECK_SQL output). --database-url needs the `pg` package in the calling repo. Exit 0 = equal, 1 = judged different, 2 = usage or unreadable input (fail closed).
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const normalizeDefinition = (d) => String(d).replace(/\s+/g, ' ').trim();

/** SQL that lists the CHECK constraints of one schema as {table,name,definition,validated}. `$1` is the schema name. */
export const CHECK_SQL = `SELECT c.relname AS "table", con.conname AS name, pg_get_constraintdef(con.oid) AS definition, con.convalidated AS validated
  FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE con.contype = 'c' AND n.nspname = $1 ORDER BY 1, 2`;

const isRow = (r) => r && typeof r === 'object' && typeof r.table === 'string' && r.table && typeof r.name === 'string' && r.name && typeof r.definition === 'string';
const todayUtc = () => new Date().toISOString().slice(0, 10);

/**
 * Compare actual CHECK rows with the golden JSON text. Pure: returns an array of error strings, empty = identical.
 * @param {Array<{table:string,name:string,definition:string,validated:boolean}>} actualRows
 * @param {string} goldenRaw
 * @param {{today?: string}} [opts] today (YYYY-MM-DD, UTC) is injectable for tests only.
 */
export function judgeCheckConstraints(actualRows, goldenRaw, { today = todayUtc() } = {}) {
  const errors = [];
  let fx;
  try { fx = JSON.parse(goldenRaw); } catch (err) { return [`CHECK golden is not valid JSON: ${err.message}`]; }
  if (!fx || !Array.isArray(fx.constraints)) return ['CHECK golden has no constraints array'];
  if (!Number.isInteger(fx.count) || fx.count !== fx.constraints.length) errors.push(`CHECK golden count assertion failed: declares ${fx.count}, lists ${fx.constraints.length}`);
  if (!Array.isArray(actualRows)) return [...errors, 'CHECK rows could not be read (fail closed)'];
  if (actualRows.length === 0) errors.push('the database reports no CHECK constraints (an empty set is never accepted silently)');
  const key = (r) => `${r.table}.${r.name}`;

  const want = new Map();
  for (const r of fx.constraints) {
    if (!isRow(r) || typeof r.validated !== 'boolean') { errors.push(`CHECK golden entry is malformed (needs table, name, definition, boolean validated): ${JSON.stringify(r)}`); continue; }
    const k = key(r);
    if (want.has(k)) errors.push(`CHECK golden duplicate entry ${k}`);
    want.set(k, r);
    if (r.validated === false) {
      if (typeof r.expires !== 'string' || !DATE.test(r.expires)) errors.push(`NOT VALID CHECK ${k} needs an explicit expires (YYYY-MM-DD) in the golden`);
      else if (r.expires < today) errors.push(`NOT VALID CHECK ${k} expired on ${r.expires}: validate it in a migration and set validated=true in the golden`);
      if (typeof r.reason !== 'string' || !r.reason.trim()) errors.push(`NOT VALID CHECK ${k} needs a reason in the golden`);
    } else if (r.expires !== undefined) errors.push(`CHECK ${k} is validated but still carries an expires: remove it`);
  }

  const got = new Map();
  for (const r of actualRows) {
    if (!isRow(r) || typeof r.validated !== 'boolean') { errors.push(`database CHECK row is malformed (fail closed): ${JSON.stringify(r)}`); continue; }
    const k = key(r);
    if (got.has(k)) errors.push(`duplicate CHECK in the database: ${k}`);
    got.set(k, r);
  }
  for (const [k, r] of got) {
    const w = want.get(k);
    if (!w) { errors.push(`unlisted CHECK constraint: ${k} (${normalizeDefinition(r.definition).slice(0, 120)}, validated=${r.validated})`); continue; }
    if (normalizeDefinition(r.definition) !== normalizeDefinition(w.definition)) errors.push(`CHECK definition drift on ${k}: database has ${normalizeDefinition(r.definition).slice(0, 160)}, expected ${normalizeDefinition(w.definition).slice(0, 160)}`);
    if (r.validated !== w.validated) errors.push(`CHECK validated flag drift on ${k}: database validated=${r.validated}, expected ${w.validated}`);
  }
  for (const k of want.keys()) if (!got.has(k)) errors.push(`missing CHECK constraint (in the golden, not in the database): ${k}`);
  return errors;
}

async function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const usage = (m) => { console.error(`check-constraint-judge: ${m}`); process.exit(2); };
  const schema = arg('--schema') || 'public';
  if (argv.includes('--print-sql')) { console.log(CHECK_SQL.replace('$1', `'${schema.replace(/'/g, "''")}'`)); return; }
  const goldenPath = arg('--golden');
  if (!goldenPath) usage('--golden <file> is required');
  let golden;
  try { golden = fs.readFileSync(goldenPath, 'utf8'); } catch (err) { usage(`cannot read the golden: ${err.message}`); }
  let rows;
  const rowsPath = arg('--rows');
  const url = arg('--database-url');
  if (rowsPath) { try { rows = JSON.parse(fs.readFileSync(rowsPath, 'utf8')); } catch (err) { usage(`cannot read rows: ${err.message}`); } }
  else if (url) {
    try {
      const pg = await import('pg');
      const Client = pg.Client || pg.default?.Client;
      const client = new Client({ connectionString: url });
      await client.connect();
      try { rows = (await client.query(CHECK_SQL, [schema])).rows; } finally { await client.end(); }
    } catch (err) { usage(`database read failed (fail closed): ${err.message}`); }
  } else usage('--rows <file> or --database-url <url> is required');
  const today = arg('--today');
  if (today !== undefined && !DATE.test(today)) usage('--today must be YYYY-MM-DD');
  const errors = judgeCheckConstraints(rows, golden, today ? { today } : undefined);
  if (errors.length) { console.error(errors.join('\n')); console.error(`check-constraint-judge: FAIL (${errors.length})`); process.exit(1); }
  console.log(`check-constraint-judge: OK, ${rows.length} CHECK constraints equal the golden`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
