// ============================================================================
// Public runtime config.  GET /api/config
//
// Serves the Supabase URL + anon key from Vercel env vars so they are no longer
// hard-coded in index.html (and no longer shown in a visible "Connect" dialog).
//
// HONEST SCOPE: the anon key is still delivered to the browser — it has to be,
// because the browser is what queries Supabase. Anyone can read it from the
// network tab. That is fine ONLY because Row Level Security limits what it can
// do; see SECURITY_rls_lockdown.sql. Treat this endpoint as tidiness, not as a
// secret store. Never put the service_role key here.
//
// Vercel env vars: SUPABASE_URL, SUPABASE_ANON_KEY (optional override).
//
// CURRENT PROJECT fallback below is the live free-tier Supabase. The anon key is
// the PUBLISHABLE key — public by design, and already shipped in webvitals.js on
// every store page, so it is no more exposed here than it already is. The guard
// exists because the Vercel env vars still point at the OLD deleted project
// (ijzudvwhzsnwysucyves, now NXDOMAIN); until those are updated in the Vercel
// dashboard, an env var that still names the dead ref must NOT be served.
// To move to another project later: update the two Vercel env vars, or edit the
// NEW_* constants here.
// ============================================================================

const DEAD_REF = 'ijzudvwhzsnwysucyves';   // deleted project — never serve it
const NEW_URL  = 'https://ygpyzempypxdhgoiieqz.supabase.co';
const NEW_KEY  = 'sb_publishable_dCnIrqecpf9eqaY8dDp-gA_MLCVionT';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=300');

  let url = process.env.SUPABASE_URL || NEW_URL;
  let key = process.env.SUPABASE_ANON_KEY || NEW_KEY;
  // Stale env still naming the dead project → fall back to the live one.
  if (url.includes(DEAD_REF)) { url = NEW_URL; key = NEW_KEY; }

  res.status(200).json({
    supabaseUrl: url,
    supabaseAnonKey: key,
    psiProxy: true            // the client should call /api/psi, never Google directly
  });
}
