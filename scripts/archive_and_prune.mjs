// ============================================================================
// archive_and_prune.mjs — the safe recurring job that keeps Supabase small.
//
// Runs on this machine (Windows Task Scheduler), NOT in the cloud, for one
// unavoidable reason: the Docker archive lives here and has no public address,
// so a GitHub Action could never reach it. If the prune ran in the cloud it
// would delete rows from Supabase that this machine had not yet copied.
//
// So the order is fixed and each step gates the next:
//   1. sync every new row from Supabase into the Docker archive
//   2. prove the archive now holds everything older than the keep window
//   3. only then, delete that old raw from Supabase
//
// Aggregates never move — rum_daily (and its by_group / by_visitor summaries)
// stay in Supabase forever, so every report keeps working. Only the raw
// per-row tables are trimmed, and only after they are safe in Docker.
//
//   node scripts/archive_and_prune.mjs            # sync, verify, prune
//   node scripts/archive_and_prune.mjs --dry-run  # sync + verify, delete nothing
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY (delete needs the service key — the
//      public anon key deliberately cannot delete), plus the Docker archive up.
//      RUM_KEEP_DAYS (14), HEALTH_KEEP_DAYS (7)
// ============================================================================
import fs from 'fs';
import { execFileSync, spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const wv = fs.readFileSync(path.join(HERE, '..', 'webvitals.js'), 'utf8');
const URL_ = process.env.SUPABASE_URL || wv.match(/SUPABASE_URL\s*=\s*'([^']+)'/)[1];
const SERVICE = process.env.SUPABASE_SERVICE_KEY;
const RUM_KEEP = Number(process.env.RUM_KEEP_DAYS || 14);
const HEALTH_KEEP = Number(process.env.HEALTH_KEEP_DAYS || 7);
const DRY = process.argv.includes('--dry-run');

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

// Deleting is gated on the service key on purpose. The prune RPCs are not
// SECURITY DEFINER, so a caller needs real delete rights — which the anon key
// does not have. That means the public key in the browser cannot trim the
// database even if someone found and called the function.
if (!DRY && !SERVICE) {
  console.error('SUPABASE_SERVICE_KEY is required to prune (delete). Set it in the');
  console.error('scheduled task environment. Or run with --dry-run to sync + verify only.');
  process.exit(1);
}

const node = process.execPath;
function run(script, args = []) {
  const r = spawnSync(node, [path.join(HERE, script), ...args], { stdio: 'inherit' });
  return r.status === 0;
}

// --- adaptive windows: keep the free-tier database well under 500 MB -----------------------
// Reads the real size (db_size_mb RPC, service key). The closer to the limit, the shorter the
// raw window kept in Supabase. Docker keeps everything either way, and the gate below still
// proves the archive holds the range before anything is deleted.
if (SERVICE) {
  try {
    const r = await fetch(`${URL_}/rest/v1/rpc/db_size_mb`, { method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { apikey: SERVICE, Authorization: 'Bearer ' + SERVICE, 'Content-Type': 'application/json' }, body: '{}' });
    const mb = r.ok ? Number(await r.text()) : NaN;
    if (Number.isFinite(mb)) {
      const tier = mb >= 360 ? { rum: 2, health: 1 } : mb >= 300 ? { rum: 4, health: 2 } : { rum: 7, health: 3 };
      process.env.RUM_KEEP_DAYS = String(Math.min(Number(process.env.RUM_KEEP_DAYS || 99), tier.rum));
      process.env.HEALTH_KEEP_DAYS = String(Math.min(Number(process.env.HEALTH_KEEP_DAYS || 99), tier.health));
      console.log(`database is ${mb} MB -> keeping ${process.env.RUM_KEEP_DAYS}d RUM/funnel, ${process.env.HEALTH_KEEP_DAYS}d health`);
      // Movement recording is the heaviest new data: shorten its Supabase window and lower the share of
      // sessions that get recorded (read by /api/track) as the free-tier database fills. 0 = off.
      const mv = mb >= 360 ? { keep: 0.25, rate: 0 } : mb >= 320 ? { keep: 0.5, rate: 0.05 } : mb >= 290 ? { keep: 0.5, rate: 0.12 } : { keep: 1, rate: 0.25 };
      process.env.MOVE_KEEP_DAYS = String(mv.keep);
      try {
        const pr = await fetch(`${URL_}/rest/v1/track_config?key=eq.movement`, { method: 'PATCH', signal: AbortSignal.timeout(20000),
          headers: { apikey: SERVICE, Authorization: 'Bearer ' + SERVICE, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ value: { rate: mv.rate }, updated_at: new Date().toISOString() }) });
        console.log(`movement: keep ${mv.keep}d, sampling rate ${mv.rate}${pr.ok ? '' : ' (could not update track_config: HTTP ' + pr.status + ')'}`);
      } catch { console.log('movement: could not update track_config'); }
    } else console.log('db_size_mb unavailable - using the configured windows');
  } catch (e) { console.log('db size check failed - using the configured windows'); }
}

// --- step 1: pull everything new into the archive -------------------------
log('1/3 syncing Supabase -> Docker archive…');
if (!run('db_sync.mjs')) { console.error('sync failed — not pruning.'); process.exit(1); }

// --- step 2: prove the archive covers the range about to be deleted --------
log('2/3 verifying the archive covers the prune range…');
const gate = spawnSync(node, [path.join(HERE, 'prune_gate.mjs')], { stdio: 'inherit' });
if (gate.status !== 0) {
  console.error('archive does NOT yet cover everything the prune would remove — stopping.');
  console.error('Nothing was deleted. It will catch up on the next run.');
  process.exit(1);
}

if (DRY) { log('dry run — archive is safe, skipping the delete.'); process.exit(0); }

// --- step 3: trim Supabase --------------------------------------------------
// The rum_prune / health_prune SQL functions did not survive the migration to
// the new Supabase project (PostgREST returns 404), so the delete is done by
// prune_rest.mjs — a function-free REST delete with the service key. Same safety
// contract: it only runs here, after sync + gate have passed. Keep windows are
// passed through so this file stays the single place they are configured.
log('3/3 pruning Supabase (function-free REST delete)…');
if (!run('prune_rest.mjs')) { console.error('prune failed.'); process.exit(1); }

log('done. Aggregates untouched; raw trimmed and safe in the archive.');
log('Note: deleted space is reused by new rows automatically. A one-time');
log('VACUUM FULL is only needed once, before the first downgrade to Free.');
