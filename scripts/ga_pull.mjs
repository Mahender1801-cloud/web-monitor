// ============================================================================
// ga_pull.mjs — recover ALL customer-behaviour aggregates from GA4 into Docker.
//
// GA4 (G-NG5J2LV3F5) has been recording every visitor's behaviour the whole time,
// outside Supabase, and retains it. This pulls the full behaviour picture for the
// gap (and any range) straight into the Docker archive via the GA4 Data API:
//
//   ga_daily   — by date × device / page / landing: sessions, users, new users,
//                pageviews, avg session duration, bounce, engagement, purchases,
//                revenue, add-to-carts, checkouts
//   ga_events  — by date × eventName: event_count, users  (add_to_cart,
//                begin_checkout, view_item, scroll, purchase, …) = real behaviour
//   ga_source  — by date × source/medium: sessions, users, purchases, revenue
//
// It is daily/aggregate (GA4 does not expose raw per-hit streams via this API),
// but it is complete for the gap and covers behaviour the per-session RUM never
// did (funnel events, channels). Writes to the same Docker archive the dashboard
// reads.
//
//   node scripts/ga_pull.mjs                     # gap: 2026-09-15 -> today
//   node scripts/ga_pull.mjs --from 2026-09-15 --to 2026-11-19
//   node scripts/ga_pull.mjs --dry-run
//
// Creds (from docker/.env or the environment):
//   GA_PROPERTY_ID — the NUMERIC property id (GA Admin → Property settings),
//                    not the G-XXXX measurement id
//   GA_SA_KEY      — the service-account JSON key (one line), the SA added as a
//                    Viewer on the GA4 property. Never printed.
// ============================================================================
import fs from 'fs';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

// load docker/.env (gitignored) so creds need not be passed on the command line
try {
  const t = fs.readFileSync(new URL('../docker/.env', import.meta.url), 'utf8');
  for (const line of t.split('\n')) { const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]; }
} catch {}

const PROP = process.env.GA_PROPERTY_ID || '';
// key may be inline (GA_SA_KEY) or a path to the downloaded JSON (GA_SA_KEY_FILE)
let SAK = process.env.GA_SA_KEY || '';
if (!SAK && process.env.GA_SA_KEY_FILE) {
  try { SAK = fs.readFileSync(process.env.GA_SA_KEY_FILE, 'utf8'); }
  catch (e) { console.error('cannot read GA_SA_KEY_FILE:', e.message); process.exit(2); }
}
const args = process.argv.slice(2);
const argv = (k, d) => { const i = args.indexOf('--' + k); return i > -1 ? args[i + 1] : d; };
const FROM = argv('from', '2026-09-15');
const TO   = argv('to', 'today');
const DRY  = args.includes('--dry-run');

if (!PROP || !SAK) {
  console.error('GA creds missing. Put in docker/.env (gitignored):');
  console.error('  GA_PROPERTY_ID=<numeric property id>   (GA Admin → Property settings)');
  console.error('  GA_SA_KEY=<service-account JSON on one line>   (SA = Viewer on the property)');
  process.exit(2);
}
let sa; try { sa = JSON.parse(SAK); } catch { console.error('GA_SA_KEY is not valid JSON'); process.exit(2); }

const b64url = (s) => Buffer.from(s).toString('base64url');
async function gaToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/analytics.readonly',
    aud: 'https://oauth2.googleapis.com/token', exp: now + 3600, iat: now }));
  const unsigned = `${head}.${claim}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }) });
  const j = await r.json();
  if (!j.access_token) throw new Error('GA auth failed: ' + JSON.stringify(j).slice(0, 200));
  return j.access_token;
}
async function gaRun(token, body) {
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${PROP}:runReport`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const j = await r.json();
  if (j.error) throw new Error('GA report: ' + j.error.message);
  return (j.rows || []).map(row => ({ d: row.dimensionValues.map(x => x.value), m: row.metricValues.map(x => +x.value || 0) }));
}

const iso = d => /^\d{8}$/.test(d) ? `${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}` : d;
const clean = v => (!v || v === '(not set)' || v === '(none)') ? '(not set)' : v;
const dateRanges = [{ startDate: FROM, endDate: TO }];

function psqlIn(sql) { return execFileSync('docker', ['exec', '-i', 'wm-archive-db', 'psql', '-U', 'monitor', '-d', 'monitor', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: sql, encoding: 'utf8' }); }
const q = v => v == null ? 'null' : `'${String(v).replace(/'/g, "''")}'`;

