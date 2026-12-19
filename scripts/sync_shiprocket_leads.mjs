// Pulls abandoned-cart contacts from the Shiprocket Checkout events receiver and pushes them into the PRIVATE
// leads table through the key-gated /api/replay?a=import. Run by the 30-minute scheduled task; safe to re-run
// (cart id = identity, so a cart updates in place). Carts that reached ORDER_PLACED are removed from follow-up.
// Needs in docker/.env:  SR_EVENTS_URL=https://.../api/export   SR_EVENTS_TOKEN=...   (+ SUPABASE_SERVICE_KEY, already there)
import fs from 'fs'; import crypto from 'crypto';
const env = Object.fromEntries(fs.readFileSync(new URL('../docker/.env', import.meta.url), 'utf8').split('\n')
  .map(l => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']\r?$/g, '').trim()]));
const { SR_EVENTS_URL, SR_EVENTS_TOKEN, SUPABASE_SERVICE_KEY } = env;
if (!SR_EVENTS_URL || !SR_EVENTS_TOKEN || !SUPABASE_SERVICE_KEY) { console.log('sr-leads: not configured'); process.exit(0); }
const KEY = crypto.createHash('sha256').update('replay|' + SUPABASE_SERVICE_KEY).digest('hex').slice(0, 24);
const API = 'https://web-monitor-weld.vercel.app/api/replay';

function csv(txt) {
  const rows = []; let r = [], f = '', q = false;
  for (let i = 0; i < txt.length; i++) { const c = txt[i];
    if (q) { if (c === '"') { if (txt[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { r.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && txt[i + 1] === '\n') i++; r.push(f); f = ''; if (r.some(x => x.trim())) rows.push(r); r = []; }
    else f += c; }
  if (f || r.length) { r.push(f); if (r.some(x => x.trim())) rows.push(r); }
  const h = rows.shift() || []; return rows.map(x => Object.fromEntries(h.map((k, i) => [k.trim(), x[i] ?? ''])));
}
const res = await fetch(SR_EVENTS_URL + '?latest=1', { headers: { 'X-Webhook-Token': SR_EVENTS_TOKEN }, signal: AbortSignal.timeout(40000) });
if (!res.ok) { console.log('sr-leads: export failed', res.status); process.exit(1); }
const carts = csv((await res.text()).replace(/^\uFEFF/, ''));
const out = [];
for (const c of carts) {
  const placed = /ORDER_PLACED/i.test(c.stage) || /paid|success/i.test(c.payment_status || '');
  const row = { ext: c.cart_id, at: c.received_at, email: c.email, phone: c.phone, total: parseFloat(c.cart_value), city: c.city, state: c.state, items: c.items, link: c.recovery_link };
  if (placed) out.push({ ...row, done: true });
  else if (c.email || c.phone) out.push(row);
}
let imported = 0, skipped = 0;
for (let i = 0; i < out.length; i += 150) {
  const r = await fetch(API + '?a=import&k=' + KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rows: out.slice(i, i + 150) }), signal: AbortSignal.timeout(60000) });
  if (!r.ok) { console.log('sr-leads: import failed', r.status); process.exit(1); }
  const j = await r.json(); imported += j.imported; skipped += j.skipped;
}
console.log(`sr-leads: ${carts.length} carts, ${out.length} with contact or placed, imported ${imported}, skipped/removed ${skipped}`);
