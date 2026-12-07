// ============================================================================
// clarity_pull.mjs — pull Microsoft Clarity behaviour insights into Docker.
//
// Clarity has been recording real per-visitor behaviour on the store in parallel
// with (and outside of) the dead Supabase: scroll depth, rage clicks, dead
// clicks, quick-backs, JS errors, engagement time, top pages, device/source.
// Its Data Export API exposes the AGGREGATE of that — the "Project Live Insights"
// endpoint — for the last 1-3 days only, 10 calls/project/day. This captures that
// daily so the deep behaviour signals accumulate in the archive going forward.
//
// It does NOT export session recordings or history: recordings live ~30 days in
// the Clarity UI only, and the Sep Supabase gap cannot be backfilled from here.
//
//   CLARITY_TOKEN=xxxx node scripts/clarity_pull.mjs            # pull + store
//   CLARITY_TOKEN=xxxx node scripts/clarity_pull.mjs --days 3   # 1..3 (default 3)
//   node scripts/clarity_pull.mjs --dry-run                     # print, no write
//
// The token is a revocable read-only export token (Clarity → Settings → Data
// export → Generate new API token). It is read from the env and never printed.
//
// Env: CLARITY_TOKEN (required), writes to the local Docker archive via psql.
// ============================================================================
import { execFileSync } from 'child_process';
import fs from 'fs';

// Load docker/.env (gitignored) so scheduled runs get the token without it being
// passed on the command line. Env vars already set take precedence.
try {
  const envTxt = fs.readFileSync(new URL('../docker/.env', import.meta.url), 'utf8');
  for (const line of envTxt.split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch { /* no .env — rely on the real environment */ }

const TOKEN = process.env.CLARITY_TOKEN || '';
const DRY = process.argv.includes('--dry-run');
const di = process.argv.indexOf('--days');
const DAYS = Math.min(3, Math.max(1, di > -1 ? Number(process.argv[di + 1]) : 3));
const ENDPOINT = 'https://www.clarity.ms/export-data/api/v1/project-live-insights';

if (!TOKEN) {
  console.error('No token. Set CLARITY_TOKEN (Clarity → Settings → Data export →');
  console.error('Generate new API token). It is read-only and revocable; never printed.');
  process.exit(2);
}

// One call returns every metric for one breakdown of up to 3 dimensions. Three
// cheap calls (well under the 10/day cap) give overall + the useful cuts.
const CUTS = [
  { label: 'overall', dims: [] },
  { label: 'by_page', dims: ['URL'] },
  { label: 'by_device_source', dims: ['Device', 'Source'] },
];

async function pull(dims) {
  const u = new URL(ENDPOINT);
  u.searchParams.set('numOfDays', String(DAYS));
  dims.forEach((d, i) => u.searchParams.set('dimension' + (i + 1), d));
  const r = await fetch(u, { headers: { Authorization: 'Bearer ' + TOKEN } });
  const txt = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${txt.slice(0, 160)}`);
  try { return JSON.parse(txt); } catch { throw new Error('non-JSON: ' + txt.slice(0, 160)); }
}

function psql(sql) {
  return execFileSync('docker', ['exec', '-i', 'wm-archive-db', 'psql', '-U', 'monitor', '-d', 'monitor', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' });
}
function psqlIn(sql, stdin) {
  return execFileSync('docker', ['exec', '-i', 'wm-archive-db', 'psql', '-U', 'monitor', '-d', 'monitor', '-v', 'ON_ERROR_STOP=1', '-c', sql], { input: stdin, encoding: 'utf8' });
}

function ensureTable() {
  psql(`create table if not exists clarity_insights(
    pulled_at timestamptz not null default now(),
    num_days int not null,
    cut text not null,
    payload jsonb not null,
    primary key(pulled_at, cut));`);
}

// ---------------------------------------------------------------------------
const results = {};
for (const c of CUTS) {
  try {
    const j = await pull(c.dims);
    results[c.label] = j;
    const metrics = Array.isArray(j) ? j.length : Object.keys(j || {}).length;
    console.log(`${c.label}: ${metrics} metric block(s)`);
  } catch (e) {
    console.error(`${c.label}: ${e.message}`);
  }
}

// quick human-readable peek of the overall behaviour signals
const ov = results.overall;
if (Array.isArray(ov)) {
  console.log('\nLast', DAYS, 'day(s) — behaviour signals:');
  for (const block of ov) {
    const name = block.metricName || block.name || '?';
    const info = block.information || block.info || [];
    const first = Array.isArray(info) && info[0] ? JSON.stringify(info[0]) : '';
    console.log('  •', name, first.slice(0, 120));
  }
}

if (DRY) { console.log('\n--dry-run: nothing written.'); process.exit(0); }
if (!Object.keys(results).length) { console.error('Nothing returned.'); process.exit(1); }

ensureTable();
const now = new Date().toISOString();
const esc = (s) => String(s).replace(/'/g, "''");   // standard_conforming_strings is on
for (const [cut, payload] of Object.entries(results)) {
  // payload comes from the Clarity API (untrusted) — never interpolate it raw.
  // A single-quoted literal with every ' doubled is injection-safe here.
  const json = esc(JSON.stringify(payload));
  psqlIn(`insert into clarity_insights(pulled_at, num_days, cut, payload)
    values ('${esc(now)}', ${Number(DAYS)}, '${esc(cut)}', '${json}'::jsonb)
    on conflict (pulled_at, cut) do nothing;`, '');
}
console.log(`\nStored ${Object.keys(results).length} cut(s) into archive table clarity_insights at ${now}.`);
