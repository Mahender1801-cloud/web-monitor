// PERF: web-vitals is loaded OUT-OF-BAND (dynamic import at the bottom), never
// with a top-level `import`. A top-level import makes the whole module wait for
// that third-party download before ANY of this code runs — a slow unpkg response
// would then sit on the page's critical path. Lazy-loading keeps the beacon's
// up-front cost near zero; metrics still register when the library arrives
// (PerformanceObserver buffers LCP/FCP, so nothing is missed).

const SUPABASE_URL      = 'https://ygpyzempypxdhgoiieqz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_dCnIrqecpf9eqaY8dDp-gA_MLCVionT';
const ENDPOINT      = SUPABASE_URL + '/rest/v1/rum_events';
const FUNNEL_ENDPOINT = SUPABASE_URL + '/rest/v1/funnel_events';

// ---------------------------------------------------------------------------
// Parallel run. Set this to the Docker endpoint and every beacon is sent to
// both, so the two databases can be compared on the same live traffic before
// anything is switched over. Empty means off, and off costs nothing: mirror()
// returns on the first line and no second request is ever made.
//
// The copy goes to a shadow schema, never to the archive tables — the archive
// is filled by db_sync.mjs from Supabase, and letting the browser write there
// too would store every page view twice and collide on ids.
//
// It is never awaited and its failures are swallowed. If Docker is down, or the
// tunnel has changed hostname, the shopper's page must not notice and the
// Supabase write must still happen. That is why the mirror is issued after the
// real send, not before it.
const SHADOW_URL = '';   // e.g. 'https://something.trycloudflare.com'

function mirror(table, body) {
  if (!SHADOW_URL) return;
  try {
    fetch(SHADOW_URL + '/' + table, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        'Content-Profile': 'shadow',
        'Prefer': 'return=minimal'
      },
      // Wrapped, because the shadow tables store the payload whole as jsonb.
      // Typed columns there would need guesses, and a guess that rejected a
      // field would look like Docker losing data when it was the schema at fault.
      body: JSON.stringify({ payload: JSON.parse(body) })
    }).catch(() => {});
  } catch {}
}

const ua = navigator.userAgent;
const round = n => (typeof n === 'number' ? Math.round(n) : null);
// One id per browser tab visit, reused across pages in the same visit (sessionStorage),
// so a whole browsing journey shares one session_id — that's what links pages together
// AND links the eventual order back to this journey (see stampCart()).
const sessionId = (() => {
  try { let s = sessionStorage.getItem('_rum_sid'); if (!s) { s = (crypto.randomUUID && crypto.randomUUID()) || (Date.now() + '-' + Math.random()); sessionStorage.setItem('_rum_sid', s); } return s; }
  catch { return (crypto.randomUUID && crypto.randomUUID()) || (Date.now() + '-' + Math.random()); }
})();

// marketing attribution + device context (needs the extra columns from apply_all.sql)
const qp = new URLSearchParams(location.search);
const utm = k => qp.get('utm_' + k) || null;
// Ad click-ids: present on the landing URL whenever a Meta/Google ad (or a link
// routed through their redirectors) was clicked — a stronger paid-traffic signal
// than UTM tags, which advertisers often forget to add. (needs traffic_and_funnel_fix.sql)
const gclid = qp.get('gclid') || null;
const fbclid = qp.get('fbclid') || null;
const screenSize = (screen && screen.width) ? (screen.width + 'x' + screen.height) : null;
const lang = navigator.language || null;

// Google Analytics link (needs the ga_* columns from ga_fix.sql).
const cookie = n => { const mm = document.cookie.match('(^|;)\\s*' + n + '\\s*=\\s*([^;]+)'); return mm ? mm.pop() : ''; };
const gaClientId = (cookie('_ga').split('.').slice(-2).join('.')) || null;
const gaSessionId = (cookie('_ga_NG5J2LV3F5').split('.')[2]) || null;

const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera'
  : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox'
  : /Safari\//.test(ua) ? 'Safari' : 'Other';
