// GET /api/replay?k=KEY&a=list|session|heat   -  PRIVATE read access to session recordings.
//
// The movement tables have row-level security with NO public policy, so the dashboard's public anon key can
// never read them. This endpoint is the only reader, and it demands a key:
//     KEY = first 24 hex chars of sha256('replay|' + SUPABASE_SERVICE_KEY)
// (derived, so nothing new has to be configured in Vercel; it changes if the service key is rotated).
//
//   a=list    &h=72            -> recent recorded sessions (+ device/network/city, bought?) and pages with recordings
//   a=session &sid=...         -> one session: its context and every movement chunk, in order
//   a=page    &path=/&m=1      -> script-free HTML of a store page, shown behind the replay
//   a=leads   &h=168           -> abandoned checkouts that left a phone/email (not yet bought) ; POST a=mark&id=N[&undo=1] marks contacted
//   a=heat    &path=/&h=168&dev=mobile|desktop|all
//                              -> click / attention / scroll-reach aggregates for one page, decoded server-side
//
// Event format is documented at the top of the SESSION CONTEXT + MOVEMENT RECORDER in webvitals.js.
import crypto from 'node:crypto';
import { cleanContact, saveContact } from '../lib/contact.mjs';
import { storePage } from '../lib/page.mjs';

const sb = (URL, KEY, path) => fetch(`${URL}/rest/v1/${path}`, { signal: AbortSignal.timeout(20000),
  headers: { apikey: KEY, Authorization: 'Bearer ' + KEY } }).then(async r => { if (!r.ok) throw new Error(path.split('?')[0] + ' ' + r.status); return r.json(); });
const safeId = s => /^[A-Za-z0-9_-]{8,64}$/.test(s);
const since = h => new Date(Date.now() - Math.min(Math.max(+h || 72, 1), 24 * 14) * 3600e3).toISOString();

