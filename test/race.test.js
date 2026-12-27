import test from 'node:test'; import assert from 'node:assert';
import { api, actors, readyOrder, near } from '../scripts/lib.js';

const at = { lat: 10 + Math.random() * 10, lng: 75 + Math.random() * 5 };

test('parallel accepts assign an order only once', async () => {
  const { riders: [r], customers: [c], restaurants: [shop] } = await actors(1, 1, at);
  await api(`/api/riders/${r.id}/location`, r.token, at);
  await readyOrder(c, shop);
  let offers = [];
  for (let i = 0; i < 40 && !offers.length; i++) {
    await new Promise(s => setTimeout(s, 250));
    offers = (await api(`/api/riders/${r.id}/offers`, r.token)).body.offers;
  }
  assert.ok(offers.length, 'no offer received');
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    api(`/api/riders/${r.id}/offers/${offers[0].offer_id}/accept`, r.token, {})));
  assert.equal(results.filter(x => x.status === 200).length, 1);
});
