// ============================================================================
// db_sync.mjs — copy Supabase into the Docker Postgres archive, incrementally.
//
// Why this exists: Supabase is full because it holds every raw event back to
// 10 July. This moves the history somewhere with no ceiling, so Supabase only
// has to carry the recent window. Run it, then prune Supabase with
// storage_retention.sql — in that order, so nothing is deleted before it lands
// here.
//
// It reads through PostgREST with the anon key already in webvitals.js, so no
// database password is involved and there is no new secret to keep anywhere.
//
// Resumable by design. Big tables are walked by ascending id and the last id
// copied is written to _sync_state, so an interrupted run picks up where it
// stopped instead of starting over. Small reference tables are replaced whole
// inside a transaction, because they change in place rather than only growing.
//
//   node scripts/db_sync.mjs                 # sync everything, once
//   node scripts/db_sync.mjs rum_events_all
//   node scripts/db_sync.mjs --watch 60      # parallel mode: keep both sides level
//   FULL=1 node scripts/db_sync.mjs          # ignore watermarks, re-copy from zero
//
// Env: CONTAINER (default wm-archive-db), PGUSER/PGDATABASE (default monitor)
// ============================================================================
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';

const wv  = fs.readFileSync(new URL('../webvitals.js', import.meta.url), 'utf8');
const URL_ = wv.match(/SUPABASE_URL\s*=\s*'([^']+)'/)[1];
// The movement/context tables are private (RLS, no anon policy), so use the service key when the
// scheduled task provides it; without it those two tables simply come back empty.
const KEY  = process.env.SUPABASE_SERVICE_KEY || wv.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/)[1];
const H    = { apikey: KEY, Authorization: 'Bearer ' + KEY };

const CONTAINER = process.env.CONTAINER || 'wm-archive-db';
const PGUSER    = process.env.PGUSER    || 'monitor';
const PGDB      = process.env.PGDATABASE || 'monitor';
const FULL      = !!process.env.FULL;
const PAGE      = 1000;                    // PostgREST caps a response at 1000

// growing: append-only, walked by id.  replace: small, rewritten whole.
const TABLES = [
  { name: 'rum_events_all', mode: 'growing', key: 'id' },
  { name: 'funnel_events',  mode: 'growing', key: 'id' },
  { name: 'health_events',  mode: 'growing', key: 'id' },
  { name: 'session_context', mode: 'growing', key: 'id' },   // private: device/network/city per session
  { name: 'movement_chunks', mode: 'growing', key: 'id' },   // private: sampled pointer/scroll stream
  { name: 'task_checks',    mode: 'growing', key: 'id' },
  { name: 'script_audit',   mode: 'growing', key: 'id' },
  // Replace, not growing. shop_orders.id is the Shopify order id, not a
  // sequential insert id, so it does not only ever increase: a CSV backfill or
  // an out-of-order webhook lands below the current maximum, and a keyset walk
  // of id > last would skip that row permanently. Caught by db_verify, which
  // found 12 Aug holding ids up to 7021213909240 upstream and 7020221694200
  // here. 37,000 rows is cheap to re-copy and cannot drift.
  { name: 'shop_orders',    mode: 'replace' },
  { name: 'abandoned_checkouts', mode: 'replace',
    select: 'id::text,created_at,updated_at,completed_at,total_price,currency,items,line_items,discount_code,discount_amount,city,state,source,landing_site,rum_session,ga_client_id,raw,token' },
  { name: 'psi_results',    mode: 'growing', key: 'id' },
  { name: 'optimize_audit', mode: 'growing', key: 'id' },
  { name: 'synthetic_runs', mode: 'growing', key: 'id' },
  { name: 'alerts',         mode: 'growing', key: 'id' },
  { name: 'benchmarks',     mode: 'growing', key: 'id' },
  // order names the column paging sorts by. It defaults to id, which every
  // table here has except rum_daily — its primary key is the date.
  { name: 'rum_daily',      mode: 'replace', order: 'd' },
  { name: 'monitors',       mode: 'replace' },
  { name: 'task_items',     mode: 'replace' },
  // Added 30 Dec 2026: these were never backed up.
  { name: 'catalog_issues', mode: 'growing', key: 'id' },
  { name: 'vendor_perf',    mode: 'growing', key: 'id' },
  { name: 'web_scores',     mode: 'growing', key: 'id' },
  { name: 'webhook_log',    mode: 'replace' },
  { name: 'deploys',        mode: 'replace' },
  { name: 'insight_reports', mode: 'replace', order: 'day' },
  { name: 'track_config',   mode: 'replace', order: 'key' },
  // private table: ids are larger than JavaScript can hold exactly, so they travel as text
  { name: 'abandoned_contacts', mode: 'replace', order: 'checkout_id', select: 'checkout_id::text,email,phone,link,note,contacted_at,updated_at' },
];

