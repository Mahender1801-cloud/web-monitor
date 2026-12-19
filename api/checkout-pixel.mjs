// Receiver for the Shopify custom checkout pixel (shopify-checkout-pixel.js).
// POST /api/checkout-pixel  - public, CORS open (the pixel runs in a Shopify sandbox, origin "null").
// Contact details (email / phone, only if the shopper typed them) go to the PRIVATE abandoned_contacts table, never to
// abandoned_checkouts (which the public key can read). A checkout with no completed_at is an abandoned checkout.
import crypto from 'node:crypto';
import { saveContact } from '../lib/contact.mjs';
const num = v => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 && n < 1e7 ? n : null; };
const clip = (v, n) => v ? String(v).slice(0, n) : null;
const cors = res => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); };
export const config = { api: { bodyParser: false } };
const readRaw = req => new Promise((ok, no) => { const b = []; let n = 0; req.on('data', c => { n += c.length; if (n > 20000) { req.destroy(); no(new Error('too big')); } else b.push(c); }); req.on('end', () => ok(Buffer.concat(b))); req.on('error', no); });

export default async function handler(req, res) {
  cors(res); res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY: KEY } = process.env;
  if (!SUPABASE_URL || !KEY) return res.status(500).json({ error: 'missing env' });
  let p; try { p = JSON.parse((await readRaw(req)).toString('utf8')); } catch { return res.status(400).json({ error: 'bad json' }); }
  const token = String(p.token || '');
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(token)) return res.status(400).json({ error: 'bad token' });
  // numeric id derived from the token (pixel has no numeric checkout id); fits bigint
  const id = Number(BigInt('0x' + crypto.createHash('sha256').update('pix:' + token).digest('hex').slice(0, 14)));
  const items = Array.isArray(p.items) ? p.items.slice(0, 30) : [];
  const row = {
    id, token, updated_at: new Date().toISOString(),
    total_price: num(p.total), currency: clip(p.currency, 5),
    items: items.reduce((a, l) => a + (Math.min(+l.qty || 1, 99)), 0) || null,
    line_items: items.map(l => ({ name: clip(l.name, 120), sku: clip(l.sku, 40), qty: Math.min(+l.qty || 1, 99), price: num(l.price) })),
    city: clip(p.city, 60), state: clip(p.state, 40), discount_code: clip(p.discount, 40),
    rum_session: clip(p.rum_sid, 64), ga_client_id: clip(p.rum_gid, 64), landing_site: clip(p.landing, 300),
    source: 'pixel', raw: { via: 'pixel', step: clip(p.step, 40) }
  };
  if (p.completed === true) row.completed_at = new Date().toISOString();
  // keep earlier values when a later step has none (e.g. city only appears after the address step)
  Object.keys(row).forEach(k => { if (row[k] === null || row[k] === undefined) delete row[k]; });
  const r = await fetch(`${SUPABASE_URL}/rest/v1/abandoned_checkouts?on_conflict=id`, { method: 'POST',
    headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(row) });
  fetch(`${SUPABASE_URL}/rest/v1/webhook_log`, { method: 'POST', headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ endpoint: 'pixel', topic: clip(p.step, 40), outcome: r.ok ? 'saved' : 'error ' + r.status, had_sig: false, body_len: 0 }) }).catch(() => {});
  if (!r.ok) return res.status(502).json({ error: 'supabase ' + r.status });
  if (p.email || p.phone) await saveContact(SUPABASE_URL, KEY, id, p.email, p.phone);
  return res.status(200).json({ ok: true });
}
