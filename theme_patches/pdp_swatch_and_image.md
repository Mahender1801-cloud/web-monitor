# Product-page patches: colour swatches + main image speed

Diagnosis (live page, falcon-transparent-grey...):
- Colour swatches are plain links (`a.ht-pdp__swatch-link`) to a SEPARATE product page per colour. Tapping one loads a whole new page,
  and nothing on screen changes until it arrives. The tracker reads that as a "dead click". Tap targets are fine (58x58, nothing covers them).
- The main image already has `fetchpriority=high`, `loading=eager`, a srcset and WebP. What it lacks is a `<link rel=preload>` for it, and
  25 scripts (chat, reviews, popups, push, try-on, Shiprocket) compete with it on slow phones.

Not tested inside your theme editor. Apply on a duplicate theme, check on a phone, then publish.

## 1. Swatches: instant feedback + warm the next page
Add to the very end of `assets/ht-pdp-top.js`, on a new line AFTER the final `})();` (the file is not minified; this block is its own separate function):

```js
(function () {
  var links = document.querySelectorAll('.ht-pdp__swatch-link');
  if (!links.length) return;
  var warmed = {};
  function warm(a) {
    if (warmed[a.href]) return; warmed[a.href] = 1;
    var l = document.createElement('link'); l.rel = 'prefetch'; l.as = 'document'; l.href = a.href; document.head.appendChild(l);
  }
  var c = navigator.connection || {};
  if (!c.saveData && !/2g/.test(c.effectiveType || '')) {
    (window.requestIdleCallback || setTimeout)(function () { links.forEach(warm); }, { timeout: 3000 });
  }
  links.forEach(function (a) {
    a.addEventListener('pointerdown', function () { warm(a); }, { passive: true });
    a.addEventListener('click', function (e) {
      if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;   // new-tab clicks keep the page: no ring
      a.classList.add('is-loading'); a.setAttribute('aria-busy', 'true');
    });
  });
  window.addEventListener('pageshow', function () {
    links.forEach(function (a) { a.classList.remove('is-loading'); a.removeAttribute('aria-busy'); });
  });
})();
```

Add to `assets/theme.css` (or custom-sections.css):

```css
.ht-pdp__swatch-link { position: relative; }
.ht-pdp__swatch-link.is-loading { opacity: .65; outline: 2px solid currentColor; outline-offset: 2px; }
.ht-pdp__swatch-link.is-loading::after {
  content: ""; position: absolute; top: 50%; left: 50%; width: 18px; height: 18px; margin: -9px 0 0 -9px;
  border: 2px solid #fff; border-top-color: transparent; border-radius: 50%; animation: htspin .6s linear infinite;
}
@keyframes htspin { to { transform: rotate(360deg); } }
```
Note: iPhone Safari ignores `rel=prefetch`, so iOS (about a third of shoppers) gets the tap feedback but not the head start.

## 2. Main image: preload it
In the product template's `<head>` (e.g. `layout/theme.liquid`, inside `{% if template.name == 'product' %}`):

```liquid
{%- if template.name == 'product' and product.featured_media -%}
  {%- assign hm = product.featured_media.preview_image -%}
  <link rel="preload" as="image" fetchpriority="high"
        imagesrcset="{{ hm | image_url: width: 400 }} 400w, {{ hm | image_url: width: 600 }} 600w, {{ hm | image_url: width: 900 }} 900w, {{ hm | image_url: width: 1200 }} 1200w"
        imagesizes="(max-width: 899px) 100vw, 55vw">
{%- endif -%}
```
Check that the preloaded image is the same file as the first gallery slide (`DSC5090.webp` on Falcon); if the gallery is ordered differently, preload the first gallery media instead.

## 3. Biggest remaining lever: scripts that compete with the image
Load these only after the first tap/scroll or ~3 s after load, not at page start: `engage_360.js` (Wigzo), `review_widget.js`,
`floating-popup.js`, `virtual-try-on.js`, `loader.js`, `shopify_v2_leex.js`. In Wigzo's and the popup's snippet, wrap the injection:

```js
function later(fn){ var done=false; function go(){ if(done)return; done=true; fn(); }
  ['pointerdown','scroll','keydown'].forEach(function(e){ addEventListener(e, go, { once:true, passive:true }); });
  setTimeout(go, 3500); }
```

## How to know it worked
The dashboard's "What is stopping shoppers" section lists swatch dead-clicks and slow first screens daily. Expect swatch dead-clicks
(about 157 sessions/day) and slow first screens (about 490/day) to fall within 2-3 days of publishing.
