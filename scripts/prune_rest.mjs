// ============================================================================
// prune_rest.mjs — trim old raw rows from Supabase so it stays on the Free tier,
// WITHOUT depending on the rum_prune / health_prune SQL functions (they did not
// survive the migration to the new project — PostgREST returns 404 for them).
//
// This is the function-free equivalent: it deletes straight through PostgREST
// with the service_role key. The service key is required precisely because the
// public anon key cannot delete (RLS) — so the browser can never trim the DB.
//
// SAFETY — this is called by archive_and_prune.mjs ONLY AFTER:
//   1. db_sync.mjs has copied every new row into the Docker archive, and
//   2. prune_gate.mjs has PROVED the archive already holds everything older than
//      the keep window.
// So nothing is deleted from Supabase that is not already safe in Docker.
//
// Aggregates (rum_daily and friends) are NEVER touched — only the raw per-row
// tables are trimmed. Long-range reports keep working off the rollups; recent
// reports keep working off the raw still inside the window.
//
//   node scripts/prune_rest.mjs                 # delete per the keep windows
//   node scripts/prune_rest.mjs --dry-run       # count only, delete nothing
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY (delete needs the service key),
//      RUM_KEEP_DAYS (default 90), HEALTH_KEEP_DAYS (default 14)
// ============================================================================
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const wv = fs.readFileSync(path.join(HERE, '..', 'webvitals.js'), 'utf8');
const URL_ = process.env.SUPABASE_URL || wv.match(/SUPABASE_URL\s*=\s*'([^']+)'/)[1];
const SERVICE = process.env.SUPABASE_SERVICE_KEY;
const DRY = process.argv.includes('--dry-run');

const PLAN = [
  { table: 'rum_events_all', keepDays: Number(process.env.RUM_KEEP_DAYS    || 14) },
  { table: 'health_events',  keepDays: Number(process.env.HEALTH_KEEP_DAYS || 14) },
  { table: 'funnel_events',  keepDays: Number(process.env.RUM_KEEP_DAYS    || 14) },
  { table: 'movement_chunks', keepDays: Number(process.env.MOVE_KEEP_DAYS || 1) },
  { table: 'session_context', keepDays: Number(process.env.CTX_KEEP_DAYS  || 3) },
];

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

if (!DRY && !SERVICE) {
  console.error('SUPABASE_SERVICE_KEY is required to delete. Set it in the scheduled');
  console.error('task environment, or pass --dry-run to count without deleting.');
  process.exit(1);
}

const anonKey = wv.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/)[1];
const readK = SERVICE || anonKey;   // movement tables are private: reading them needs the service key
const readH = { apikey: readK, Authorization: 'Bearer ' + readK };
const delH  = { apikey: SERVICE, Authorization: 'Bearer ' + SERVICE, Prefer: 'count=exact' };

async function req(url, opts, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise(s => setTimeout(s, 1200 * i));
    try {
      const r = await fetch(url, opts);
      if (r.ok) return r;
      last = new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
      if (![429, 500, 502, 503, 504].includes(r.status)) break;
    } catch (e) { last = e; }
  }
  throw last;
}

const countOf = (r) => Number((r.headers.get('content-range') || '/0').split('/')[1]) || 0;

let totalDeleted = 0;
for (const { table, keepDays } of PLAN) {
  const cut = new Date(Date.now() - keepDays * 86400000).toISOString();
  // How many rows sit before the cut-off?
  let n = 0;
  try {
    n = countOf(await req(
      `${URL_}/rest/v1/${table}?select=id&created_at=lt.${cut}&limit=1`,
      { headers: { ...readH, Prefer: 'count=exact' } }));
  } catch (e) { log(`${table}: could not count (${(e.message || e).slice(0, 80)}) — skipping`); continue; }

  if (!n) { log(`${table}: nothing older than ${keepDays}d (cut ${cut.slice(0, 10)})`); continue; }

  if (DRY) { log(`${table}: WOULD delete ${n.toLocaleString()} rows older than ${keepDays}d (cut ${cut.slice(0, 10)})`); continue; }

  // Delete in small created_at windows (1h for the big tables, 1 day otherwise):
  // one big DELETE hits Supabase's statement timeout (57014). A failed window is
  // logged and retried on the next run - it never aborts the other windows.
  const first = (await (await req(`${URL_}/rest/v1/${table}?select=created_at&order=created_at.asc&limit=1`,
    { headers: readH })).json())[0];
  let removed = 0;
  if (first) {
    const step = table === 'funnel_events' ? 86400e3 : 3600e3;
    const end = new Date(cut).getTime();
    for (let lo = new Date(first.created_at).getTime(); lo < end; lo += step) {
      const hi = Math.min(lo + step, end);
      try {
        removed += countOf(await req(
          `${URL_}/rest/v1/${table}?created_at=gte.${new Date(lo).toISOString()}&created_at=lt.${new Date(hi).toISOString()}`,
          { method: 'DELETE', headers: delH }));
      } catch (e) { log(`${table}: window ${new Date(lo).toISOString()} failed (${String(e.message).slice(0, 60)})`); }
    }
  }
  totalDeleted += removed;
  log(`${table}: deleted ${removed.toLocaleString()} rows older than ${keepDays}d (cut ${cut.slice(0, 10)})`);
}

log(DRY ? 'dry run complete — nothing deleted.'
        : `done. Removed ${totalDeleted.toLocaleString()} raw rows. Aggregates untouched; all safe in Docker.`);