// Walk one chunk's events, calling back with page-space coordinates. State resets at every chunk start
// (the recorder writes absolute values first in each chunk).
function walk(evs, cb) {
  let x = 0, y = 0, sy = 0, sx = 0, vw = 0, vh = 0, t = 0;
  // Recorder quirk: every chunk opens with [size][scroll = absolute]. If the first real event (index 2) is a scroll,
  // its delta repeats movement the header already holds, so it is dropped. If it is a pointer move, its delta is
  // measured from the previous chunk, so this chunk's pointer path is unreliable on its own and is not counted.
  const header = Array.isArray(evs[1]) && evs[1][0] === 1;
  const shifted = header && Array.isArray(evs[2]) && evs[2][0] === 0;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (!Array.isArray(e)) continue;
    t += e[1] || 0;
    if (header && i === 2 && e[0] === 1) continue;
    if (shifted && e[0] === 0) continue;
    switch (e[0]) {
      case 0: { const dt = e[1] || 0; x += e[2] || 0; y += e[3] || 0; cb('move', { x, y, sy, sx, vw, vh, t, dt }); break; }
      case 1: sy += e[2] || 0; sx += e[3] || 0; cb('scroll', { sy, sx, vw, vh, t }); break;
      case 2: cb('click', { x: e[2], y: e[3], sy, sx, vw, vh, t, el: e[4], route: e[5], fx: e[6], fy: e[7] }); break;
      case 4: vw = e[2] || vw; vh = e[3] || vh; break;
    }
  }
}
const parse = s => { try { const a = JSON.parse(s); return Array.isArray(a) ? a : []; } catch { return []; } };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { SUPABASE_URL: URL, SUPABASE_SERVICE_KEY: KEY } = process.env;
  if (!URL || !KEY) return res.status(500).json({ error: 'missing env' });
  const want = crypto.createHash('sha256').update('replay|' + KEY).digest('hex').slice(0, 24);
  const got = String(req.query.k || req.headers['x-replay-key'] || '');
  const ok = got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (!ok) return res.status(401).json({ error: 'key' });

  try {
    const a = req.query.a || 'list';

    if (a === 'page') {
      try { return res.status(200).json({ html: await storePage(String(req.query.path || '/'), req.query.m === '1') }); }
      catch (e) { return res.status(502).json({ error: e.message }); }
    }

    if (a === 'list') {
      const from = since(req.query.h);
      const rows = await sb(URL, KEY, `movement_chunks?select=session_id,seq,path,t0_ms,dur_ms,n&created_at=gte.${from}&order=created_at.desc&limit=12000`);
      const S = new Map(), paths = new Map();
      for (const r of rows) {
        let s = S.get(r.session_id); if (!s) S.set(r.session_id, s = { sid: r.session_id, chunks: 0, events: 0, ms: 0, t0: r.t0_ms, paths: new Set() });
        s.chunks++; s.events += r.n || 0; s.ms += r.dur_ms || 0; s.t0 = Math.min(s.t0, r.t0_ms); s.paths.add(r.path);
        const p = paths.get(r.path) || { path: r.path, chunks: 0, sessions: new Set() }; p.chunks++; p.sessions.add(r.session_id); paths.set(r.path, p);
      }
      const list = [...S.values()].sort((p, q) => q.t0 - p.t0).slice(0, 120);
      const ids = list.map(s => s.sid).filter(safeId);
      let ctx = [], ord = [];
      if (ids.length) {
        const inl = '(' + ids.join(',') + ')';
        [ctx, ord] = await Promise.all([
          sb(URL, KEY, `session_context?select=session_id,device,browser,os,city,region,country,net_type,downlink,rtt,viewport_w,viewport_h,first_path,referrer&session_id=in.${inl}`),
          sb(URL, KEY, `shop_orders?select=order_number,total_price,rum_session,inferred_session&or=(rum_session.in.${inl},inferred_session.in.${inl})&limit=200`).catch(() => [])
        ]);
      }
      const cm = new Map(ctx.map(c => [c.session_id, c]));
      const om = new Map(); ord.forEach(o => { if (o.rum_session) om.set(o.rum_session, o); if (o.inferred_session && !om.has(o.inferred_session)) om.set(o.inferred_session, o); });
      return res.status(200).json({
        sessions: list.map(s => ({ sid: s.sid, t0: s.t0, ms: s.ms, events: s.events, chunks: s.chunks, paths: [...s.paths].slice(0, 6),
          ctx: cm.get(s.sid) || null, order: om.get(s.sid) ? { n: om.get(s.sid).order_number, v: om.get(s.sid).total_price } : null })),
        paths: [...paths.values()].map(p => ({ path: p.path, chunks: p.chunks, sessions: p.sessions.size })).sort((p, q) => q.sessions - p.sessions).slice(0, 40),
        total_sessions: S.size
      });
    }

    if (a === 'session') {
      const sid = String(req.query.sid || ''); if (!safeId(sid)) return res.status(400).json({ error: 'sid' });
      const [ctx, chunks] = await Promise.all([
        sb(URL, KEY, `session_context?session_id=eq.${sid}&select=*&limit=1`),
        sb(URL, KEY, `movement_chunks?session_id=eq.${sid}&select=seq,path,t0_ms,dur_ms,n,ev&order=seq.asc&limit=400`)
      ]);
      return res.status(200).json({ ctx: ctx[0] || null, chunks: chunks.map(c => ({ seq: c.seq, path: c.path, t0: c.t0_ms, dur: c.dur_ms, ev: parse(c.ev) })) });
    }

    if (a === 'heat') {
      const path = String(req.query.path || '/').slice(0, 200);
      const dev = req.query.dev === 'desktop' || req.query.dev === 'mobile' ? req.query.dev : 'all';
      const rows = await sb(URL, KEY, `movement_chunks?path=eq.${encodeURIComponent(path)}&created_at=gte.${since(req.query.h || 168)}&select=session_id,ev&limit=4000`);
      let allow = null;
      if (dev !== 'all') {   // restrict to one device class using the session context
        const ids = [...new Set(rows.map(r => r.session_id))].filter(safeId);
        allow = new Set();
        for (let i = 0; i < ids.length; i += 150) {
          const part = ids.slice(i, i + 150);
          (await sb(URL, KEY, `session_context?select=session_id&device=eq.${dev}&session_id=in.(${part.join(',')})`)).forEach(c => allow.add(c.session_id));
        }
      }
      const XB = 40, YB = 40, clicks = {}, dwell = {}, reach = new Map(), tops = new Map();
      let nClicks = 0, vwSum = 0, vwN = 0, maxY = 0; const sess = new Set(), anchors = [];
      for (const r of rows) {
        if (allow && !allow.has(r.session_id)) continue;
        sess.add(r.session_id);
        let deepest = reach.get(r.session_id) || 0;
        walk(parse(r.ev), (k, o) => {
          if (!o.vw) return;
          vwSum += o.vw; vwN++;
          deepest = Math.max(deepest, o.sy + (o.vh || 0));
          if (k === 'click') {
            const xb = Math.min(XB - 1, Math.max(0, Math.floor(o.x / o.vw * XB))), yb = Math.max(0, Math.floor((o.y + o.sy) / YB));
            const key = xb + ',' + yb; clicks[key] = (clicks[key] || 0) + 1; nClicks++; maxY = Math.max(maxY, (yb + 1) * YB);
            const el = String(o.el || '').slice(0, 70); if (el) tops.set(el, (tops.get(el) || 0) + 1);
            if (typeof o.route === 'string' && anchors.length < 3000) anchors.push([o.route.slice(0, 420), +o.fx || 0, +o.fy || 0, Math.round(o.y + o.sy)]);
          } else if (k === 'move') {
            const w = Math.min(o.dt, 400); if (w <= 0) return;
            const xb = Math.min(XB - 1, Math.max(0, Math.floor(o.x / o.vw * XB))), yb = Math.max(0, Math.floor((o.y + o.sy) / YB));
            const key = xb + ',' + yb; dwell[key] = (dwell[key] || 0) + w; maxY = Math.max(maxY, (yb + 1) * YB);
          }
        });
        reach.set(r.session_id, deepest);
      }
      const depths = [...reach.values()]; const BUCKET = 200, top = Math.max(...depths, 0);
      const curve = []; for (let d = 0; d <= Math.min(top, 30000); d += BUCKET) curve.push([d, depths.filter(v => v >= d).length]);
      return res.status(200).json({ path, dev, sessions: sess.size, clicks: nClicks, xb: XB, yb: YB, avg_vw: vwN ? Math.round(vwSum / vwN) : null, max_y: Math.max(maxY, top),
        click_bins: clicks, anchors, dwell_bins: dwell, reach: curve, top_elements: [...tops.entries()].sort((p, q) => q[1] - p[1]).slice(0, 15) });
    }
    if (a === 'leads') {   // abandoned checkouts that left an email / phone (private table)
      const from = since(req.query.h || 168);
      const ab = await sb(URL, KEY, `abandoned_checkouts?select=id,created_at,updated_at,total_price,items,line_items,discount_code,city,state,rum_session,raw&completed_at=is.null&created_at=gte.${from}&order=created_at.desc&limit=600`);
      const ids = ab.map(x => x.id);
      let cons = [];
      for (let i = 0; i < ids.length; i += 120) cons = cons.concat(await sb(URL, KEY, `abandoned_contacts?select=checkout_id,email,phone,link,contacted_at&checkout_id=in.(${ids.slice(i, i + 120).join(',')})`));
      const cm = new Map(cons.map(c => [String(c.checkout_id), c]));
      const sess = [...new Set(ab.filter(x => cm.has(String(x.id)) && x.rum_session && safeId(x.rum_session)).map(x => x.rum_session))];
      const bought = new Set();
      for (let i = 0; i < sess.length; i += 100) { const part = '(' + sess.slice(i, i + 100).join(',') + ')';
        (await sb(URL, KEY, `shop_orders?select=rum_session,inferred_session&or=(rum_session.in.${part},inferred_session.in.${part})&limit=300`).catch(() => [])).forEach(o => { bought.add(o.rum_session); bought.add(o.inferred_session); }); }
      const leads = ab.filter(x => cm.has(String(x.id)) && !bought.has(x.rum_session)).map(x => { const c = cm.get(String(x.id));
        return { id: x.id, at: x.created_at, upd: x.updated_at, total: x.total_price, items: x.line_items || [], code: x.discount_code, city: x.city, state: x.state,
                 step: x.raw && x.raw.step, email: c.email, phone: c.phone, link: c.link, contacted: c.contacted_at }; });
      return res.status(200).json({ leads, abandoned: ab.length, with_contact: cm.size, already_bought: cm.size - leads.length });
    }
    if (a === 'import' && req.method === 'POST') {   // rows parsed from an exported abandoned-cart CSV (Shopify / Shiprocket)
      const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.slice(0, 400) : [];
      const H = { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' };
      let ok = 0, skipped = 0; const oldest = Date.now() - 45 * 864e5;
      for (const r of rows) {
        const c = cleanContact(r.email, r.phone), t = Date.parse(r.at);
        if ((!c.email && !c.phone && !r.done) || !Number.isFinite(t) || t < oldest || t > Date.now() + 864e5) { skipped++; continue; }
        const id = Number(BigInt('0x' + crypto.createHash('sha256').update(r.ext ? 'imp:' + r.ext : 'imp:|' + (c.phone || c.email) + '|' + new Date(t).toISOString().slice(0, 16)).digest('hex').slice(0, 14)));
        if (r.done) {   // this cart was later bought: take it out of the follow-up list
          await fetch(`${URL}/rest/v1/abandoned_checkouts?id=eq.${id}`, { method: 'PATCH', headers: { ...H, Prefer: 'return=minimal' }, body: JSON.stringify({ completed_at: new Date().toISOString() }) }).catch(() => {});
          await fetch(`${URL}/rest/v1/abandoned_contacts?checkout_id=eq.${id}`, { method: 'DELETE', headers: H }).catch(() => {}); skipped++; continue; }
        const name = r.items ? String(r.items).slice(0, 200) : null;
        const total = Number.isFinite(+r.total) && +r.total >= 0 && +r.total < 1e7 ? +r.total : null;
        const row = { id, created_at: new Date(t).toISOString(), updated_at: new Date().toISOString(), total_price: total, currency: 'INR',
          items: name ? 1 : null, line_items: name ? [{ name, qty: 1, price: null }] : [],
          city: r.city ? String(r.city).slice(0, 60) : null, state: r.state ? String(r.state).slice(0, 40) : null, source: 'import', raw: { via: 'import' } };
        Object.keys(row).forEach(k => { if (row[k] === null) delete row[k]; });
        const w = await fetch(`${URL}/rest/v1/abandoned_checkouts?on_conflict=id`, { method: 'POST', signal: AbortSignal.timeout(8000), headers: { ...H, Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([row]) }).catch(() => null);
        if (w && w.ok && await saveContact(URL, KEY, id, c.email, c.phone, r.link)) ok++; else skipped++;
      }
      return res.status(200).json({ imported: ok, skipped });
    }
    if (a === 'mark' && req.method === 'POST') {
      const id = String(req.query.id || ''); if (!/^\d{1,19}$/.test(id)) return res.status(400).json({ error: 'id' });
      const r = await fetch(`${URL}/rest/v1/abandoned_contacts?checkout_id=eq.${id}`, { method: 'PATCH', signal: AbortSignal.timeout(8000),
        headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ contacted_at: req.query.undo ? null : new Date().toISOString() }) });
      return res.status(r.ok ? 200 : 502).json({ ok: r.ok });
    }
    return res.status(400).json({ error: 'a' });
  } catch (e) { return res.status(502).json({ error: String(e.message || e).slice(0, 120) }); }
}