// ---------------------------------------------------------------------------
const psql = (sql) => execFileSync('docker',
  ['exec', '-i', CONTAINER, 'psql', '-U', PGUSER, '-d', PGDB, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

const copyFrom = (table, cols, file) => {
  const cmd = `\\copy public.${table} (${cols.map(q).join(',')}) from stdin with (format csv, null '')`;
  const r = spawnSync('docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', PGUSER, '-d', PGDB, '-v', 'ON_ERROR_STOP=1', '-c', cmd],
    { input: fs.readFileSync(file), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'copy failed').slice(0, 500));
};

const q = (id) => '"' + String(id).replace(/"/g, '""') + '"';

async function fetchJson(pathq) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${URL_}/rest/v1/${pathq}`, { headers: H });
    if (r.ok) return r.json();
    if (![429, 500, 502, 503, 504].includes(r.status))
      throw new Error(`HTTP ${r.status} on ${pathq.slice(0, 80)}: ${(await r.text()).slice(0, 160)}`);
    await new Promise(s => setTimeout(s, 1500 * (i + 1)));
  }
  throw new Error('gave up after 4 attempts: ' + pathq.slice(0, 80));
}

// ---------------------------------------------------------------------------
// Postgres will not infer types from JSON, so they are decided here. Money is
// numeric rather than double precision on purpose: binary floating point cannot
// hold 1699.00 exactly, and these rows are order totals.
function pgType(col, values) {
  const v = values.filter(x => x !== null && x !== undefined);
  // Primary keys come in both shapes here: the event tables use a bigint
  // identity, monitors and task_items use gen_random_uuid(). Decide by what the
  // values actually are — an unconditional bigint made the uuid branch below
  // unreachable and failed those two tables on their very first row.
  if (col === 'id')
    return v.every(x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(x))
      ? 'uuid' : 'bigint';
  if (col === 'd')                        return 'date';
  if (/_at$|^created$|^updated$/.test(col)) return 'timestamptz';
  if (!v.length)                          return 'text';
  if (v.every(x => typeof x === 'boolean')) return 'boolean';
  if (v.some(x => typeof x === 'object'))   return 'jsonb';
  if (v.every(x => typeof x === 'number')) {
    if (/price|total|amount|revenue|subtotal|discount|refund/i.test(col)) return 'numeric';
    // Never narrow to an integer type from a sample. navigator.deviceMemory
    // reports 0.5 on low-end phones and whole numbers everywhere else, so 400
    // sampled rows can all be integers and row 598 still be 0.5. Guessing
    // integer here buys nothing and fails the copy a hundred thousand rows in.
    return 'double precision';
  }
  // Everything else stays text, uuid-shaped or not. session_id looks like a
  // uuid in most rows and is not one: webvitals.js falls back to
  // `${Date.now()}-${random}` when crypto.randomUUID is unavailable, so a
  // sample can be all uuids and the next page still fail. text cannot be wrong.
  return 'text';
}

function csvCell(v) {
  if (v === null || v === undefined) return '';           // unquoted empty = NULL
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number')  return Number.isFinite(v) ? String(v) : '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return '"' + s.replace(/"/g, '""') + '"';               // quoted, so '' stays ''
}

// ---------------------------------------------------------------------------
// The archive is meant to be queried, not just held. Without these every
// dashboard query is a sequential scan of the whole table — measured at 95ms
// for a bare count over 7 days, and far worse once percentiles and group-bys
// are involved. These mirror what the upstream database already carries, so a
// query that is fast there is fast here.
//
// Created after the first copy rather than before it: maintaining an index
// during a bulk COPY of 900,000 rows costs more than building it once at the end.
const INDEXES = {
  rum_events_all: [
    // Covering index — the dashboard's window queries are answered from the
    // index alone, without touching the table.
    `create index if not exists ar_rum_window on public.rum_events_all (created_at desc)
       include (lcp, inp, cls, fcp, ttfb, device, os, connection, time_on_page, ga_client_id, referrer, path)`,
    `create index if not exists ar_rum_session on public.rum_events_all (session_id)`,
    `create index if not exists ar_rum_gaclient on public.rum_events_all (ga_client_id)`,
    `create index if not exists ar_rum_bot on public.rum_events_all (created_at desc) where is_bot`,
  ],
  health_events: [
    `create index if not exists ar_health_created on public.health_events (created_at desc)`,
    `create index if not exists ar_health_kind on public.health_events (kind, created_at desc)`,
    `create index if not exists ar_health_session on public.health_events (session_id)`,
  ],
  funnel_events: [
    `create index if not exists ar_funnel_created on public.funnel_events (created_at desc)`,
    `create index if not exists ar_funnel_type on public.funnel_events (event_type, created_at desc)`,
    `create index if not exists ar_funnel_session on public.funnel_events (session_id)`,
  ],
  shop_orders:    [`create index if not exists ar_orders_created on public.shop_orders (created_at desc)`],
  task_checks:    [`create index if not exists ar_checks_created on public.task_checks (created_at desc)`],
  script_audit:   [`create index if not exists ar_script_created on public.script_audit (created_at desc)`],
  psi_results:    [`create index if not exists ar_psi_created on public.psi_results (created_at desc)`],
  optimize_audit: [`create index if not exists ar_opt_created on public.optimize_audit (created_at desc)`],
  benchmarks:     [`create index if not exists ar_bench_created on public.benchmarks (created_at desc)`],
};

function ensureIndexes(name) {
  for (const sql of INDEXES[name] || []) {
    try { psql(sql); }
    catch (e) { console.error(`  (index skipped on ${name}: ${(e.message || '').split('\n')[0].slice(0, 90)})`); }
  }
}

function ensureState() {
  psql(`create table if not exists public._sync_state (
          table_name text primary key,
          last_id    bigint,
          rows       bigint not null default 0,
          synced_at  timestamptz not null default now())`);
}

function ensureTable(name, sample) {
  // Union across the sample, not the keys of one row: PostgREST omits nothing,
  // but a column added upstream mid-month is absent from rows written before it
  // and taking row zero's shape would drop it from every copy.
  const cols = [...new Set(sample.flatMap(r => Object.keys(r)))];
  const defs = cols.map(c => `${q(c)} ${pgType(c, sample.map(r => r[c]))}`);
  psql(`create table if not exists public.${q(name)} (${defs.join(', ')})`);

  // Columns added upstream after this table was first created are added here
  // too, rather than silently dropped from every later copy.
  const have = new Set(psql(
    `select column_name from information_schema.columns
     where table_schema='public' and table_name='${name}'`).split('\n').filter(Boolean));
  for (const c of cols) if (!have.has(c))
    psql(`alter table public.${q(name)} add column ${q(c)} ${pgType(c, sample.map(r => r[c]))}`);
  return cols;
}

async function syncGrowing(t) {
  // Sample both ends, not just the head. Columns drift over a month — a field
  // added later is absent from the oldest rows, and a fallback format shows up
  // in a minority of them. A small head-only sample types the table off rows
  // that are not representative of the ones that will actually be copied.
  const [head, tail] = await Promise.all([
    fetchJson(`${t.name}?select=*&order=id.asc&limit=200`),
    fetchJson(`${t.name}?select=*&order=created_at.desc&limit=200`)
  ]);
  const sample = [...head, ...tail];
  if (!sample.length) { console.log(`  ${t.name}: empty upstream`); return; }
  const cols = ensureTable(t.name, sample);

  // WATERMARK IS created_at, NOT id. On 14 Dec 2026 the upstream project was
  // recreated and its id counters restarted (new rum_events ids ~370k while the
  // archive already held ids up to 740k), so an `id > max(id)` walk skipped every
  // new row forever. Time only moves forward, ids do not survive a restore.
  // Rows are matched on (id, created_at) so a re-read of the boundary row, or an
  // id reused by the new project, can never be dropped or duplicated.
  // The old archive enforced UNIQUE(id). The recreated project reuses ids, so a
  // row is identified by (id, created_at) instead. Idempotent.
  psql(`drop index if exists public.${q(t.name + '_id_uniq')}`);
  psql(`create unique index if not exists ${q(t.name + '_idts_uniq')}
        on public.${q(t.name)} (id, created_at)`);

  let last = '1970-01-01T00:00:00Z';
  if (FULL) {
    psql(`truncate public.${q(t.name)}`);
  } else {
    // Resume from what the archive actually holds, never from the bookmark, so an
    // interrupted run is safe to just re-run.
    const m = psql(`select coalesce(to_char(max(created_at) at time zone 'utc',
                      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'') from public.${q(t.name)}`);
    if (m) last = m;
  }

  const stage = t.name + '_stage';
  psql(`drop table if exists public.${q(stage)};
        create unlogged table public.${q(stage)} (like public.${q(t.name)})`);
  const colList = cols.map(q).join(',');

  let copied = 0, pages = 0, op = 'gte';
  const tmp = path.join(os.tmpdir(), `sync_${t.name}_${process.pid}.csv`);
  for (;;) {
    // gte so rows sharing the boundary timestamp are re-read, never skipped;
    // the not-exists below discards the ones already held.
    const rows = await fetchJson(
      `${t.name}?select=*&created_at=${op}.${encodeURIComponent(last)}` +
      `&order=created_at.asc,id.asc&limit=${PAGE}`);
    if (!rows.length) break;
    fs.writeFileSync(tmp, rows.map(r => cols.map(c => csvCell(r[c])).join(',')).join('\n') + '\n');
    psql(`truncate public.${q(stage)}`);
    copyFrom(stage, cols, tmp);
    copied += Number(psql(
      `with i as (insert into public.${q(t.name)} (${colList})
                  select ${colList} from public.${q(stage)} s
                  where not exists (select 1 from public.${q(t.name)} x
                                    where x.id = s.id and x.created_at = s.created_at)
                  returning 1) select count(*) from i`));
    const newLast = rows[rows.length - 1].created_at;
    // A full page that ends on the timestamp we started from would loop forever.
    op = (rows.length === PAGE && newLast === last) ? 'gt' : 'gte';
    last = newLast; pages++;
    if (pages % 25 === 0) process.stdout.write(`\r  ${t.name}: ${copied.toLocaleString()} rows…`);
    if (rows.length < PAGE) break;
  }
  fs.existsSync(tmp) && fs.unlinkSync(tmp);
  psql(`drop table if exists public.${q(stage)}`);

  ensureIndexes(t.name);
  const total = psql(`select count(*) from public.${q(t.name)}`);
  const maxId = psql(`select coalesce(max(id),0) from public.${q(t.name)}`) || 0;
  psql(`insert into public._sync_state (table_name,last_id,rows,synced_at)
        values ('${t.name}',${maxId},${total},now())
        on conflict (table_name) do update set last_id=excluded.last_id,
          rows=excluded.rows, synced_at=now()`);
  console.log(`\r  ${t.name}: +${copied.toLocaleString()} new, ${Number(total).toLocaleString()} held`);
}

async function syncReplace(t) {
  // Paginate. PostgREST caps a response at 1000 rows whatever limit is asked
  // for, so the old single request with limit=10000 silently returned 1000 and
  // called it the whole table. It went unnoticed only because every table using
  // this path had fewer than 1000 rows — shop_orders has 37,000.
  // A stable sort is what makes offset paging safe — without one the server may
  // return a row twice and skip another across pages.
  const rows = [];
  for (let off = 0; ; off += PAGE) {
    const pg = await fetchJson(
      `${t.name}?select=${t.select || '*'}&order=${t.order || 'id'}.asc&offset=${off}&limit=${PAGE}`);
    rows.push(...pg);
    if (pg.length < PAGE) break;
  }
  if (!rows.length) { console.log(`  ${t.name}: empty upstream`); return; }
  // Never let a smaller upstream erase the archive. If the source project was
  // recreated or pruned, the archive is the only complete copy.
  // A table not yet in the archive (first sync of a new table) simply holds 0 rows.
  const exists = psql(`select to_regclass('public.${t.name}') is not null`) === 't';
  const held = exists ? Number(psql(`select count(*) from public.${q(t.name)}`) || 0) : 0;
  if (rows.length < held) {
    console.error(`  ${t.name}: SKIPPED — upstream has ${rows.length} rows, archive holds ${held}`);
    return;
  }
  const cols = ensureTable(t.name, rows.slice(0, 50));
  const tmp = path.join(os.tmpdir(), `sync_${t.name}_${process.pid}.csv`);
  fs.writeFileSync(tmp, rows.map(r => cols.map(c => csvCell(r[c])).join(',')).join('\n') + '\n');
  // Swap through a staging table so a failure mid-copy cannot leave the archive
  // holding a half-written reference table.
  psql(`drop table if exists public.${q(t.name + '_stage')}`);
  psql(`create table public.${q(t.name + '_stage')} (like public.${q(t.name)} including all)`);
  copyFrom(t.name + '_stage', cols, tmp);
  // Refill in place rather than drop-and-rename: views or sequences may depend on the table.
  const colList = cols.map(q).join(',');
  psql(`begin;
        delete from public.${q(t.name)};
        insert into public.${q(t.name)} (${colList}) select ${colList} from public.${q(t.name + '_stage')};
        drop table public.${q(t.name + '_stage')};
        commit;`);
  fs.unlinkSync(tmp);
  ensureIndexes(t.name);
  psql(`insert into public._sync_state (table_name,rows,synced_at)
        values ('${t.name}',${rows.length},now())
        on conflict (table_name) do update set rows=excluded.rows, synced_at=now()`);
  console.log(`  ${t.name}: replaced, ${rows.length.toLocaleString()} rows`);
}

// ---------------------------------------------------------------------------
// --watch keeps the archive alongside Supabase instead of behind it, which is
// what the parallel run needs: both sides holding the same rows, in the same
// order, so any divergence shows up within a minute instead of a day.
const argv = process.argv.slice(2);
const wi = argv.indexOf('--watch');
const WATCH = wi > -1;
const EVERY = WATCH ? Math.max(30, Number(argv[wi + 1]) || 60) : 0;

const only = argv.filter(a => !a.startsWith('--') && a !== String(EVERY))[0];
const list = only ? TABLES.filter(t => t.name === only) : TABLES;
if (only && !list.length) { console.error(`unknown table: ${only}`); process.exit(1); }

try { psql('select 1'); }
catch { console.error(`cannot reach container "${CONTAINER}". Start it with:\n  docker compose -f docker/docker-compose.yml up -d`); process.exit(1); }

ensureState();

async function onePass(quiet) {
  const t0 = Date.now();
  let added = 0, failed = 0;
  for (const t of list) {
    const before = quiet ? Number(psql(`select count(*) from public.${q(t.name)}`) || 0) : 0;
    try {
      t.mode === 'growing' ? await syncGrowing(t) : await syncReplace(t);
      if (quiet) added += Number(psql(`select count(*) from public.${q(t.name)}`) || 0) - before;
    } catch (e) {
      failed++;
      console.error(`  ${t.name}: FAILED — ${(e.message || e).slice(0, 200)}`);
    }
  }
  return { secs: Math.round((Date.now() - t0) / 1000), added, failed };
}

if (!WATCH) {
  console.log(`syncing ${list.length} table(s) into ${CONTAINER}${FULL ? ' (FULL re-copy)' : ''}\n`);
  const r = await onePass(false);
  console.log(`\ndone in ${r.secs}s`);
  console.log(psql(`select table_name, coalesce(rows,0) rows, to_char(synced_at,'HH24:MI:SS') at
                    from public._sync_state order by rows desc`)
    .split('\n').filter(Boolean).map(l => '  ' + l.split('|').join('  ')).join('\n'));
} else {
  // Parallel mode. A failure is logged and the loop continues: a blip upstream
  // must not end a run that is meant to last a day, and because each pass
  // resumes from max(id), nothing is skipped by having failed once.
  console.log(`watching — syncing ${list.length} table(s) every ${EVERY}s. Ctrl-C to stop.\n`);
  let passes = 0, totalFailed = 0;
  const stop = () => {
    console.log(`\nstopped after ${passes} passes, ${totalFailed} failed table-syncs.`);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  for (;;) {
    const r = await onePass(true);
    passes++; totalFailed += r.failed;
    console.log(`  ${new Date().toLocaleTimeString('en-IN', { hour12: false })}  ` +
                `pass ${passes}: +${r.added.toLocaleString()} rows in ${r.secs}s` +
                (r.failed ? `  (${r.failed} table(s) failed)` : ''));
    await new Promise(s => setTimeout(s, EVERY * 1000));
  }
}
