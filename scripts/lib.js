import crypto from 'node:crypto';
export const BASE = process.env.BASE_URL || 'http://localhost:3000';
export const near = { lat: 23.2599, lng: 77.4126 };
export async function api(path, token, body, headers = {}) {
  const r = await fetch(BASE + path, { method: body ? 'POST' : 'GET', body: typeof body === 'string' ? body : body && JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers } });
  return { status: r.status, body: await r.json() };
}
export const actors = async (riders, customers, at = near) =>
  (await api('/api/eval/actors', null, { riders, restaurants: 1, customers, near: at, rider_capacity: 2 })).body;
export async function readyOrder(customer, shop) {
  const o = (await api('/api/orders', customer.token, { restaurant_id: shop.id, total: 100 }, { 'Idempotency-Key': crypto.randomUUID() })).body;
  const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: 100 } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
  await api('/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${v1}` });
  for (const status of ['ACCEPTED', 'READY']) await api(`/api/orders/${o.id}/status`, shop.token, { status });
  return o;
}
