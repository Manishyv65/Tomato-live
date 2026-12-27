import { api, actors, readyOrder, near } from './lib.js';
const { riders, customers, restaurants: [shop] } = await actors(100, 200);
const ping = () => Promise.all(riders.map(r => api(`/api/riders/${r.id}/location`, r.token,
  { lat: near.lat + (Math.random() - .5) / 100, lng: near.lng + (Math.random() - .5) / 100 })));
await ping();
const timer = setInterval(ping, 5000);
const orders = [];
for (let i = 0; i < 200; i += 10)
  orders.push(...await Promise.all(customers.slice(i, i + 10).map(c => readyOrder(c, shop))));
const won = new Map(), load = new Map(); let doubles = 0;
for (const end = Date.now() + 90_000; Date.now() < end && won.size < 200;) {
  await Promise.all(riders.map(async r => {
    for (const o of (await api(`/api/riders/${r.id}/offers`, r.token)).body.offers) {
      const res = await api(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token, {});
      if (res.status !== 200) continue;
      if (won.has(o.order_id)) doubles++;
      won.set(o.order_id, r.id); load.set(r.id, (load.get(r.id) || 0) + 1);
    }
  }));
  await new Promise(s => setTimeout(s, 500));
}
clearInterval(timer);
console.log({ orders: orders.length, assigned: won.size, doubles, maxLoad: Math.max(...load.values()) });
process.exit(0);
