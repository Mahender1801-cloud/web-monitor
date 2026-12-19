/* Product page TOP layout (2026-10-31). Moves the blocks of the buy box into two side rails and fits their height. Desktop only (>= 1000px).
   Taken from the DEV-approved ht-motion.js (railLayout) - this file has none of the motion engine: no reveals, no cursor, no scroll effects. */
(function () {
  'use strict';
  var main = document.querySelector('main.ht-pdp-top');
  if (!main) return;
  var $ = function (s, c) { return Array.prototype.slice.call((c || document).querySelectorAll(s)); };
  var done = false;

    /* ---------- product page: three-column "rails" layout (desktop) ----------
       The buy box is one <form>. Its blocks are moved (not copied, not edited) into two wrappers inside that same form, so every
       handler, id and form association keeps working. On desktop the wrappers are sticky side rails around a tall photo column;
       below 1000px the wrappers are display:contents and CSS `order` restores the original sequence exactly. */
    function railLayout() {
      restoreVariant();
      var form = document.querySelector('.ht-pdp__panel form.shopify-product-form');
      if (!form || form.querySelector('.hm-rail')) return;
      var all = Array.prototype.slice.call(form.children);
      // LEFT rail: who / what it is.   RIGHT rail: everything you buy with (the first rails design, restored 2026-10-26)
      var left = { 'ht-pdp__badges': 1, 'ht-pdp__title': 2, 'ht-pdp__attrs': 3, 'ht-pdp__rating': 4, 'ht-pdp__info-sep': 5, 'ht-pdp__disclosure': 7, 'ht-pdp__store-stack': 8 };
      var right = { 'ht-pdp__option-group': 20, 'ht-pdp__urgency': 11, 'ht-pdp__ctas': 40, 'ht-pdp__payment-trust': 50, 'ht-pdp__snapmint-proxy': 60, 'ht-pdp__offers-carousel-wrap': 70, 'ht-pdp__trust': 80, 'ht-pdp__sku-bar': 90, 'ht-lens__trigger': 41, 'ht-pdp__pouch-upsell': 42 };
      var ctasIdx = -1; all.forEach(function (el, i) { if (el.classList.contains('ht-pdp__ctas')) ctasIdx = i; });   // blocks the page adds (pouch, lens builder...) stay on the same side of the buy buttons as in the original
      var L = document.createElement('div'), R = document.createElement('div');
      L.className = 'hm-rail hm-rail--l'; R.className = 'hm-rail hm-rail--r';
      var n = 0;
      all.forEach(function (el, i) {
        if (el.tagName === 'INPUT' || el.classList.contains('shiprocket-headless') || el.classList.contains('ht-pdp__recently-viewed') || el.tagName === 'SCRIPT') return;
        var to = null, ord = 0;
        Object.keys(left).forEach(function (k) { if (el.classList.contains(k)) { to = L; ord = left[k]; } });
        /* 2026-11-14: the colour/variant picker sits in the LEFT rail now (where the small photo used to be). Option groups with a size-guide link (sizes) stay with the buy buttons. */
        if (!to && el.classList.contains('ht-pdp__option-group') && !el.querySelector('.ht-pdp__size-guide-link')) { to = L; ord = 6; }
        if (!to) { to = R; ord = (ctasIdx > -1 && i > ctasIdx) ? 40 + Math.min(9, i - ctasIdx) : 10; Object.keys(right).forEach(function (k) { if (el.classList.contains(k)) ord = right[k]; }); }
        el.style.setProperty('--o-m', i); el.style.setProperty('--o-d', ord);
        el.setAttribute('data-hm-moved', '');
        if (el.querySelector('.ht-pdp__price-row')) el.classList.add('hm-price');
        to.appendChild(el); n++;
      });
      if (!n) return;
      form.insertBefore(R, form.firstChild); form.insertBefore(L, form.firstChild);
      /* "Recently viewed" is a block of the buy form (not part of either rail). Left there it became a cell of the grid and the sticky rails slid over it,
         so it is moved out, to sit right under the three-column grid (still the same node: its own script keeps filling it) */
      var rv = form.querySelector('.ht-pdp__recently-viewed'), grid0 = document.querySelector('.ht-pdp__grid');
      if (rv && grid0 && grid0.parentNode) grid0.parentNode.insertBefore(rv, grid0.nextSibling);

      // small photo + "n / N" counter in the left rail; it follows the photo that is on screen
      var mini = document.createElement('div'); mini.className = 'hm-mini'; mini.setAttribute('aria-hidden', 'true'); mini.style.setProperty('--o-d', 6);
      mini.innerHTML = '<img alt="" width="260" height="320"><span></span>';
      L.appendChild(mini);
      var mimg = mini.querySelector('img'), mtxt = mini.querySelector('span'), slides = $('.ht-pdp__slide', document), cur = -1;
      function setMini(i) { if (i === cur) return; cur = i; var im = slides[i] && slides[i].querySelector('img'); if (im) mimg.src = im.currentSrc || im.src; mtxt.textContent = (i + 1) + ' / ' + slides.length; }
      if (slides.length && 'IntersectionObserver' in window) {
        var sio = new IntersectionObserver(function (en) { en.forEach(function (e) { if (e.isIntersecting && e.intersectionRatio >= 0.5) setMini(slides.indexOf(e.target)); }); }, { threshold: [0.5] });
        slides.forEach(function (sl) { sio.observe(sl); }); setMini(0);
      }

      /* Opening an accordion (Product Details, pickup ...) shows it IN FULL (it stretches as long as it needs, the rail scrolls). To give it the most room the
         rail scrolls so the accordion's title sits at the top; closing scrolls the rail back to its original state. */
      function fitDetails(d) {
        var rail = d.closest('.hm-rail'); if (!rail) return;
        if (!d.open) { rail.scrollTo({ top: 0, behavior: 'smooth' }); return; }
        var top = d.getBoundingClientRect().top - rail.getBoundingClientRect().top + rail.scrollTop;
        rail.scrollTo({ top: Math.max(0, Math.round(top - 12)), behavior: 'smooth' });
      }
      [L, R].forEach(function (rail) { rail.addEventListener('toggle', function (e) { if (e.target && e.target.tagName === 'DETAILS') fitDetails(e.target); }, true); });
      // rail height = the room that is really visible, so the bottom of a rail (buttons) is not hanging off the first screen
      var gridEl = document.querySelector('.ht-pdp__grid');
      function fitRails() {
        if (!gridEl || window.innerWidth < 1000) return;
        var top0 = gridEl.getBoundingClientRect().top + window.scrollY;
        var h = Math.max(440, Math.round(window.innerHeight - Math.max(115, top0)));
        L.style.height = h + 'px'; R.style.height = h + 'px';
      }
      // the first photos load at once: the stacked column must never show empty cream while you scroll
      slides.slice(0, 4).forEach(function (sl) { var im = sl.querySelector('img'); if (im) { im.loading = 'eager'; im.decoding = 'async'; } });
      fitRails(); window.addEventListener('resize', fitRails); window.addEventListener('load', fitRails); setTimeout(fitRails, 700); setTimeout(fitRails, 2500);
    }

  /* 2026-11-14 phones (< 1000px): the colour/variant picker AND the "Only N left in stock! ..." line sit around the "Limited Time Offer" timer:
     colour picker ABOVE it, stock line right BELOW it (before they came after the offers / under the buy buttons).
     Size groups (size-guide link) stay where they were. A comment node marks each original spot so the blocks go back there when the window is widened >= 1000px.
     Works both when the page loads narrow and when a wide window (rails already built) is shrunk afterwards (browser device mode, rotating a tablet). */
  var varHomes = [];
  function mobileVariant() {
    if (window.innerWidth >= 1000) return;
    var form = document.querySelector('.ht-pdp__panel form.shopify-product-form');
    var timer = form && form.querySelector('.ht-pdp__recurring-timer');
    if (!timer || !timer.parentNode || form.querySelector('[data-ht-mv]')) return;
    Array.prototype.slice.call(form.querySelectorAll('.ht-pdp__option-group')).forEach(function (g) {
      if (g.querySelector('.ht-pdp__size-guide-link') || g.closest('.ht-pdp__recurring-timer')) return;
      var ph = document.createComment('ht-variant-home');
      g.parentNode.insertBefore(ph, g);
      timer.parentNode.insertBefore(g, timer);
      g.setAttribute('data-ht-mv', '');
      varHomes.push([g, ph]);
    });
    var urg = form.querySelector('.ht-pdp__urgency');
    if (urg) {
      var uph = document.createComment('ht-urgency-home');
      urg.parentNode.insertBefore(uph, urg);
      timer.parentNode.insertBefore(urg, timer.nextSibling);
      urg.setAttribute('data-ht-mv', '');
      varHomes.push([urg, uph]);
    }
  }
  function restoreVariant() {
    varHomes.slice().reverse().forEach(function (x) {
      if (x[1].parentNode) { x[1].parentNode.insertBefore(x[0], x[1]); x[1].parentNode.removeChild(x[1]); }
      x[0].removeAttribute('data-ht-mv');
    });
    varHomes = [];
  }
  mobileVariant();
  window.addEventListener('resize', function () { if (window.innerWidth >= 1000) restoreVariant(); else mobileVariant(); });

  /* 2026-11-16: until the rails are built the buy box is hidden by CSS (see ht-pdp-top.css, .hm-ready) - on a slow phone/laptop the unbuilt layout used to flash
     for seconds: title under the offers strip, tags on top of each other, big empty gap. */
  function ready() { main.classList.add('hm-ready'); }
  function desk() {
    if (window.innerWidth < 1000) { ready(); return; }
    if (done) return;
    if (!document.querySelector('.ht-pdp__panel form.shopify-product-form')) { ready(); return; }
    done = true;
    try { railLayout(); } finally { ready(); }
  }
  /* 2026-12-16: the rails are sticky and their offset (--hm-hh) was hard-coded (155px / 165px), but the real sticky stack
     (announcement bar + header + marquee) measures 125-154px depending on the window width. Where the hard-coded value was
     too big, sticky pushed the rails down by up to 31px at the top of the page - an empty band under the marquee. Measure
     the real stack and set --hm-hh from it; the CSS values stay as the fallback if this never runs. */
  function headOffset() {
    var pdpSec = document.querySelector('.ht-product-page-section') || main.querySelector('.ht-pdp');
    if (!pdpSec) return 0;
    var els = document.querySelectorAll('.shopify-section, header, .announcement-bar');
    var b = 0, found = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el === pdpSec || el.contains(pdpSec) || pdpSec.contains(el)) continue;
      if (!(el.compareDocumentPosition(pdpSec) & 4)) continue;   // only what sits ABOVE the product
      var cs = getComputedStyle(el);
      if (cs.position !== 'sticky' && cs.position !== 'fixed') continue;
      var r = el.getBoundingClientRect();
      if (r.top > 300 || r.height < 8 || r.width < 400) continue;
      found.push(el);
      if (r.bottom > b) b = r.bottom;
    }
    headEls = found;
    return Math.round(b);
  }
  var headEls = [], headRO = null;
  function watchHead() {
    if (headRO || typeof ResizeObserver !== 'function' || !headEls.length) return;
    /* if anything in the sticky stack ever changes height (a late banner, a webfont, a second line of menu),
       re-measure at once - otherwise an offset that is now too SMALL would let the rails slide under the bar. */
    headRO = new ResizeObserver(function () { syncHead(); });
    headEls.forEach(function (el) { headRO.observe(el); });
  }
  function syncHead() {
    if (window.innerWidth < 1000) { main.style.removeProperty('--hm-hh'); return; }
    var b = headOffset();
    if (b >= 60 && b <= 220) main.style.setProperty('--hm-hh', b + 'px');
    else main.style.removeProperty('--hm-hh');   // nothing sensible measured: keep the CSS value
    watchHead();
  }
  /* a resize event fires WHILE the window is being dragged, before the header has reflowed - measuring only then
     leaves the old (wrong) height behind. Measure at once, then again once the dragging has stopped. */
  var headT;
  function syncHeadSoon() { syncHead(); clearTimeout(headT); headT = setTimeout(syncHead, 300); }
  syncHead();
  window.addEventListener('resize', syncHeadSoon);
  window.addEventListener('load', syncHead);
  setTimeout(syncHead, 1200);   // webfonts / late header scripts can still change the header height
  desk();
  window.addEventListener('resize', desk);
})();

