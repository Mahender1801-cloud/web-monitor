/* Hashtag Eyewear - checkout tracker (Shopify CUSTOM PIXEL)
   Install: Shopify admin -> Settings -> Customer events -> Add custom pixel
     Name: "Web Monitor checkouts" | Permission: "Not required" | paste this file | Save -> Connect
   Records each checkout step (cart value, items, city, session id) and, if the shopper typed them, their email / phone
   (kept in a PRIVATE table so you can follow up on abandoned checkouts). No name or street address.
   A checkout that never reaches checkout_completed shows as "abandoned" on the dashboard. */
const ENDPOINT = 'https://web-monitor-weld.vercel.app/api/checkout-pixel';

function send(name, event) {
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
      email: c.email || (event.data.checkout && event.data.checkout.email) || null,
      phone: c.phone || ad.phone || null,
      discount: c.discountApplications && c.discountApplications[0] && c.discountApplications[0].title,
      rum_sid: attrs._rum_sid, rum_gid: attrs._rum_gid,
      landing: event.context && event.context.document && event.context.document.referrer
    };
    fetch(ENDPOINT, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) }).catch(() => {});
  } catch (e) { /* never break checkout */ }
}

analytics.subscribe('checkout_started', event => send('checkout_started', event));
analytics.subscribe('checkout_contact_info_submitted', event => send('checkout_contact_info_submitted', event));
analytics.subscribe('checkout_address_info_submitted', event => send('checkout_address_info_submitted', event));
analytics.subscribe('checkout_shipping_info_submitted', event => send('checkout_shipping_info_submitted', event));
analytics.subscribe('payment_info_submitted', event => send('payment_info_submitted', event));
analytics.subscribe('checkout_completed', event => send('checkout_completed', event));
