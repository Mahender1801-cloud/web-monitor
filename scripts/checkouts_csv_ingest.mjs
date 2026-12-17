// Load a Shopify "Abandoned checkouts" CSV export into live Supabase (abandoned_checkouts).
// Personal data in the CSV (name, email, phone, street) is dropped here - never stored.
//   node scripts/checkouts_csv_ingest.mjs <checkouts_export.csv> [--dry-run]
import fs from 'fs';
import { toRow } from '../api/shopify-checkout-webhook.mjs';
const file = process.argv[2], DRY = process.argv.includes('--dry-run');
const env = Object.fromEntries(fs.readFileSync(new URL('../docker/.env', import.meta.url), 'utf8').split('\n')
  .map(l => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/["\r]/g, '')]));
function parse(t) { const rows = []; let r = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) { const c = t[i];
    if (q) { if (c === '"') { if (t[i+1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { r.push(f); f = ''; }
    else if (c === '\n') { r.push(f); rows.push(r); r = []; f = ''; } else if (c !== '\r') f += c; }
  if (f.length || r.length) { r.push(f); rows.push(r); } return rows; }
const [head, ...data] = parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
const by = new Map();
for (const cells of data) {
  const o = Object.fromEntries(head.map((h, i) => [h, cells[i] ?? '']));
  const id = o.Id; if (!id) continue;
  let c = by.get(id);
  if (!c) { c = { id, created_at: o['Created at'] && new Date(o['Created at'].replace(' +', '+').replace(' ', 'T').replace(/([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString(),
      total_price: o.Total, currency: o.Currency, line_items: [], total_discounts: o['Discount Amount'],
      discount_codes: o['Discount Code'] ? [{ code: o['Discount Code'], amount: o['Discount Amount'] }] : [],
      shipping_address: { city: o['Shipping City'], province_code: o['Shipping Province'] },
      source_name: o.Source, note_attributes: [] };
    (o['Note Attributes'] || '').split('\n').forEach(l => { const m = l.match(/^([^:]+):\s*(.*)$/); if (m) c.note_attributes.push({ name: m[1].trim(), value: m[2].trim() }); });
    by.set(id, c); }
  if (o['Lineitem name']) c.line_items.push({ title: o['Lineitem name'], sku: o['Lineitem sku'], quantity: o['Lineitem quantity'], price: o['Lineitem price'] });
}
const rows = [...by.values()].map(toRow).filter(Boolean).map(r => ({ ...r, raw: { via: 'csv' } }));
console.log('checkouts', rows.length, 'range', rows.map(r => r.created_at).sort()[0], rows.map(r => r.created_at).sort().at(-1),
  'linked to session', rows.filter(r => r.rum_session).length);
if (DRY) process.exit(0);
for (let i = 0; i < rows.length; i += 200) {
  for (let a = 0; ; a++) { try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/abandoned_checkouts?on_conflict=id`, { method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows.slice(i, i + 200)) });
    if (r.ok) break; if (a > 4) { console.log('HTTP', r.status, (await r.text()).slice(0, 200)); process.exit(1); } } catch (e) { if (a > 4) throw e; }
    await new Promise(s => setTimeout(s, 2000)); }
}
console.log('loaded', rows.length);