/* 2026-12-19: colour swatches are links to a separate page per colour. A tap used to show nothing until the new page arrived
   (the site monitor counted these as "dead clicks"). This block shows a loading ring at once.
   Zero cost to page speed by design:
   - no network requests at all (the theme's instant-page.js already prefetches a link on touch/hover);
   - runs only after the page has loaded AND the browser is idle (never during first paint / LCP);
   - ONE delegated click listener, no per-swatch listeners, no layout reads, no observers, no timers;
   - the CSS is injected from here (no extra file, no extra request);
   - wrapped in try/catch: if anything here fails, the rest of the page is untouched. */
(function () {
  try {
    function init() {
      try {
        if (!document.querySelector('a.ht-pdp__swatch-link')) return;
        var st = document.createElement('style');
        st.textContent =
          '.ht-pdp__swatch-link{position:relative}' +
          '.ht-pdp__swatch-link.is-loading{opacity:.65;outline:2px solid currentColor;outline-offset:2px}' +
          '.ht-pdp__swatch-link.is-loading::after{content:"";position:absolute;top:50%;left:50%;width:18px;height:18px;margin:-9px 0 0 -9px;' +
          'border:2px solid #fff;border-top-color:transparent;border-radius:50%;animation:htspin .6s linear infinite}' +
          '@keyframes htspin{to{transform:rotate(360deg)}}';
        document.head.appendChild(st);
        document.addEventListener('click', function (e) {
          var a = e.target && e.target.closest && e.target.closest('a.ht-pdp__swatch-link');
          if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;   // new-tab clicks keep this page: no ring
          a.classList.add('is-loading'); a.setAttribute('aria-busy', 'true');
        });
        window.addEventListener('pageshow', function () {                 // back button: clear the ring
          var l = document.querySelectorAll('a.ht-pdp__swatch-link.is-loading');
          for (var i = 0; i < l.length; i++) { l[i].classList.remove('is-loading'); l[i].removeAttribute('aria-busy'); }
        });
      } catch (e) { /* never let this block affect the page */ }
    }
    function whenIdle() {
      if (window.requestIdleCallback) window.requestIdleCallback(init, { timeout: 4000 });
      else setTimeout(init, 2500);
    }
    if (document.readyState === 'complete') whenIdle();
    else window.addEventListener('load', whenIdle, { once: true });
  } catch (e) { /* ignore */ }
})();