function ensureTables() {
  psqlIn(`
   -- ga_daily already exists (Supabase schema, unique on date,scope,device,page_path);
   -- add only the behaviour columns it lacks.
   create table if not exists ga_daily(scope text, date date, device text default '', page_path text default '',
     sessions numeric, users numeric, purchases numeric, revenue numeric, add_to_carts numeric, checkouts numeric,
     updated_at timestamptz default now());
   alter table ga_daily add column if not exists new_users double precision;
   alter table ga_daily add column if not exists pageviews double precision;
   alter table ga_daily add column if not exists avg_session_sec double precision;
   alter table ga_daily add column if not exists bounce_rate double precision;
   alter table ga_daily add column if not exists engagement_rate double precision;
   create unique index if not exists ga_daily_uniq on ga_daily(date,scope,device,page_path);
   create table if not exists ga_events(date date, event_name text, event_count double precision,
     users double precision, updated_at timestamptz, primary key(date,event_name));
   create table if not exists ga_source(date date, source_medium text, sessions double precision,
     users double precision, purchases double precision, revenue double precision, updated_at timestamptz,
     primary key(date,source_medium));`);
}

// ---------------------------------------------------------------------------
const token = await gaToken();
const now = new Date().toISOString();

// metrics for the device/page/landing reports (order matters for the mapping)
// GA4 Data API caps a request at 10 metrics.
const M = [{ name:'sessions' },{ name:'activeUsers' },{ name:'screenPageViews' },
  { name:'averageSessionDuration' },{ name:'bounceRate' },{ name:'engagementRate' },
  { name:'ecommercePurchases' },{ name:'purchaseRevenue' },{ name:'addToCarts' },{ name:'checkouts' }];

const byDev  = await gaRun(token, { dateRanges, dimensions:[{name:'date'},{name:'deviceCategory'}], metrics:M, limit:10000 });
const byPage = await gaRun(token, { dateRanges, dimensions:[{name:'date'},{name:'pagePath'}], metrics:M, limit:50000 });
const byLand = await gaRun(token, { dateRanges, dimensions:[{name:'date'},{name:'landingPagePlusQueryString'}], metrics:M, limit:50000 });
const byEvent= await gaRun(token, { dateRanges, dimensions:[{name:'date'},{name:'eventName'}], metrics:[{name:'eventCount'},{name:'activeUsers'}], limit:50000 });
const bySrc  = await gaRun(token, { dateRanges, dimensions:[{name:'date'},{name:'sessionSourceMedium'}],
  metrics:[{name:'sessions'},{name:'activeUsers'},{name:'ecommercePurchases'},{name:'purchaseRevenue'}], limit:50000 });

const mkDaily = (scope, date, device, page, m) => ({ scope, date: iso(date), device, page_path: page,
  sessions:m[0], users:m[1], new_users:null, pageviews:m[2], avg_session_sec:m[3], bounce_rate:m[4],
  engagement_rate:m[5], purchases:m[6], revenue:m[7], add_to_carts:m[8], checkouts:m[9] });
let daily = [
  ...byDev.map(r  => mkDaily('device',  r.d[0], clean(r.d[1]), '', r.m)),
  ...byPage.map(r => mkDaily('page',    r.d[0], '', clean(r.d[1]).split('?')[0], r.m)),
  ...byLand.map(r => mkDaily('landing', r.d[0], '', clean(r.d[1]).split('?')[0], r.m)),
];
// stripping query strings can collapse two rows to the same key — aggregate them
// (additive metrics summed, rates/duration sessions-weighted) so the unique key holds.
{
  const by = new Map();
  for (const r of daily) {
    const k = `${r.scope}|${r.date}|${r.device}|${r.page_path}`;
    const e = by.get(k);
    if (!e) { by.set(k, { ...r, _w: r.sessions || 0 }); continue; }
    const w1 = e._w, w2 = r.sessions || 0, w = w1 + w2;
    const wavg = (a, b) => w ? ((a * w1) + (b * w2)) / w : a;
    e.avg_session_sec = wavg(e.avg_session_sec || 0, r.avg_session_sec || 0);
    e.bounce_rate     = wavg(e.bounce_rate || 0, r.bounce_rate || 0);
    e.engagement_rate = wavg(e.engagement_rate || 0, r.engagement_rate || 0);
    e.sessions += r.sessions; e.users += r.users; e.pageviews = (e.pageviews || 0) + (r.pageviews || 0);
    e.purchases += r.purchases; e.revenue += r.revenue; e.add_to_carts += r.add_to_carts; e.checkouts += r.checkouts;
    e._w = w;
  }
  daily = [...by.values()];
}
// dedupe by conflict key (clean() can collapse distinct values to one), summing
const dedupe = (rows, keyFn, sumKeys) => {
  const by = new Map();
  for (const r of rows) {
    const k = keyFn(r); const e = by.get(k);
    if (!e) { by.set(k, { ...r }); continue; }
    for (const s of sumKeys) e[s] = (e[s] || 0) + (r[s] || 0);
  }
  return [...by.values()];
};
const events = dedupe(
  byEvent.map(r => ({ date: iso(r.d[0]), event_name: clean(r.d[1]), event_count: r.m[0], users: r.m[1] })),
  r => `${r.date}|${r.event_name}`, ['event_count', 'users']);
