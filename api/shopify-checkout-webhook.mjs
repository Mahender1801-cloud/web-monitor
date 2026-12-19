// Shopify checkout receiver - POST /api/shopify-checkout-webhook?key=SECRET (same secret as orders).
// Shopify admin -> Settings -> Notifications -> Webhooks -> "Checkout creation" AND "Checkout update"
// (JSON) both point here. A checkout that never gets completed_at is an abandoned checkout.
// abandoned_checkouts (public-readable) holds NO personal data - only city + state. Email / phone, when the shopper entered
// them, go to the private abandoned_contacts table.
import crypto from 'node:crypto';
import { saveContact } from '../lib/contact.mjs';
const num = v => { const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : null; };
const clip = (v, n) => v ? String(v).slice(0, n) : null;

export function toRow(c) {
  c = c || {};
  const id = Number(String(c.id ?? '').match(/\d+/)?.[0]);
  if (!id) return null;
  const lis = Array.isArray(c.line_items) ? c.line_items : [];
  const attrs = {};
  (c.note_attributes || []).forEach(a => { if (a && a.name) attrs[a.name] = a.value; });
  const ad = c.shipping_address || c.billing_address || {};
  const disc = Array.isArray(c.discount_codes) ? c.discount_codes[0] : null;
  return {
    id,
    created_at: c.created_at || new Date().toISOString(),
    updated_at: c.updated_at || null,
    completed_at: c.completed_at || null,
    total_price: num(c.total_price),
    currency: c.currency || null,
    items: lis.reduce((a, l) => a + (+l.quantity || 0), 0) || null,
    line_items: lis.map(l => ({ name: clip(l.title || l.name, 120), sku: l.sku || null, qty: +l.quantity || 1, price: num(l.price) })),
    discount_code: disc?.code || null,
    discount_amount: num(disc?.amount ?? c.total_discounts),
    city: clip(ad.city, 60), state: clip(ad.province_code || ad.province, 40),
    source: c.source_name || c.source || null,
    landing_site: clip(String(c.landing_site || '').split('?')[0], 300),
    rum_session: attrs._rum_sid || null,
    ga_client_id: attrs._rum_gid || null,
    raw: { via: 'webhook', receivedAt: new Date().toISOString() }
  };
}

// Raw body is needed to verify Shopify's HMAC signature, so Vercel's body parser is switched off.
export const config = { api: { bodyParser: false } };
const readRaw = req => new Promise((ok, no) => { const b = []; req.on('data', c => b.push(c)); req.on('end', () => ok(Buffer.concat(b))); req.on('error', no); });

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY: KEY, ORDER_HOOK_SECRET: SECRET, SHOPIFY_WEBHOOK_SECRET: SIGN } = process.env;
  if (!SUPABASE_URL || !KEY || !(SECRET || SIGN)) return res.status(500).json({ error: 'missing env' });
  const raw = await readRaw(req);
  // Auth: Shopify's own signature (X-Shopify-Hmac-Sha256, signed with the store's signing secret),
  // or the shared ?key= used by the order webhook.
  let ok = false;
  const sig = req.headers['x-shopify-hmac-sha256'];
  if (SIGN && sig) {
    const want = crypto.createHmac('sha256', SIGN).update(raw).digest();
    const got = Buffer.from(String(sig), 'base64');
    ok = got.length === want.length && crypto.timingSafeEqual(got, want);
  }
  if (!ok && SECRET) ok = (req.query.key || req.headers['x-order-key']) === SECRET;
  const log = outcome => fetch(`${SUPABASE_URL}/rest/v1/webhook_log`, { method: 'POST',
    headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ endpoint: 'checkout', topic: req.headers['x-shopify-topic'] || null, shop: req.headers['x-shopify-shop-domain'] || null,
      outcome, had_sig: !!sig, body_len: raw.length }) }).catch(() => {});
  if (!ok) { await log('rejected'); return res.status(401).json({ error: 'bad signature or key' }); }
  let body; try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { body = {}; }
  const list = Array.isArray(body) ? body : [body || {}];
  const rows = list.map(toRow).filter(Boolean);
  if (!rows.length) return res.status(400).json({ error: 'no valid checkout id' });
  const r = await fetch(`${SUPABASE_URL}/rest/v1/abandoned_checkouts?on_conflict=id`, {
    method: 'POST',
    headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json',
               Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(rows)
  });
  if (!r.ok) return res.status(502).json({ error: 'supabase ' + r.status, detail: (await r.text()).slice(0, 200) });
  for (const c of list) {
    const id = Number(String(c?.id ?? '').match(/\d+/)?.[0]); if (!id) continue;
    const ad = c.shipping_address || c.billing_address || {};
    await saveContact(SUPABASE_URL, KEY, id, c.email, c.phone || ad.phone);
  }
  await log('saved');
  return res.status(200).json({ ok: true, upserted: rows.length });
}
