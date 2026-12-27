import { Queue, Worker } from 'bullmq';
import { db, redis, tx, bus } from './core.js';

const RADIUS_KM = Number(process.env.RADIUS_KM || 5);
const OFFER_MS = 30_000, STALE_MS = 60_000;
export const queue = new Queue('dispatch', { connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: 1000 } });
export const enqueue = (orderId, delay = 0) => queue.add('dispatch', { orderId }, { delay });

export async function saveLocation(id, lat, lng) {
  await redis.multi().geoadd('riders:geo', lng, lat, id).zadd('riders:seen', Date.now(), id).exec();
}
export async function getLocation(id) {
  const seen = await redis.zscore('riders:seen', id);
  if (!seen || Date.now() - seen > STALE_MS) return null;
  const [p] = await redis.geopos('riders:geo', id);
  return p ? { lng: Number(p[0]), lat: Number(p[1]) } : null;
}
async function sweep() {
  const old = await redis.zrangebyscore('riders:seen', 0, Date.now() - STALE_MS);
  if (old.length) await redis.multi().zrem('riders:geo', ...old).zrem('riders:seen', ...old).exec();
}

export async function surge(c = db) {
  const { rows: [x] } = await c.query(`SELECT count(*)::int waiting FROM orders WHERE status='READY' AND rider_id IS NULL`);
  return x.waiting > Math.max(10, await redis.zcard('riders:seen'));
}

// safety net: recovers lost jobs and retries orders that found no rider
async function recover() {
  await db.query(`UPDATE offers SET status='EXPIRED' WHERE status='PENDING' AND expires_at<now()`);
  const { rows } = await db.query(`SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING') ORDER BY created_at LIMIT 100`);
  for (const r of rows) await enqueue(r.id);
}

async function dispatch(orderId) {
  const result = await tx(async c => {
    const { rows: [o] } = await c.query(
      `SELECT o.*, r.lat rlat, r.lng rlng FROM orders o JOIN users r ON r.id=o.restaurant_id WHERE o.id=$1 FOR UPDATE OF o`, [orderId]);
    if (!o || o.status !== 'READY' || o.rider_id) return 'stop';
    const pending = await c.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId]);
    if (pending.rowCount) return 'stop';
    const radius = RADIUS_KM * (await surge(c) ? 2 : 1); // surge: search wider
    const near = await redis.geosearch('riders:geo', 'FROMLONLAT', o.rlng, o.rlat, 'BYRADIUS', radius, 'km', 'ASC');
    // batching: try riders already collecting from this restaurant for a nearby drop first
    const { rows } = await c.query(`SELECT rider_id, lat, lng FROM orders WHERE restaurant_id=$1 AND status='READY' AND rider_id IS NOT NULL`, [o.restaurant_id]);
    const batch = rows.filter(x => km(x, o) <= 2).map(x => x.rider_id).filter(id => near.includes(id));
    for (const id of new Set([...batch, ...near])) {
      if (!await getLocation(id)) continue;
      // lock the rider so parallel dispatchers cannot over-offer
      const { rows: [r] } = await c.query(
        `SELECT capacity, active_orders FROM users WHERE id=$1 AND role='rider' FOR NO KEY UPDATE SKIP LOCKED`, [id]);
      if (!r) continue;
      const { rows: [n] } = await c.query(
        `SELECT count(*) FILTER (WHERE status='PENDING' AND expires_at>now())::int pending,
          count(*) FILTER (WHERE order_id=$2 AND expires_at>now()-interval '60 seconds')::int tried
         FROM offers WHERE rider_id=$1`, [id, orderId]);
      if (n.tried || r.active_orders + n.pending >= r.capacity) continue;
      const { rows: [offer] } = await c.query(
        `INSERT INTO offers(order_id,rider_id,expires_at) VALUES($1,$2,now()+interval '30 seconds') RETURNING id`, [orderId, id]);
      return offer.id;
    }
    return 'none';
  });
  if (result !== 'none' && result !== 'stop') await queue.add('expire', { offerId: result }, { delay: OFFER_MS });
}

async function expire(offerId) {
  const { rows: [o] } = await db.query(
    `UPDATE offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' RETURNING order_id`, [offerId]);
  if (o) await enqueue(o.order_id);
}

export function startWorker() {
  const listener = redis.duplicate();
  listener.subscribe('track');
  listener.on('message', (_c, m) => { const d = JSON.parse(m); bus.emit(d.order_id, d); });
  setInterval(() => recover().catch(console.error), 3000);
  new Worker('dispatch', job => job.name === 'expire' ? expire(job.data.offerId) : dispatch(job.data.orderId),
    { connection: redis.duplicate(), concurrency: 5 }).on('failed', (_j, e) => console.error(e.message));
  setInterval(() => sweep().catch(console.error), 10_000);
}

const km = (a, b) => {
  const r = x => x * Math.PI / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};
export async function tracking(orderId) {
  const { rows: [o] } = await db.query(
    `SELECT o.*, r.lat rlat, r.lng rlng FROM orders o JOIN users r ON r.id=o.restaurant_id WHERE o.id=$1`, [orderId]);
  const rider = o.rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status) ? await getLocation(o.rider_id) : null;
  let eta = null;
  if (rider) {
    const shop = { lat: o.rlat, lng: o.rlng }, home = { lat: o.lat, lng: o.lng };
    const dist = o.status === 'PICKED_UP' ? km(rider, home) : km(rider, shop) + km(shop, home);
    eta = Math.ceil(dist / 20 * 60) + 1; // 20 km/h average
  }
  return { order_id: o.id, status: o.status, rider_location: rider, eta_minutes: eta };
}
export const notify = async orderId => redis.publish('track', JSON.stringify(await tracking(orderId)));