const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android'
  : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS'
  : /Linux/.test(ua) ? 'Linux' : 'Other';

const m = {};                 // collected metrics keyed by name
let sent = false;

// ---- Time on page: accumulate only VISIBLE time ----------------------------
let engagedMs = 0;
let visStart = (document.visibilityState === 'visible') ? performance.now() : null;
let interacted = false;
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (visStart !== null) { engagedMs += performance.now() - visStart; visStart = null; }
  } else if (visStart === null) { visStart = performance.now(); }
});
['click', 'keydown', 'scroll'].forEach(e =>
  addEventListener(e, () => { interacted = true; }, { once: true, passive: true }));
function timeOnPage() { return Math.round(engagedMs + (visStart !== null ? performance.now() - visStart : 0)); }

// ============================================================================
// CART STAMP — write our session id (and GA id) into the Shopify cart, so when
// this shopper checks out, the ORDER carries the id. That's what lets us link
// EVERY order back to its full page-by-page journey server-side (via the webhook),
// even when the consent-gated checkout pixel never fires. Runs once per visit.
// ============================================================================
function stampCart() {
  try {
    fetch('/cart/update.js', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attributes: { _rum_sid: sessionId, _rum_gid: gaClientId || '' } })
    }).catch(() => {});
  } catch {}
}
// Stamp ONCE per visit as a baseline, then again at every purchase-intent moment
// (add to cart / open cart / checkout / Buy now) — that is when a cart actually
// exists, which is when the attribute sticks. Stamping on literally every page
// view cost ~12k extra Shopify cart writes a day and bought almost nothing:
// measured over a full day it produced 5 exact links while checkout-intent
// inference produced 14.
function stampOnce() {
  try {
    if (sessionStorage.getItem('_rum_stamped')) return;
    sessionStorage.setItem('_rum_stamped', '1');
  } catch {}
  stampCart();
}
// Run the baseline stamp when the browser is idle so it never competes with the
// page's own critical work.
(window.requestIdleCallback || (f => setTimeout(f, 1500)))(stampOnce);

// ============================================================================
// FUNNEL EVENTS — a light beacon for the steps that aren't page views
// (add_to_cart, checkout intent). Page-view steps (product viewed, cart viewed)
// already come from rum_events paths. Stored in funnel_events (see SQL).
// ============================================================================
function sendEvent(type) {
  try {
    const body = JSON.stringify({ session_id: sessionId, event_type: type, path: location.pathname,
                                  ga_client_id: gaClientId, referrer: document.referrer || '' });
    fetch(FUNNEL_ENDPOINT, {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY,
                 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Prefer': 'return=minimal' },
      body
    }).catch(() => {});
    mirror('funnel_events', body);
  } catch {}
}

// Detect add-to-cart on AJAX themes by watching calls to /cart/add(.js).
const _fetch = window.fetch;
window.fetch = function (...args) {
  try {
    const u = (args[0] && args[0].url) || args[0] || '';
    if (/\/cart\/add(\.js)?/.test(String(u))) { sendEvent('add_to_cart'); stampCart(); }
  } catch {}
  return _fetch.apply(this, args);
};
const _open = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (method, url) {
  try { if (/\/cart\/add(\.js)?/.test(String(url))) this.addEventListener('load', () => { sendEvent('add_to_cart'); stampCart(); }); } catch {}
  return _open.apply(this, arguments);
};
// Non-AJAX add-to-cart forms + the cart form's checkout submit.
// CAPTURE phase everywhere below: drawer-cart themes routinely call
// stopPropagation() on their own buttons, so a bubble-phase listener on window
// never sees the click. That is why checkout_click stayed at 0 while orders were
// clearly being placed. Capture runs before any handler can stop the event.
addEventListener('submit', (e) => {
  try {
    const f = e.target; if (!f) return;
    const action = f.action || '';
    if (/\/cart\/add/.test(action)) { sendEvent('add_to_cart'); stampCart(); return; }
    // Shopify's cart form posts to /cart with a <button name="checkout"> submitter
    const sub = e.submitter;
    if (/\/cart(\?|$|\/)/.test(action) &&
        ((sub && (sub.name === 'checkout' || /checkout/i.test(sub.value || ''))) || f.querySelector('[name="checkout"]'))) {
      sendEvent('checkout_click'); stampCart();
    }
  } catch {}
}, { capture: true, passive: true });

