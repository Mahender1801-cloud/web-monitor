// POST /api/track  - receives (a) one device/network/location context per session and
//                    (b) sampled movement chunks. Writes to Supabase with the service key.
//
// Privacy by design: the visitor's IP is used ONLY to look up a city-level location
// (Vercel's edge adds the x-vercel-ip-* headers) and is never stored. No names, emails,
// keystrokes or typed values reach this endpoint (the browser never collects them).
//
// Body is JSON sent as text/plain (a "simple" request, so no CORS preflight and sendBeacon works):
//   {k:'ctx', sid, u, ...} -> inserts session_context (once), replies {rate, sampled}: sampled = u < current rate
//   {k:'mv',  sid, seq, path, t0, dur, n, ev} -> inserts a movement_chunks row
export const config = { api: { bodyParser: false } };

const ALLOWED = /^https?:\/\/([a-z0-9-]+\.)*(hashtageyewears\.com|myshopify\.com|vercel\.app)(:\d+)?$/i;
const clip = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
const int = v => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : null; };
const dec = (v, max = 1e6) => { const n = Number(v); return Number.isFinite(n) && Math.abs(n) < max ? n : null; };
const readRaw = req => new Promise((ok, no) => {
  const b = []; let n = 0;
  req.on('data', c => { n += c.length; if (n > 90000) { req.destroy(); no(new Error('too big')); } else b.push(c); });
  req.on('end', () => ok(Buffer.concat(b))); req.on('error', no);
});

let cfg = { at: 0, rate: 0.25 };            // 60 s in-memory cache of the sampling rate
async function rate(URL, KEY) {
  if (Date.now() - cfg.at < 60000) return cfg.rate;
  try {
    const r = await fetch(`${URL}/rest/v1/track_config?key=eq.movement&select=value`, { headers: { apikey: KEY, Authorization: 'Bearer ' + KEY }, signal: AbortSignal.timeout(4000) });
    const j = await r.json(); const v = Number(j?.[0]?.value?.rate);
    if (Number.isFinite(v)) cfg = { at: Date.now(), rate: Math.min(1, Math.max(0, v)) };
  } catch { cfg.at = Date.now() - 50000; }    // retry in 10 s, keep the last known rate
  return cfg.rate;
}
const rest = (URL, KEY, path, body, prefer) => fetch(`${URL}/rest/v1/${path}`, {
  method: 'POST', signal: AbortSignal.timeout(8000),
  headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: prefer }, body: JSON.stringify(body) });

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  const okOrigin = !origin || ALLOWED.test(origin) || origin === 'null';
  res.setHeader('Access-Control-Allow-Origin', okOrigin && origin ? origin : '*');
  res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!okOrigin) return res.status(403).json({ error: 'origin' });
  const { SUPABASE_URL: URL, SUPABASE_SERVICE_KEY: KEY } = process.env;
  if (!URL || !KEY) return res.status(500).json({ error: 'missing env' });
  let p; try { p = JSON.parse((await readRaw(req)).toString('utf8')); } catch { return res.status(400).json({ error: 'bad json' }); }
  const sid = String(p.sid || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(sid)) return res.status(400).json({ error: 'bad sid' });

  try {
    if (p.k === 'ctx') {
      const h = req.headers, dcd = s => { try { return decodeURIComponent(s); } catch { return s; } };
      const r1 = x => { const n = parseFloat(x); return Number.isFinite(n) ? Math.round(n * 10) / 10 : null; };
      const rt = await rate(URL, KEY);
      const sampled = p.nomv !== true && rt > 0 && Number(p.u) < rt;   // browser sends a uniform draw u; the server applies the CURRENT rate
      const row = {
        session_id: sid,
        country: clip(h['x-vercel-ip-country'], 4), region: clip(h['x-vercel-ip-country-region'], 20),
        city: clip(dcd(h['x-vercel-ip-city'] || ''), 60), timezone: clip(h['x-vercel-ip-timezone'], 40),
        lat: r1(h['x-vercel-ip-latitude']), lon: r1(h['x-vercel-ip-longitude']),
        net_type: clip(p.net_type, 12), downlink: dec(p.downlink, 1e5), rtt: int(p.rtt), save_data: typeof p.save_data === 'boolean' ? p.save_data : null, conn_type: clip(p.conn_type, 16),
        platform: clip(p.platform, 40), ua: clip(p.ua, 300), browser: clip(p.browser, 30), os: clip(p.os, 30), device: clip(p.device, 12),
        screen_w: int(p.screen_w), screen_h: int(p.screen_h), viewport_w: int(p.viewport_w), viewport_h: int(p.viewport_h), dpr: dec(p.dpr, 100),
        touch_points: int(p.touch_points), orientation: clip(p.orientation, 24), color_scheme: clip(p.color_scheme, 8), reduced_motion: typeof p.reduced_motion === 'boolean' ? p.reduced_motion : null,
        device_memory: dec(p.device_memory, 1000), cpu_cores: int(p.cpu_cores), languages: clip(p.languages, 80), tz_offset_min: int(p.tz_offset_min),
        first_path: clip(p.first_path, 200), referrer: clip(p.referrer, 200), movement_sampled: sampled
      };
      const r = await rest(URL, KEY, 'session_context?on_conflict=session_id', [row], 'resolution=ignore-duplicates,return=minimal');
      if (!r.ok && r.status !== 409) return res.status(502).json({ error: 'store' });
      return res.status(200).json({ rate: rt, sampled });
    }
    if (p.k === 'mv') {
      const ev = typeof p.ev === 'string' ? p.ev : JSON.stringify(p.ev || []);
      if (ev.length > 80000) return res.status(413).json({ error: 'too big' });
      const seq = int(p.seq); if (seq == null || seq < 0 || seq > 400) return res.status(400).json({ error: 'seq' });
      if ((await rate(URL, KEY)) <= 0) return res.status(204).end();   // kill switch: drop silently
      const row = { session_id: sid, seq, path: clip(p.path, 200), t0_ms: int(p.t0) || Date.now(), dur_ms: int(p.dur), n: int(p.n), ev };
      const r = await rest(URL, KEY, 'movement_chunks?on_conflict=session_id,seq', [row], 'resolution=ignore-duplicates,return=minimal');
      if (!r.ok && r.status !== 409) return res.status(502).json({ error: 'store' });
      return res.status(204).end();
    }
    return res.status(400).json({ error: 'kind' });
  } catch { return res.status(500).json({ error: 'fail' }); }
}
