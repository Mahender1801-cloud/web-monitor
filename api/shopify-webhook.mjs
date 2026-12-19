// ============================================================================
// Shopify order receiver — Vercel serverless.  POST /api/shopify-webhook?key=SECRET
//
// The NO-APP way to get every order. Shopify's built-in webhooks
// (Settings -> Notifications -> Webhooks) let the STORE ITSELF POST every new
// order here — no custom app, no Protected-Customer-Data access, no owner
// install. The full order payload (incl. landing_site / referring_site) arrives
// because it's the merchant's own webhook, not a third-party app token.
//
// Also works as the target for a Shopify FLOW "Send HTTP request" action — both
// send order JSON; we authenticate with a shared secret in the ?key= query param.
//
// Vercel env vars needed (set in the Vercel dashboard):
//   SUPABASE_URL          https://ijzudvwhzsnwysucyves.supabase.co
//   SUPABASE_SERVICE_KEY  the service_role key (paste into Vercel only)
//   ORDER_HOOK_SECRET     any long random string; must match ?key= in the webhook URL
//
// Note: fires on NEW orders going forward (no historical backfill).
// ============================================================================

const numId = v => { const m = String(v ?? '').match(/(\d+)/); return m ? +m[1] : null; };
const num   = v => { const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : null; };
const clip  = (v, n) => v ? String(v).slice(0, n) : null;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY  = process.env.SUPABASE_SERVICE_KEY;
  const SECRET       = process.env.ORDER_HOOK_SECRET;
  if (!SUPABASE_URL || !SERVICE_KEY || !SECRET)
    return res.status(500).json({ error: 'Missing SUPABASE_URL / SUPABASE_SERVICE_KEY / ORDER_HOOK_SECRET on Vercel' });

  const key = req.query.key || req.headers['x-order-key'];
  if (key !== SECRET) return res.status(401).json({ error: 'bad key' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};

  // Single order (real Shopify webhook) OR an array of orders (CSV backfill).
  const list = Array.isArray(body) ? body : (Array.isArray(body.orders) ? body.orders : [body]);
  const rows = list.map(toRow).filter(r => r.id != null);
  if (!rows.length) return res.status(400).json({ error: 'no valid order id in payload' });

  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/shop_orders?on_conflict=id`, {
      method: 'POST',
      headers: { apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY,
                 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows)
    });
    if (!r.ok) return res.status(502).json({ error: 'supabase ' + r.status, detail: (await r.text()).slice(0, 300) });

    // Link the order to its browsing journey immediately. Waiting for the 5x/day
    // scheduled job left fresh orders showing "not linked" for hours.
    let linked = null;
    try {
      const lr = await fetch(`${SUPABASE_URL}/rest/v1/rpc/link_recent_orders`, {
        method: 'POST',
        headers: { apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY, 'Content-Type': 'application/json' },
        body: '{}'
      });
      if (lr.ok) linked = (await lr.text()).trim();
    } catch { /* linking is best-effort; the order itself is already saved */ }

    return res.status(200).json({ ok: true, upserted: rows.length, linked });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

// Map one order (REST webhook shape OR flat backfill shape) to a shop_orders row.
function toRow(o) {
  o = o || {};
  const id = numId(o.id ?? o.order_id ?? o.admin_graphql_api_id);
  const items = Array.isArray(o.line_items)
    ? o.line_items.reduce((a, li) => a + (+li.quantity || 0), 0)
    : num(o.subtotalLineItemsQuantity ?? o.items);
  // Cart stamp -> order: the collector wrote _rum_sid / _rum_gid as cart attributes,
  // which Shopify delivers on the order as note_attributes. This is what links the
  // order to the shopper's full browsing journey without relying on a pixel.
  const attrs = {};
  (o.note_attributes || o.noteAttributes || []).forEach(a => { if (a && a.name) attrs[a.name] = a.value; });

  // Agentic checkout: an AI shopping agent stamps _agentClientInfo on the cart.
  // clientId groups a repeat agent; platformUserId is the buyer behind it. Both
  // are pulled out for grouping; the whole blob is kept in raw so a later change
  // of mind about what matters does not need a re-pull that PCD would block.
  let agent = null;
  const rawAgent = attrs._agentClientInfo || attrs.agentClientInfo;
  if (rawAgent) {
    try {
      const a = typeof rawAgent === 'string' ? JSON.parse(rawAgent) : rawAgent;
      const ci = a.clientInformation || {};
      agent = { client: a.clientId || null, platform: ci.platformUserId || null, info: a };
    } catch {
      // Present but unparseable still means an agent was involved — record that
      // rather than dropping the signal because the JSON was malformed.
      agent = { client: null, platform: null, info: String(rawAgent).slice(0, 500) };
    }
  }
  return {
    id,
    order_number: o.name ?? o.order_number ?? null,
    created_at: o.created_at ?? o.createdAt ?? new Date().toISOString(),
    processed_at: o.processed_at ?? o.processedAt ?? null,
    total_price: num(o.current_total_price ?? o.total_price ?? o.totalPrice ?? o.amount),
    currency: o.currency ?? o.currencyCode ?? null,
    items: items || null,
    financial_status: (o.financial_status ?? o.displayFinancialStatus ?? '').toString().toLowerCase() || null,
    landing_site: clip((o.landing_site ?? o.landingPageUrl ?? '').split('?')[0], 300),
    referring_site: clip(o.referring_site ?? o.referrerUrl, 300),
    source_name: o.source_name ?? o.sourceName ?? null,
    rum_session: attrs._rum_sid || o.rum_session || null,
    ga_client_id: attrs._rum_gid || o.ga_client_id || null,
    is_agent: !!agent,
    agent_client: agent?.client || null,
    agent_platform: agent?.platform || null,
    raw: { via: o.__src || 'webhook', receivedAt: new Date().toISOString(),
           // what was bought (product title + sku + qty + price): lets the dashboard show the product
           // next to the journey. No names, addresses or contact details are kept.
           ...(Array.isArray(o.line_items) && o.line_items.length ? { lines: o.line_items.slice(0, 20).map(li => ({
              name: clip(li.title || li.name, 120), variant: clip(li.variant_title, 60), sku: clip(li.sku, 40),
              qty: Math.min(+li.quantity || 1, 99), price: num(li.price) })) } : {}),
           ...(agent ? { agent: agent.info } : {}) }
  };
}