// Checkout click: native Shopify checkout controls PLUS accelerated / third-party
// buttons (Shop Pay, Shiprocket, etc. don't use Shopify's own markup, so
// name/href/value selectors alone miss them — match on class/onclick too).
const CHECKOUT_SEL = '[name="checkout"],[href*="/checkout"],button[value="Checkout"],'
  + '[class*="checkout" i],[class*="buy-now" i],[onclick*="checkout" i],[onclick*="buyCart" i],'
  + '.shopify-payment-button__button,[data-shopify="payment-button"]';
function isCheckoutTarget(t) {
  try {
    if (!t) return false;
    if (t.closest && t.closest(CHECKOUT_SEL)) return true;
    // last resort: a button whose visible label reads like a checkout action
    const el = t.closest && t.closest('button,a,input');
    return !!el && /check\s*out|buy it now|buy now|place order/i.test((el.textContent || el.value || '').trim());
  } catch { return false; }
}
const BUYNOW_SEL = '.shopify-payment-button__button,[data-shopify="payment-button"],'
  + '[class*="buy-now" i],[class*="buy_now" i],[id*="buy-now" i],[data-testid*="Checkout-button" i]';
addEventListener('click', (e) => {
  try {
    const t = e.target;
    if (!t || !t.closest) return;
    // Buy-now bypasses the cart, so report it separately — it is the strongest
    // possible signal for an order that will carry no cart attribute.
    if (t.closest(BUYNOW_SEL)) { sendEvent('buy_now'); stampCart(); return; }
    if (isCheckoutTarget(t)) { sendEvent('checkout_click'); stampCart(); }
  } catch {}
}, { capture: true, passive: true });

// Cart-viewed intent: on drawer-cart themes there is no /cart page navigation to
// track, so treat opening the cart (icon/drawer toggle) as "reached cart".
addEventListener('click', (e) => {
  try {
    const t = e.target;
    if (t.closest && t.closest('a[href="/cart"],[href^="/cart"],[class*="cart-icon" i],[class*="cart-toggle" i],[data-cart-drawer],[aria-controls*="cart" i]'))
      sendEvent('view_cart');
  } catch {}
}, { capture: true, passive: true });

// ============================================================================
// HEALTH SIGNALS — what Web Vitals cannot see.
//   js_error    a broken script; the page can look fast and still not work
//   rage_click  same spot clicked 3+ times in 1s — the user tried, nothing happened
//   dead_click  a click on something that produced no DOM change at all
//   rapid_back  left within 2s of arriving — usually a broken or wrong page
// These are leading indicators: they move before conversion does.
// ============================================================================
const HEALTH_ENDPOINT = SUPABASE_URL + '/rest/v1/health_events';
let healthSent = 0;

// One row per distinct problem per visit, not one per time it fires.
//
// The per-page cap of 25 below was not enough on its own. Third-party apps throw
// the same handful of errors on every page a shopper opens, so the store logged
// 867,000 js_errors against ~300,000 pageviews — 229,000 of them the single line
// "unhandled promise: Failed to fetch". That filled the database without adding
// anything: knowing a wishlist app broke on 80,000 pageviews and knowing it
// broke for 6,000 shoppers lead to exactly the same fix.
//
// Signatures live in sessionStorage so they survive navigation within a visit,
// which is where the repetition came from. It is capped and wrapped because
// private-mode Safari throws on sessionStorage, and a crash here would take the
// beacon down with it.
const HEALTH_SEEN_KEY = '_hs_seen';
let healthSeen = new Set();
try { healthSeen = new Set(JSON.parse(sessionStorage.getItem(HEALTH_SEEN_KEY) || '[]')); } catch {}

