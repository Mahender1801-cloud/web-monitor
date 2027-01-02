// A script-free copy of a storefront page, used as the background of a session replay.
// Scripts are removed so that viewing a replay never runs the store's trackers or counts as a visit.
const STORE = 'https://hashtageyewears.com';
const cache = new Map();   // path|device -> {at, html}

export function sanitize(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<noscript\b[^>]*>(?:(?!<\/noscript>)[\s\S])*?(?:facebook\.com\/tr|googletagmanager|clarity\.ms)[\s\S]*?<\/noscript>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?(?:refresh|content-security-policy)[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<head\b[^>]*>/i, m => `${m}<base href="${STORE}/"><meta name="referrer" content="no-referrer">` +
      '<style>html{scroll-behavior:auto!important;scrollbar-width:none}::-webkit-scrollbar{display:none}*{animation:none!important;transition:none!important}' +
      '.scroll-trigger,[data-aos]{opacity:1!important;transform:none!important}</style>');
}

export async function storePage(path, mobile) {
  if (!/^\/(?!\/)[^\s\\]*$/.test(path) || path.length > 600) throw new Error('bad path');
  const url = new URL(path, STORE);
  if (url.origin !== STORE) throw new Error('bad path');
  const id = path + '|' + (mobile ? 'm' : 'd'), hit = cache.get(id);
  if (hit && Date.now() - hit.at < 3600e3) return hit.html;
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: {
    'User-Agent': mobile
      ? 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    Accept: 'text/html', 'Accept-Language': 'en-IN,en;q=0.9' } });
  if (!r.ok) throw new Error('store answered ' + r.status);
  if (new URL(r.url).origin !== STORE) throw new Error('page redirects off the store');
  const html = sanitize(await r.text());
  if (cache.size > 40) cache.clear();
  cache.set(id, { at: Date.now(), html });
  return html;
}
