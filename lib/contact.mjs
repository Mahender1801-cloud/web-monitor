// Contact capture for abandoned checkouts. Stored ONLY in the private abandoned_contacts table.
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
export function cleanContact(email, phone) {
  const e = String(email || '').trim().toLowerCase().slice(0, 120);
  let p = String(phone || '').replace(/[^\d+]/g, '');
  p = p.startsWith('+') ? '+' + p.slice(1).replace(/\+/g, '') : p.replace(/\+/g, '');
  const digits = p.replace(/\D/g, '');
  return { email: EMAIL.test(e) ? e : null, phone: digits.length >= 8 && digits.length <= 15 ? p.slice(0, 20) : null };
}
export async function saveContact(URL, KEY, checkoutId, email, phone, link) {
  const c = cleanContact(email, phone);
  if (!c.email && !c.phone) return false;
  const row = { checkout_id: checkoutId, updated_at: new Date().toISOString() };
  if (c.email) row.email = c.email; if (c.phone) row.phone = c.phone;
  if (/^https:\/\/[^\s]{8,500}$/.test(String(link || ''))) row.link = String(link);   // a later step without a value never erases an earlier one
  const h = { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' };
  const r = await fetch(`${URL}/rest/v1/abandoned_contacts?on_conflict=checkout_id`, { method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { ...h, Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([row]) }).catch(() => null);
  // data minimisation: occasionally drop contacts older than 45 days
  if (Math.random() < 0.03) fetch(`${URL}/rest/v1/abandoned_contacts?updated_at=lt.${new Date(Date.now() - 45 * 864e5).toISOString()}`, { method: 'DELETE', headers: h }).catch(() => {});
  return !!(r && r.ok);
}