function healthIsNew(sig) {
  if (healthSeen.has(sig)) return false;
  healthSeen.add(sig);
  if (healthSeen.size > 40) return true;    // stop growing the key on a hostile page
  try { sessionStorage.setItem(HEALTH_SEEN_KEY, JSON.stringify([...healthSeen])); } catch {}
  return true;
}

function sendHealth(kind, detail, extra) {
  if (healthSent > 25) return;              // never let a broken page flood the DB
  // Collapse on the shape of the problem, not its full text: URLs carry cache
  // busters and ids that would make every occurrence look distinct.
  if (!healthIsNew(kind + '|' + String(detail || '').replace(/[?#].*$/, '').slice(0, 80))) return;
  healthSent++;
  try {
    const body = JSON.stringify(Object.assign({
      session_id: sessionId, kind, path: location.pathname,
      detail: String(detail || '').slice(0, 300),
      browser, os, device: /Mobi/i.test(ua) ? 'mobile' : 'desktop'
    }, extra || {}));
    fetch(HEALTH_ENDPOINT, {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY,
                 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Prefer': 'return=minimal' },
      body
    }).catch(() => {});
    mirror('health_events', body);
  } catch {}
}

addEventListener('error', (e) => {
  // Resource errors (a dead image/script) surface as an event on the element.
  if (e.target && e.target !== window && (e.target.src || e.target.href)) {
    sendHealth('js_error', 'failed to load: ' + (e.target.src || e.target.href),
               { source: (e.target.src || e.target.href || '').slice(0, 300) });
    return;
  }
  sendHealth('js_error', e.message, { source: (e.filename || '').slice(0, 300), line: e.lineno || null });
}, true);
addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  sendHealth('js_error', 'unhandled promise: ' + (r && (r.message || r)) );
});

// rage + dead clicks
let lastSel = '', lastAt = 0, hits = 0, deadChecks = 0;
const selOf = el => { try {
  if (!el || !el.tagName) return '';
  return el.tagName.toLowerCase()
    + (el.id ? '#' + el.id : '')
    + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0,2).join('.') : '');
} catch { return ''; } };
addEventListener('click', (e) => {
  try {
    const sel = selOf(e.target), now = Date.now();
    if (sel && sel === lastSel && now - lastAt < 1000) {
      if (++hits === 3) sendHealth('rage_click', sel);
    } else { hits = 1; }
    lastSel = sel; lastAt = now;

    // Dead click: nothing changed within 400ms of clicking something clickable.
    // Deliberately cheap — the first version observed document.body with
    // subtree+attributes on EVERY click, which on a page this busy means the
    // observer fires constantly and the collector itself becomes a cost. We now
    // watch childList only, skip attribute churn entirely, disconnect on the first
    // mutation, and sample so at most a few clicks per visit are ever measured.
    if (deadChecks >= 3) return;
    if (!e.target.closest('a,button,input,select,textarea,[role="button"],[onclick]')) return;
    deadChecks++;
    const urlBefore = location.href;
    let changed = false;
    const mo = new MutationObserver(() => { changed = true; mo.disconnect(); });
    mo.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => {
      mo.disconnect();
      // a navigation is not a dead click
      if (!changed && location.href === urlBefore) sendHealth('dead_click', sel);
    }, 400);
  } catch {}
}, { capture: true, passive: true });

// rapid back — arrived and left almost immediately
addEventListener('pagehide', () => {
  if (timeOnPage() < 2000 && !interacted) sendHealth('rapid_back', 'left in ' + timeOnPage() + 'ms');
});

function record(metric) {
  const a = metric.attribution || {};
  const e = { value: round(metric.value), rating: metric.rating };
  if (metric.name === 'LCP')  e.element = a.element || '';
  if (metric.name === 'CLS')  e.element = a.largestShiftTarget || '';
  if (metric.name === 'INP') { e.target = a.interactionTarget || ''; e.type = a.interactionType || ''; }
  if (metric.name === 'TTFB') {
    e.waiting = round(a.waitingDuration);
    e.dns     = round(a.dnsDuration);
    e.connect = round(a.connectionDuration);
    e.request = round(a.requestDuration);
  }
  m[metric.name] = e;
}

