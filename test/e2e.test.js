import test from 'node:test'; import assert from 'node:assert'; import crypto from 'node:crypto';
import { api, actors, near, BASE } from '../scripts/lib.js';
const wait = ms => new Promise(s => setTimeout(s, ms));
const hook = (raw, secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test', t = Math.floor(Date.now() / 1000)) =>
  api('/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}` });

test('full order lifecycle with failure cases', { timeout: 90_000 }, async () => {
  const { riders, customers: [c, other], restaurants: [shop] } = await actors(2, 2);
  const ping = () => Promise.all(riders.map(r => api(`/api/riders/${r.id}/location`, r.token, near)));
  await ping();
  const body = { restaurant_id: shop.id, total: 250 }, key = { 'Idempotency-Key': crypto.randomUUID() };
  assert.equal((await api('/api/orders', null, body, key)).status, 401);
  assert.equal((await api('/api/orders', shop.token, body, key)).status, 403);
  assert.equal((await api('/api/orders', c.token, body)).status, 400);
  const [a, b] = await Promise.all([api('/api/orders', c.token, body, key), api('/api/orders', c.token, body, key)]);
  assert.equal(a.body.id, b.body.id);
  assert.equal((await api('/api/orders', c.token, { ...body, total: 1 }, key)).status, 422);
  const id = a.body.id, move = (who, status) => api(`/api/orders/${id}/status`, who.token, { status });
  assert.equal((await api(`/api/orders/${id}`, other.token)).status, 404);
  assert.equal((await move(shop, 'READY')).status, 409);
  assert.equal((await move(shop, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');

  const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: 250 } });
  assert.equal((await hook(raw, 'wrong')).status, 401);
  assert.equal((await hook(raw, undefined, 1000)).status, 401);
  assert.equal((await hook(raw)).body.duplicate, false);
  assert.equal((await hook(raw)).body.duplicate, true);

  const stream = new AbortController(); let events = '';
  const res = await fetch(`${BASE}/api/orders/${id}/track?token=${c.token}`, { signal: stream.signal });
  (async () => { for await (const x of res.body) events += Buffer.from(x); })().catch(() => {});
  assert.equal((await move(shop, 'ACCEPTED')).status, 200);
  assert.equal((await move(shop, 'READY')).status, 200);

  let first, offer;
  const find = async skip => { for (let i = 0; i < 100; i++) { for (const r of riders) {
      if (r === skip) continue;
      const o = (await api(`/api/riders/${r.id}/offers`, r.token)).body.offers.find(x => x.order_id === id);
      if (o) return [r, o]; } await wait(500); } assert.fail('no offer'); };
  [first, offer] = await find();
  await wait(31_000); await ping(); // let the offer time out
  const accept = (r, o) => api(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token, {});
  assert.equal((await accept(first, offer)).status, 409);
  const [second, next] = await find(first);
  assert.equal((await accept(second, next)).status, 200);
  await ping(); await wait(500);
  assert.match(events, /rider_location":\{/);
  const help = await api('/api/support/ask', c.token, { order_id: id, question: 'where is my order?' });
  assert.equal(help.body.status, 'READY');
  assert.equal((await move(second, 'PICKED_UP')).status, 200);
  assert.equal((await move(c, 'CANCELLED')).status, 409);
  assert.equal((await move(second, 'DELIVERED')).status, 200);
  await wait(500); assert.match(events, /DELIVERED/);
  stream.abort();
});
