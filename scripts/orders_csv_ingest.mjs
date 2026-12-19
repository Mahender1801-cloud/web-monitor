// ============================================================================
// orders_csv_ingest.mjs — backfill shop_orders in Docker from a Shopify Orders
// CSV export. This is the proven order-recovery path (the Admin API is PCD-
// blocked, and the live webhook died with Supabase): export Orders from the
// Shopify admin for the gap, drop the CSV in orders_csv/, run this.
//
// A Shopify order export has ONE ROW PER LINE ITEM; order-level fields sit on the
// first row of each order and are blank on the rest. We group by the numeric "Id"
// column, sum line-item quantities into `items`, parse Note Attributes for
// _agentClientInfo (so AI-agent orders are tagged), and upsert into shop_orders.
//
// Recovered: id, order_number, created_at, processed_at, total_price, currency,
//            items, financial_status, source_name, is_agent/agent_* , raw.
// NOT recoverable from CSV (died with Supabase): rum_session, ga_client_id,
//            inferred_session — the live-beacon attribution. Left null.
//
//   node scripts/orders_csv_ingest.mjs orders_csv/orders_export_gap.csv
//   node scripts/orders_csv_ingest.mjs <file> --since 2026-09-15   # only newer
//   node scripts/orders_csv_ingest.mjs <file> --dry-run
//
// Paths are resolved from the Monitor folder (parent of repo-clone) too, so
// orders_csv/... works from either place.
// ============================================================================
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const DRY = args.includes('--dry-run');
const si = args.indexOf('--since');
const SINCE = si > -1 ? args[si + 1] : null;     // YYYY-MM-DD, inclusive

if (!file) { console.error('usage: node scripts/orders_csv_ingest.mjs <orders.csv> [--since YYYY-MM-DD] [--dry-run]'); process.exit(2); }

// resolve the CSV from cwd, the repo root, or the Monitor parent
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const candidates = [file, path.join(process.cwd(), file), path.join(HERE, '..', file), path.join(HERE, '..', '..', file)];
const csvPath = candidates.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
if (!csvPath) { console.error('CSV not found. Tried:\n  ' + candidates.join('\n  ')); process.exit(1); }

// --- RFC-4180 CSV parser (handles quotes, embedded commas and newlines) ------
function parseCSV(text) {
  const rows = []; let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* skip */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const text = fs.readFileSync(csvPath, 'utf8');
const rows = parseCSV(text);
if (rows.length < 2) { console.error('empty CSV'); process.exit(1); }
const head = rows[0];
const col = (name) => head.indexOf(name);
const C = {
  name: col('Name'), fin: col('Financial Status'), paidAt: col('Paid at'),
  currency: col('Currency'), total: col('Total'), created: col('Created at'),
  qty: col('Lineitem quantity'), liName: col('Lineitem name'), liSku: col('Lineitem sku'), liPrice: col('Lineitem price'), notesAttr: col('Note Attributes'), notes: col('Notes'),
  id: col('Id'), source: col('Source'), cancelled: col('Cancelled at'),
};
if (C.id < 0 || C.created < 0 || C.total < 0) { console.error('missing required columns (Id / Created at / Total)'); process.exit(1); }

// --- group line-item rows into orders by Id ----------------------------------
const orders = new Map();
for (let r = 1; r < rows.length; r++) {
  const row = rows[r];
  const id = (row[C.id] || '').trim();
  if (id) {
    // first (order-level) row for this id
    orders.set(id, {
      id,
      order_number: (row[C.name] || '').trim(),
      created_at: (row[C.created] || '').trim(),
      processed_at: (row[C.paidAt] || '').trim() || null,
      total_price: parseFloat((row[C.total] || '0').replace(/[^0-9.\-]/g, '')) || 0,
      currency: (row[C.currency] || '').trim() || 'INR',
      financial_status: (row[C.fin] || '').trim() || null,
      source_name: C.source > -1 ? ((row[C.source] || '').trim() || null) : null,
      cancelled_at: C.cancelled > -1 ? ((row[C.cancelled] || '').trim() || null) : null,
      note_attributes: C.notesAttr > -1 ? (row[C.notesAttr] || '') : '',
      notes: C.notes > -1 ? (row[C.notes] || '') : '',
      items: 0, lines: [],
    });
  }
}

// tally line-item quantities per order (walk tracking the current id)
{
  let cur = null;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const id = (row[C.id] || '').trim();
    if (id) cur = id;
    if (!cur || !orders.has(cur)) continue;
    const q = parseInt((row[C.qty] || '0').replace(/[^0-9\-]/g, ''), 10);
    if (!isNaN(q)) orders.get(cur).items += q;
    const ln = C.liName > -1 ? (row[C.liName] || '').trim() : '';
    if (ln && orders.get(cur).lines.length < 20) {
      const k = ln.lastIndexOf(' - ');
      orders.get(cur).lines.push({ name: (k > 0 ? ln.slice(0, k) : ln).slice(0, 120), variant: k > 0 ? ln.slice(k + 3).slice(0, 60) : null,
        sku: C.liSku > -1 ? ((row[C.liSku] || '').trim().slice(0, 40) || null) : null, qty: isNaN(q) ? 1 : q,
        price: C.liPrice > -1 ? (parseFloat(row[C.liPrice]) || null) : null });
    }
  }
}
// shop_orders.raw is readable with the public anon key, so only campaign + session-link lines
// are kept from Note Attributes. IP address, user agent, cart token, payment txn ids etc. are dropped.
function safeNotes(t) {
  if (!t) return null;
  const keep = /^(utm_[a-z_]+|_rum_sid|_rum_gid|landing_page_url):/i;
  const out = String(t).split('\n').filter(l => keep.test(l)).join('\n');
  return out || null;
}