function payload() {
  const c = navigator.connection || {};
  return {
    session_id: sessionId,
    url: location.href,
    path: location.pathname,
    referrer: document.referrer || '',
    device: /Mobi/i.test(ua) ? 'mobile' : 'desktop',
    os, browser,
    viewport: innerWidth + 'x' + innerHeight,
    connection: c.effectiveType || 'unknown',
    save_data: c.saveData ?? null,
    device_memory: navigator.deviceMemory ?? null,
    cpu_cores: navigator.hardwareConcurrency ?? null,
    nav_type: (performance.getEntriesByType('navigation')[0] || {}).type || '',
    lcp: m.LCP?.value ?? null,  lcp_rating: m.LCP?.rating ?? null,  lcp_element: m.LCP?.element ?? null,
    cls: m.CLS?.value ?? null,  cls_rating: m.CLS?.rating ?? null,  cls_element: m.CLS?.element ?? null,
    inp: m.INP?.value ?? null,  inp_rating: m.INP?.rating ?? null,  inp_target: m.INP?.target ?? null, inp_type: m.INP?.type ?? null,
    fcp: m.FCP?.value ?? null,  fcp_rating: m.FCP?.rating ?? null,
    ttfb: m.TTFB?.value ?? null, ttfb_rating: m.TTFB?.rating ?? null,
    ttfb_waiting: m.TTFB?.waiting ?? null, ttfb_dns: m.TTFB?.dns ?? null,
    ttfb_connect: m.TTFB?.connect ?? null, ttfb_request: m.TTFB?.request ?? null,
    utm_source: utm('source'), utm_medium: utm('medium'), utm_campaign: utm('campaign'),
    gclid, fbclid,
    screen: screenSize, lang,
    ga_client_id: gaClientId, ga_session_id: gaSessionId,
    time_on_page: timeOnPage(),
    is_bounce: (timeOnPage() < 5000 && !interacted),
    raw: { metrics: m, ua, utm_term: utm('term'), utm_content: utm('content'), title: document.title, pixelRatio: devicePixelRatio || null }
  };
}

function flush() {
  if (sent) return;
  sent = true;
  const body = JSON.stringify(payload());
  fetch(ENDPOINT, {
    method: 'POST',
    keepalive: true,
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
      'Prefer': 'return=minimal'
    },
    body
  }).catch(() => {});
  mirror('rum_events', body);
}

addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
addEventListener('pagehide', flush);
setTimeout(flush, 600000);   // 10 min long-stop

// PERF: load web-vitals OUT-OF-BAND so the third-party CDN never blocks the page
// or the rest of this beacon; metrics register when it arrives (LCP/FCP buffered).
import('https://unpkg.com/web-vitals@4.2.4/dist/web-vitals.attribution.js?module')
  .then(({ onLCP, onCLS, onINP, onFCP, onTTFB }) => {
    onLCP(record); onCLS(record); onINP(record); onFCP(record); onTTFB(record);
  })
  .catch(() => {});   // vitals unavailable this visit; funnel/health/journey still recorded


