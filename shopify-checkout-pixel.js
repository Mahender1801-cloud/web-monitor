/* Hashtag Eyewear - checkout tracker (Shopify CUSTOM PIXEL)
   Install: Shopify admin -> Settings -> Customer events -> Add custom pixel
     Name: "Web Monitor checkouts" | Permission: "Not required" | paste this file | Save -> Connect
   Records each checkout step (cart value, items, city, session id). NO name / email / phone / street.
   A checkout that never reaches checkout_completed shows as "abandoned" on the dashboard. */
const ENDPOINT = 'https://web-monitor-weld.vercel.app/api/checkout-pixel';
const STEPS = ['checkout_started', 'checkout_contact_info_submitted', 'checkout_address_info_submitted',
               'checkout_shipping_info_submitted', 'payment_info_submitted', 'checkout_completed'];
STEPS.forEach(name => analytics.subscribe(name, event => {
  try {
    const c = (event.data && event.data.checkout) || {};
    if (!c.token) return;
    const attrs = {};
    (c.attributes || []).forEach(a => { if (a && a.key) attrs[a.key] = a.value; });
    const ad = c.shippingAddress || c.billingAddress || {};
    const body = {
      token: c.token, step: name, completed: name === 'checkout_completed',
      total: c.totalPrice && c.totalPrice.amount, currency: c.currencyCode,
      items: (c.lineItems || []).map(l => ({ name: l.title, sku: l.variant && l.variant.sku, qty: l.quantity, price: l.variant && l.variant.price && l.variant.price.amount })),
      city: ad.city, state: ad.provinceCode,
      discount: c.discountApplications && c.discountApplications[0] && c.discountApplications[0].title,
      rum_sid: attrs._rum_sid, rum_gid: attrs._rum_gid,
      landing: event.context && event.context.document && event.context.document.referrer
    };
    fetch(ENDPOINT, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) }).catch(() => {});
  } catch (e) { /* never break checkout */ }
}));