// --- detect AI-agent orders from Note Attributes / Notes ---------------------
// _agentClientInfo shows up as a note attribute like:
//   _agentClientInfo: {"clientId":"...","platformUserId":"...","platform":"..."}
// or key/value pairs. Best-effort parse that tags the order without failing.
function agentOf(o) {
  const hay = (o.note_attributes + '\n' + o.notes);
  if (!/_agentClientInfo|agentClient|platformUserId|"platform"/i.test(hay)) return { is_agent: false };
  let client = null, platform = null;
  const j = hay.match(/\{[^{}]*(?:clientId|platformUserId|platform)[^{}]*\}/i);
  if (j) { try { const o2 = JSON.parse(j[0]); client = o2.clientId || o2.platformUserId || null; platform = o2.platform || null; } catch {} }
  if (!platform) { const m = hay.match(/platform["']?\s*[:=]\s*["']?([A-Za-z0-9_.-]+)/i); if (m) platform = m[1]; }
  if (!client) { const m = hay.match(/(?:clientId|platformUserId)["']?\s*[:=]\s*["']?([A-Za-z0-9_.-]+)/i); if (m) client = m[1]; }
  return { is_agent: true, agent_client: client, agent_platform: platform };
}

// --- build rows, filter by --since, upsert -----------------------------------
let list = [...orders.values()];
const toISO = (s) => { const d = new Date(s); return isNaN(d) ? null : d.toISOString(); };
list = list.map(o => ({ ...o, created_iso: toISO(o.created_at) })).filter(o => o.created_iso);
if (SINCE) list = list.filter(o => o.created_iso.slice(0, 10) >= SINCE);
list.sort((a, b) => a.created_iso.localeCompare(b.created_iso));

if (!list.length) { console.error('no orders matched' + (SINCE ? ' --since ' + SINCE : '')); process.exit(1); }
const span = `${list[0].created_iso.slice(0,10)} → ${list[list.length-1].created_iso.slice(0,10)}`;
const revenue = list.reduce((a, o) => a + o.total_price, 0);
const agents = list.filter(o => agentOf(o).is_agent).length;
console.log(`parsed ${list.length} orders  (${span})  revenue ${revenue.toFixed(0)} ${list[0].currency}  agent-orders ${agents}`);

if (DRY) {
  console.log('\nsample:');
  for (const o of list.slice(0, 5)) console.log(`  ${o.order_number}  ${o.created_iso.slice(0,10)}  ${o.total_price} ${o.currency}  items=${o.items}  ${o.financial_status}`);
  console.log('\n--dry-run: nothing written.');
  process.exit(0);
}

function psqlIn(sql, stdin) {
  return execFileSync('docker', ['exec', '-i', 'wm-archive-db', 'psql', '-U', 'monitor', '-d', 'monitor', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { input: sql, encoding: 'utf8' });
}
const q = (v) => v == null ? 'null' : `'${String(v).replace(/'/g, "''")}'`;

// ON CONFLICT (id) needs a unique constraint on id; the table ships without one.
try { psqlIn('create unique index if not exists shop_orders_id_uidx on shop_orders(id);'); }
catch (e) { console.error('could not ensure unique index on id:', e.message.split('\n')[0]); process.exit(1); }

// batch upsert
let done = 0;
const CH = 500;
for (let i = 0; i < list.length; i += CH) {
  const chunk = list.slice(i, i + CH);
  const vals = chunk.map(o => {
    const a = agentOf(o);
    const raw = JSON.stringify({ order_number: o.order_number, total: o.total_price, currency: o.currency,
      financial_status: o.financial_status, items: o.items, source: o.source_name,
      cancelled_at: o.cancelled_at || null, note_attributes: safeNotes(o.note_attributes), lines: o.lines, via: 'csv_backfill' });
    return `(${o.id}, ${q(o.order_number)}, ${q(o.created_iso)}, ${q(o.processed_at ? toISO(o.processed_at) : null)}, ` +
      `${o.total_price}, ${q(o.currency)}, ${o.items}, ${q(o.financial_status)}, ${q(o.source_name)}, ` +
      `${q(a.is_agent)}, ${q(a.agent_client)}, ${q(a.agent_platform)}, ${q(raw)}::jsonb, now())`;
  }).join(',\n');
  const sql = `insert into shop_orders
    (id, order_number, created_at, processed_at, total_price, currency, items, financial_status, source_name, is_agent, agent_client, agent_platform, raw, updated_at)
    values\n${vals}
    on conflict (id) do update set
      order_number=excluded.order_number, created_at=excluded.created_at, processed_at=excluded.processed_at,
      total_price=excluded.total_price, currency=excluded.currency, items=excluded.items,
      financial_status=excluded.financial_status, source_name=excluded.source_name,
      is_agent=excluded.is_agent, agent_client=excluded.agent_client, agent_platform=excluded.agent_platform,
      raw=excluded.raw, updated_at=now();`;
  psqlIn(sql);
  done += chunk.length;
  process.stdout.write(`\r  upserted ${done}/${list.length}`);
}
console.log(`\nDone. shop_orders backfilled from ${path.basename(csvPath)}  (${span}).`);