// ============================================================================
// SESSION CONTEXT + MOVEMENT RECORDER
//
// 1) Once per session: device, browser, network and (server-side, city level) location go to
//    /api/track -> session_context. The visitor's IP is used only for the city lookup and is never stored.
// 2) For a SAMPLED share of sessions (the server picks the rate from track_config and lowers it
//    automatically as the free database fills): pointer / touch movement at millisecond resolution
//    (coalesced hardware events), scroll, taps and clicks, hovered controls, pinch-zoom, orientation,
//    network changes, tab visibility. Stored in compact chunks -> movement_chunks.
//
// What is NEVER recorded: keystrokes, typed values, input contents, form field names, element text,
// the checkout (it runs inside Shiprocket's own window). Skipped when the browser sends Do-Not-Track /
// Global Privacy Control and in the Shopify theme editor. Everything is wrapped in try/catch so a bug
// here can never affect the store, and it starts only after the page has gone idle.
//
// Event format, one JSON array per chunk, every event = [type, dt_ms, ...args], dt relative to the
// previous event (first one relative to the chunk's t0_ms):
//   0 move   [0,dt,dx,dy]            pointer position, delta vs previous move (first = absolute), CSS px
//   1 scroll [1,dt,dy,dx]            delta vs previous scroll (first = absolute scrollY, scrollX)
//   2 click  [2,dt,x,y,"tag#id.cls",route,fx,fy] absolute; route + fx,fy (0-1000) = spot inside the tapped element
//   3 button [3,dt,0|1|2,x,y,ptype]  0 down, 1 up, 2 cancel; ptype 0 mouse, 1 touch, 2 pen
//   4 size   [4,dt,w,h]              viewport (also emitted at the start of every chunk)
//   5 hover  [5,dt,"tag#id.cls"]     mouse hovering an interactive element
//   6 state  [6,dt,0|1|2,"desc"]     0 tab hidden, 1 visible, 2 focus entered a form control (no value)
//   7 net    [7,dt,type,downlink,rtt]
//   9 zoom   [9,dt,scale*100,left,top]  visual viewport (pinch zoom)
// ============================================================================
(function trackContextAndMovement() {
  try {
    const TRACK_URL = 'https://web-monitor-weld.vercel.app/api/track';
    if (window.Shopify && window.Shopify.designMode) return;
    const ss = { get: k => { try { return sessionStorage.getItem(k); } catch { return null; } },
                 set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} } };
    const NOMV = navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl === true;
    const MAX_EVENTS = 15000, MAX_REC_MS = 300000, CHUNK_EVENTS = 400, CHUNK_MS = 4000;

    const send = obj => {
      const body = JSON.stringify(obj);
      try { if (navigator.sendBeacon && navigator.sendBeacon(TRACK_URL, new Blob([body], { type: 'text/plain' }))) return; } catch {}
      try { fetch(TRACK_URL, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'text/plain' }, body }).catch(() => {}); } catch {}
    };
    const mq = q => { try { return matchMedia(q).matches; } catch { return null; } };
    const netInfo = () => { const c = navigator.connection || {}; return { net_type: c.effectiveType || null, downlink: c.downlink ?? null, rtt: c.rtt ?? null, save_data: c.saveData ?? null, conn_type: c.type || null }; };

    function sendContext() {
      const body = Object.assign({
        k: 'ctx', sid: sessionId, u: Math.random(), nomv: NOMV,
        platform: (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || null, ua,
        browser, os, device: /Mobi/i.test(ua) ? 'mobile' : 'desktop',
        screen_w: screen.width, screen_h: screen.height, viewport_w: innerWidth, viewport_h: innerHeight, dpr: devicePixelRatio || 1,
        touch_points: navigator.maxTouchPoints || 0, orientation: (screen.orientation && screen.orientation.type) || null,
        color_scheme: mq('(prefers-color-scheme: dark)') ? 'dark' : 'light', reduced_motion: mq('(prefers-reduced-motion: reduce)'),
        device_memory: navigator.deviceMemory ?? null, cpu_cores: navigator.hardwareConcurrency ?? null,
        languages: (navigator.languages || [navigator.language]).join(','), tz_offset_min: -new Date().getTimezoneOffset(),
        first_path: location.pathname, referrer: document.referrer || null
      }, netInfo());
      fetch(TRACK_URL, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) })
        .then(r => r.ok ? r.json() : Promise.reject())
        .then(j => { ss.set('_ctx_sent', '1'); ss.set('_mv', j && j.sampled ? '1' : '0'); if (j && j.sampled) startRecording(); })
        .catch(() => {});
    }

    function startRecording() {
      if (NOMV || window.__mvOn) return; window.__mvOn = true;
      let evTotal = +ss.get('_mv_n') || 0, recMs = +ss.get('_mv_ms') || 0, seq = +ss.get('_mv_seq') || 0;
      if (evTotal >= MAX_EVENTS || recMs >= MAX_REC_MS) return;
      const started = performance.now(), recMs0 = recMs;
      const epoch = t => Math.round(performance.timeOrigin + t);
      let stopped = false, buf = [], lastR = 0, chunkT0 = 0, chunkStartT = 0, mx = 0, my = 0, sy = 0, sx = 0, lastHover = '', lastHoverT = 0, lastZoomT = 0;
      const desc = el => {
        if (!el || !el.tagName) return '';
        let s = el.tagName.toLowerCase();
        if (s === 'input') s += '[' + String(el.type || 'text').slice(0, 12) + ']';
        else { if (el.id) s += '#' + String(el.id).slice(0, 30); const c = ((el.getAttribute && el.getAttribute('class')) || '').trim().split(/\s+/).filter(Boolean).slice(0, 2); if (c.length) s += '.' + c.join('.'); }
        return s.slice(0, 70);
      };
      const stamp = t => {                         // integer ms, drift-free
        const tr = Math.round(t);
        if (!buf.length) { chunkT0 = epoch(tr); chunkStartT = tr; lastR = tr; mx = 0; my = 0; sy = 0; sx = 0; buf.push([4, 0, innerWidth, innerHeight]); buf.push([1, 0, Math.round(scrollY), Math.round(scrollX)]); sy = Math.round(scrollY); sx = Math.round(scrollX); }
        const dt = tr - lastR; lastR = tr; return dt < 0 ? 0 : dt;
      };
      const push = (t, type, ...a) => { if (stopped || evTotal >= MAX_EVENTS) return; buf.push([type, stamp(t), ...a]); evTotal++; if (buf.length >= CHUNK_EVENTS) flushChunk(); };
      function flushChunk() {
        if (buf.length <= 2) { buf = []; return; }            // only the self-describing header, nothing happened
        const n = buf.length, dur = lastR - chunkStartT;
        recMs = recMs0 + Math.round(performance.now() - started);
        send({ k: 'mv', sid: sessionId, seq: seq++, path: location.pathname, t0: chunkT0, dur, n, ev: JSON.stringify(buf) });
        ss.set('_mv_seq', String(seq)); ss.set('_mv_n', String(evTotal)); ss.set('_mv_ms', String(recMs));
        buf = [];
        if (evTotal >= MAX_EVENTS || recMs >= MAX_REC_MS) stop();
      }
      const opts = { passive: true, capture: true };
      const onMove = e => {
        if (!e.isPrimary) return;
        const list = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
        const evs = list.length ? list : [e];
        for (const c of evs) { const x = Math.round(c.clientX), y = Math.round(c.clientY); push(c.timeStamp, 0, x - mx, y - my); mx = x; my = y; }
      };
      const ptype = e => e.pointerType === 'touch' ? 1 : e.pointerType === 'pen' ? 2 : 0;
      const onBtn = k => e => { if (e.isPrimary) push(e.timeStamp, 3, k, Math.round(e.clientX), Math.round(e.clientY), ptype(e)); };
      const onScroll = e => { const y = Math.round(scrollY), x = Math.round(scrollX); if (y === sy && x === sx) return; push(e.timeStamp, 1, y - sy, x - sx); sy = y; sx = x; };
      /*anchor-start*/
      // Where exactly a tap landed, so the dashboard can put it on the same element even when the page is laid out
      // differently: the route to the element (tags, classes, link address - never text) and the spot inside it (0-1000).
      const segOf = el => {
        const cls = ((el.getAttribute('class')) || '').trim().split(/\s+/)
          .filter(c => c && !/^(is-|has-|js-|swiper-)|active|selected|loaded|visible|open|hidden|current|lazy|animat/i.test(c)).slice(0, 2);
        let s = el.tagName.toLowerCase() + cls.map(c => '.' + CSS.escape(c)).join('');
        const h = el.tagName === 'A' && el.getAttribute('href');
        if (h && h.charAt(0) === '/') s += '[href^="' + h.split(/[?#]/)[0].replace(/["\\>~]/g, '').slice(0, 90) + '"]';
        const f = el.tagName === 'IMG' && (el.getAttribute('src') || '').split(/[?#]/)[0].split('/').pop();
        if (f && /^[A-Za-z0-9._-]{4,120}$/.test(f)) s += '[src*="' + f + '"]';
        return s;
      };
      const anchor = (target, x, y) => {
        try {
          const el = (target.closest && target.closest('a,button,label,summary,img,[role=button]')) || target;
          const r = el.getBoundingClientRect(); if (!r.width || !r.height) return [];
          const parts = [];
          for (let n = el; n && n !== document.body && parts.length < 12; n = n.parentElement) {
            const id = n.getAttribute('id'); if (id && /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(id)) { parts.unshift('#' + id); break; }
            const s = segOf(n);
            let i = 0; for (let b = n.previousElementSibling; b; b = b.previousElementSibling) if (b.matches(s)) i++;
            parts.unshift(s + '~' + i);
          }
          while (parts.length > 1 && parts.join('>').length > 400) parts.shift();
          const f = (v, size) => Math.max(0, Math.min(1000, Math.round(v / size * 1000)));
          return [parts.join('>'), f(x - r.left, r.width), f(y - r.top, r.height)];
        } catch { return []; }
      };
      /*anchor-end*/
      const onClick = e => push(e.timeStamp, 2, Math.round(e.clientX), Math.round(e.clientY), desc(e.target), ...anchor(e.target, e.clientX, e.clientY));
      const onOver = e => {
        const el = e.target && e.target.closest && e.target.closest('a,button,[role=button],input,select,summary,label,img'); if (!el) return;
        const d = desc(el); if (d === lastHover || e.timeStamp - lastHoverT < 80) return; lastHover = d; lastHoverT = e.timeStamp; push(e.timeStamp, 5, d);
      };
      const onFocus = e => { const t = e.target; if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) push(e.timeStamp, 6, 2, desc(t)); };
      const onVis = e => { push(e.timeStamp, 6, document.visibilityState === 'hidden' ? 0 : 1); if (document.visibilityState === 'hidden') flushChunk(); };
      const onSize = e => push(e.timeStamp, 4, innerWidth, innerHeight);
      const onVV = e => { const t = e.timeStamp; if (t - lastZoomT < 50) return; lastZoomT = t; const v = window.visualViewport; push(t, 9, Math.round(v.scale * 100), Math.round(v.offsetLeft), Math.round(v.offsetTop)); };
      const onNet = () => { const c = netInfo(); push(performance.now(), 7, c.net_type, c.downlink, c.rtt); };

      addEventListener('pointermove', onMove, opts);
      addEventListener('pointerdown', onBtn(0), opts); addEventListener('pointerup', onBtn(1), opts); addEventListener('pointercancel', onBtn(2), opts);
      addEventListener('scroll', onScroll, opts); addEventListener('click', onClick, opts);
      addEventListener('mouseover', onOver, opts); addEventListener('focusin', onFocus, opts);
      addEventListener('visibilitychange', onVis); addEventListener('pagehide', flushChunk); addEventListener('resize', onSize, { passive: true });
      if (window.visualViewport) { visualViewport.addEventListener('resize', onVV); visualViewport.addEventListener('scroll', onVV); }
      if (navigator.connection && navigator.connection.addEventListener) navigator.connection.addEventListener('change', onNet);
      const timer = setInterval(() => { if (buf.length > 2 && performance.now() - chunkStartT >= CHUNK_MS) flushChunk(); }, 1000);
      function stop() { stopped = true; clearInterval(timer); }
    }

    const go = () => {
      if (ss.get('_ctx_sent')) { if (ss.get('_mv') === '1') startRecording(); } else sendContext();
    };
    (window.requestIdleCallback || (f => setTimeout(f, 2000)))(go, { timeout: 4000 });
  } catch {}
})();
