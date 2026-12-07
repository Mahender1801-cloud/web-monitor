// ============================================================================
// crux_history.mjs — recover real-user web-vitals for the Supabase gap.
//
// The per-session RUM rows for 15 Sep -> now died with the deleted Supabase
// project (the beacon posted to a dead endpoint, no retry). But Google's Chrome
// UX Report keeps the SAME five field metrics the dashboard tracks — LCP, INP,
// CLS, FCP, TTFB — as weekly p75 for the origin, ~25 weeks (6 months) back. That
// is genuine real-user field data for every week of the gap. It is weekly p75
// aggregates, not per-visitor rows, but it is the honest, free, real recovery of
// the web-vitals trend across the hole.
//
// This reads a Google API key from the environment (never printed), pulls the
// history for the origin (PHONE + ALL form factors), and upserts it into the
// archive table crux_history so the dashboard can show the gap weeks.
//
//   CRUX_KEY=xxxx node scripts/crux_history.mjs          # or PSI_KEY=xxxx
//   node scripts/crux_history.mjs --dry-run              # print, do not write
//
// The key needs the "Chrome UX Report API" enabled on its Google Cloud project
// (one click in the console). A 403 "has not been used/enabled" means exactly
// that — enable it and re-run. A 404 for the origin means CrUX has no data for
// this site (too little Chrome traffic); unlikely here given the traffic volume.
//
// Env: CRUX_KEY or PSI_KEY (required to call Google), PG* / PGURL for the archive
//      (defaults to the local Docker archive via psql in the container).
// ============================================================================
import { execFileSync } from 'child_process';

const KEY = process.env.CRUX_KEY || process.env.PSI_KEY || '';
const PROXY = (process.env.CRUX_PROXY || '').replace(/\/$/, '');   // e.g. https://<site>/api/crux
const ORIGIN = process.env.CRUX_ORIGIN || 'https://hashtageyewears.com';
const DRY = process.argv.includes('--dry-run');

// dashboard metric name  <-  CrUX metric id
const METRICS = {
  lcp:  'largest_contentful_paint',
  inp:  'interaction_to_next_paint',
  cls:  'cumulative_layout_shift',
  fcp:  'first_contentful_paint',
  ttfb: 'experimental_time_to_first_byte',
};

if (!KEY && !PROXY) {
  console.error('No key or proxy. Either set CRUX_KEY (or PSI_KEY) in the environment');
  console.error('— the same Google key your Vercel deployment uses, never printed — or');
  console.error('set CRUX_PROXY to the deployed https://<site>/api/crux endpoint.');
  process.exit(2);
}

async function queryHistory(formFactor) {
  // Via the deployed proxy (no local key) when CRUX_PROXY is set, else direct.
  if (PROXY) {
    const u = PROXY + '?origin=' + encodeURIComponent(ORIGIN) + (formFactor ? '&formFactor=' + formFactor : '');
    const j = await (await fetch(u, { signal: AbortSignal.timeout(90000) })).json();
    if (j.error) throw new Error((j.error.message || 'proxy error'));
    return j.record;
  }
  const body = {
    origin: ORIGIN,
    metrics: Object.values(METRICS),
    ...(formFactor ? { formFactor } : {}),
  };
  const r = await fetch(
    'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord?key=' + encodeURIComponent(KEY),
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) {
    const msg = (j.error && j.error.message) || ('HTTP ' + r.status);
    throw new Error(msg);
  }
  return j.record;
}

// CrUX returns a collectionPeriods[] array and, per metric, parallel arrays of
// p75s and histograms. Zip them into one row per (week, metric).
function flatten(record, formFactor) {
  const periods = record.collectionPeriods || [];
  const out = [];
  for (const [name, id] of Object.entries(METRICS)) {
    const m = record.metrics && record.metrics[id];
    if (!m) continue;
    const p75s = (m.percentilesTimeseries && m.percentilesTimeseries.p75s) || [];
    const bins = m.histogramTimeseries || [];           // [good, ni, poor], each {densities:[]}
    periods.forEach((per, i) => {
      const end = per.lastDate;                           // {year,month,day}
      const d = `${end.year}-${String(end.month).padStart(2,'0')}-${String(end.day).padStart(2,'0')}`;
      const p75 = p75s[i];
      if (p75 == null) return;
      const dens = (k) => (bins[k] && bins[k].densities && bins[k].densities[i] != null) ? bins[k].densities[i] : null;
      out.push({
        origin: ORIGIN, form_factor: formFactor || 'ALL', week_end: d, metric: name,
        p75: Number(p75),
        good: dens(0), ni: dens(1), poor: dens(2),
      });
    });
  }
  return out;
}

function psql(sql) {
  // write through the Docker archive container, same place the dashboard reads
  return execFileSync('docker', ['exec', '-i', 'wm-archive-db', 'psql', '-U', 'monitor', '-d', 'monitor', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { encoding: 'utf8' });
}

function ensureTable() {
  psql(`create table if not exists crux_history(
    origin text not null, form_factor text not null, week_end date not null,
    metric text not null, p75 double precision, good double precision,
    ni double precision, poor double precision,
    primary key(origin, form_factor, week_end, metric));`);
}

function upsert(rows) {
  if (!rows.length) return 0;
  const vals = rows.map(r =>
    `('${r.origin}','${r.form_factor}','${r.week_end}','${r.metric}',${r.p75},` +
    `${r.good ?? 'null'},${r.ni ?? 'null'},${r.poor ?? 'null'})`).join(',');
  psql(`insert into crux_history(origin,form_factor,week_end,metric,p75,good,ni,poor) values ${vals}
    on conflict (origin,form_factor,week_end,metric) do update set
    p75=excluded.p75, good=excluded.good, ni=excluded.ni, poor=excluded.poor;`);
  return rows.length;
}

// ---------------------------------------------------------------------------
const all = [];
for (const ff of ['PHONE', null]) {        // phone (what the store's traffic mostly is) + all
  try {
    const rec = await queryHistory(ff);
    const rows = flatten(rec, ff);
    all.push(...rows);
    console.log(`${ff || 'ALL'}: ${rows.length} rows across ${new Set(rows.map(r=>r.week_end)).size} weeks`);
  } catch (e) {
    console.error(`${ff || 'ALL'}: ${e.message}`);
  }
}

if (!all.length) { console.error('Nothing returned — see the error(s) above.'); process.exit(1); }

// show the gap weeks (>= 2026-09-08, the last archived week) as a quick table
const weeks = [...new Set(all.filter(r=>r.form_factor==='PHONE').map(r=>r.week_end))].sort();
console.log('\nPHONE p75 by week (ms, CLS x1000):');
console.log('week_end   LCP    INP    CLS    FCP    TTFB');
for (const w of weeks) {
  const g = (m) => { const r = all.find(x=>x.form_factor==='PHONE'&&x.week_end===w&&x.metric===m); return r ? String(Math.round(r.p75)).padStart(5) : '    -'; };
  console.log(`${w}  ${g('lcp')}  ${g('inp')}  ${g('cls')}  ${g('fcp')}  ${g('ttfb')}`);
}

if (DRY) { console.log('\n--dry-run: nothing written.'); process.exit(0); }
ensureTable();
const n = upsert(all);
console.log(`\nWrote ${n} rows into archive table crux_history. First week ${weeks[0]}, last ${weeks[weeks.length-1]}.`);