const sources = dedupe(
  bySrc.map(r => ({ date: iso(r.d[0]), source_medium: clean(r.d[1]), sessions: r.m[0], users: r.m[1], purchases: r.m[2], revenue: r.m[3] })),
  r => `${r.date}|${r.source_medium}`, ['sessions', 'users', 'purchases', 'revenue']);

// summary
const dates = [...new Set(daily.map(r=>r.date))].sort();
const tot = byDev.reduce((a,r)=>({s:a.s+r.m[0],u:a.u+r.m[1],p:a.p+r.m[6],rev:a.rev+r.m[7],atc:a.atc+r.m[8],co:a.co+r.m[9]}),{s:0,u:0,p:0,rev:0,atc:0,co:0});
console.log(`GA behaviour ${dates[0]||FROM} → ${dates[dates.length-1]||TO}`);
console.log(`  sessions ${tot.s|0} · users ${tot.u|0} · add-to-cart ${tot.atc|0} · checkout ${tot.co|0} · purchases ${tot.p|0} · revenue ${tot.rev.toFixed(0)}`);
console.log(`  rows: ga_daily ${daily.length} · ga_events ${events.length} · ga_source ${sources.length}`);
console.log('  top events:', byEvent.slice(0,0).length, events.sort((a,b)=>b.event_count-a.event_count).slice(0,8).map(e=>`${e.event_name}(${e.event_count|0})`).join(' '));

if (DRY) { console.log('\n--dry-run: nothing written.'); process.exit(0); }
if (!daily.length && !events.length) { console.error('GA returned no rows for this range.'); process.exit(1); }

ensureTables();
const chunk = (arr, n) => { const o=[]; for (let i=0;i<arr.length;i+=n) o.push(arr.slice(i,i+n)); return o; };

for (const c of chunk(daily, 500)) {
  const vals = c.map(r => `(${q(r.scope)},${q(r.date)},${q(r.device)},${q(r.page_path)},${r.sessions},${r.users},${r.new_users},${r.pageviews},${r.avg_session_sec},${r.bounce_rate},${r.engagement_rate},${r.purchases},${r.revenue},${r.add_to_carts},${r.checkouts},${q(now)})`).join(',');
  psqlIn(`insert into ga_daily(scope,date,device,page_path,sessions,users,new_users,pageviews,avg_session_sec,bounce_rate,engagement_rate,purchases,revenue,add_to_carts,checkouts,updated_at) values ${vals}
    on conflict (scope,date,device,page_path) do update set sessions=excluded.sessions,users=excluded.users,new_users=excluded.new_users,pageviews=excluded.pageviews,avg_session_sec=excluded.avg_session_sec,bounce_rate=excluded.bounce_rate,engagement_rate=excluded.engagement_rate,purchases=excluded.purchases,revenue=excluded.revenue,add_to_carts=excluded.add_to_carts,checkouts=excluded.checkouts,updated_at=excluded.updated_at;`);
}
for (const c of chunk(events, 500)) {
  const vals = c.map(r => `(${q(r.date)},${q(r.event_name)},${r.event_count},${r.users},${q(now)})`).join(',');
  psqlIn(`insert into ga_events(date,event_name,event_count,users,updated_at) values ${vals}
    on conflict (date,event_name) do update set event_count=excluded.event_count,users=excluded.users,updated_at=excluded.updated_at;`);
}
for (const c of chunk(sources, 500)) {
  const vals = c.map(r => `(${q(r.date)},${q(r.source_medium)},${r.sessions},${r.users},${r.purchases},${r.revenue},${q(now)})`).join(',');
  psqlIn(`insert into ga_source(date,source_medium,sessions,users,purchases,revenue,updated_at) values ${vals}
    on conflict (date,source_medium) do update set sessions=excluded.sessions,users=excluded.users,purchases=excluded.purchases,revenue=excluded.revenue,updated_at=excluded.updated_at;`);
}
console.log(`\nWrote GA behaviour into Docker: ga_daily(${daily.length}) ga_events(${events.length}) ga_source(${sources.length}).`);
