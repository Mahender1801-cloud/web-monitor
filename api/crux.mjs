// ============================================================================
// Chrome UX Report (CrUX) History proxy.
//   GET /api/crux?origin=https://hashtageyewears.com[&formFactor=PHONE]
//
// WHY: recovering the web-vitals trend for the Supabase gap (15 Sep -> now) needs
// the CrUX History API, which requires a Google API key. We already keep that key
// server-side as PSI_KEY (see api/psi.mjs) and never hand it to the browser. This
// endpoint reuses it to return the weekly p75 history of LCP/INP/CLS/FCP/TTFB for
// the origin, so a backfill job can read real field data through the proxy with
// no key of its own.
//
// Vercel env var: PSI_KEY (or CRUX_KEY) — same value as the GitHub Actions secret.
// The key needs the "Chrome UX Report API" enabled on its Google Cloud project.
// ============================================================================
const METRICS = [
  'largest_contentful_paint',
  'interaction_to_next_paint',
  'cumulative_layout_shift',
  'first_contentful_paint',
  'experimental_time_to_first_byte',
];

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');

  let origin = (req.query.origin || '').trim();
  if (!origin) return res.status(400).json({ error: { message: 'Missing ?origin' } });
  if (!/^https?:\/\//i.test(origin)) origin = 'https://' + origin;
  try { new URL(origin); } catch { return res.status(400).json({ error: { message: 'Invalid origin' } }); }

  const ff = (req.query.formFactor || '').toUpperCase();
  const key = process.env.CRUX_KEY || process.env.PSI_KEY || '';
  if (!key) return res.status(200).json({ error: { message: 'No CrUX/PSI key configured on the server' }, keyed: false });

  const body = { origin, metrics: METRICS };
  if (ff === 'PHONE' || ff === 'DESKTOP' || ff === 'TABLET') body.formFactor = ff;

  try {
    const r = await fetch(
      'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord?key=' + encodeURIComponent(key),
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
    const j = await r.json();
    // Pass Google's own error shape through (quota / API-not-enabled / 404), never the key.
    if (j.error) return res.status(200).json({ error: { message: j.error.message, code: j.error.code }, keyed: true });
    return res.status(200).json(j);
  } catch (e) {
    return res.status(200).json({ error: { message: e.message || 'CrUX request failed' } });
  }
}
