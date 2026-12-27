import express from 'express'; import crypto from 'node:crypto';
import swagger from 'swagger-ui-express'; import { z, ZodError } from 'zod';
import { db, redis, bus, tx, auth, sign, hash, checkPw, fail, AppError, migrate } from './core.js';
import { enqueue, saveLocation, startWorker, surge, tracking, notify } from './dispatch.js';
import { answer, orderFacts } from './support.js';
import spec from './openapi.js';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ verify: (req, _res, buf) => { req.raw = buf; } }));
app.use('/docs', swagger.serve, swagger.setup(spec));
app.get('/health', (_req, res) => res.json({ ok: true }));
const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });
const limit = (name, max) => async (req, _res, next) => {
  const key = `rl:${name}:${req.user?.sub || req.ip}:${Math.floor(Date.now() / 60000)}`;
  const [[, n]] = await redis.multi().incr(key).expire(key, 60).exec();
  if (n > max) fail(429, 'RATE_LIMITED', 'Too many requests, try again in a minute');
  next();
};
const view = o => ({ id: o.id, status: o.status, total: o.total, paid: o.paid, items: o.items,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id });

const creds = z.object({ email: z.string().email(), password: z.string().min(8) });
app.post('/api/auth/register', async (req, res) => {
  const b = creds.extend({ role: z.enum(['customer', 'restaurant', 'rider']), lat: z.number().optional(), lng: z.number().optional() }).parse(req.body);
  const { rows: [u] } = await db.query('INSERT INTO users(role,email,password,lat,lng) VALUES($1,$2,$3,$4,$5) RETURNING id,role',
    [b.role, b.email, hash(b.password), b.lat, b.lng]);
  res.status(201).json({ ...u, token: sign(u) });
});
app.post('/api/auth/login', limit('login', 10), async (req, res) => {
  const b = creds.parse(req.body);
  const { rows: [u] } = await db.query('SELECT * FROM users WHERE email=$1', [b.email]);
  if (!u || !checkPw(b.password, u.password)) fail(401, 'UNAUTHORIZED', 'Wrong email or password');
  res.json({ id: u.id, role: u.role, token: sign(u) });
});

if (process.env.EVAL_ENABLED === 'true') app.post('/api/eval/actors', async (req, res) => {
  const n = z.number().int().min(0).max(500);
  const b = z.object({ riders: n, restaurants: n, customers: n, near: point, rider_capacity: z.number().int().min(1).default(2) }).parse(req.body);
  const make = async (role, count) => {
    const { rows } = await db.query(
      `INSERT INTO users(role,lat,lng,capacity) SELECT $1,$2,$3,$4 FROM generate_series(1,$5) RETURNING id,role,capacity`,
      [role, b.near.lat, b.near.lng, b.rider_capacity, count]);
    return rows.map(u => ({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) }));
  };
  res.json({ riders: await make('rider', b.riders), restaurants: await make('restaurant', b.restaurants), customers: await make('customer', b.customers) });
});

app.post('/api/orders', auth('customer'), async (req, res) => {
  const key = req.get('Idempotency-Key') || fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
  const b = z.object({ restaurant_id: z.string().uuid(), total: z.number().positive(),
    items: z.array(z.any()).default([]), dropoff: point.optional() }).parse(req.body);
  const bodyHash = crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex');
  const { order, created } = await tx(async c => {
    const { rows: [shop] } = await c.query(`SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'`, [b.restaurant_id]);
    if (!shop || shop.lat == null) fail(400, 'BAD_RESTAURANT', 'Unknown restaurant or no location');
    const at = b.dropoff || shop;
    const { rows: [o] } = await c.query(
      `INSERT INTO orders(customer_id,restaurant_id,total,items,lat,lng,idem_key,body_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(customer_id,idem_key) DO NOTHING RETURNING *`,
      [req.user.sub, b.restaurant_id, b.total, JSON.stringify(b.items), at.lat, at.lng, key, bodyHash]);
    if (o) { await c.query(`INSERT INTO order_events(order_id,status) VALUES($1,'PLACED')`, [o.id]); return { order: o, created: true }; }
    const { rows: [old] } = await c.query('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [req.user.sub, key]);
    if (old.body_hash !== bodyHash) fail(422, 'IDEMPOTENCY_MISMATCH', 'Key reused with a different body');
    return { order: old, created: false };
  });
  res.status(created ? 201 : 200).json(view(order));
});

// who may move an order where: target -> [allowed current states, roles]
const rules = {
  ACCEPTED: [['PLACED'], ['restaurant']], READY: [['ACCEPTED'], ['restaurant']],
  PICKED_UP: [['READY'], ['rider']], DELIVERED: [['PICKED_UP'], ['rider']],
  CANCELLED: [['PLACED', 'ACCEPTED', 'READY'], ['customer', 'restaurant', 'admin']],
};
const owns = (u, o) => u.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(u.sub);
async function load(req) {
  const { rows: [o] } = await db.query('SELECT * FROM orders WHERE id=$1', [req.params.id || req.body.order_id]);
  if (!o || !owns(req.user, o)) fail(404, 'NOT_FOUND', 'Order not found');
  return o;
}

app.post('/api/orders/:id/status', auth(), async (req, res) => {
  const { status } = z.object({ status: z.enum(Object.keys(rules)) }).parse(req.body);
  const order = await tx(async c => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!o || !owns(req.user, o)) fail(404, 'NOT_FOUND', 'Order not found');
    const [from, roles] = rules[status];
    if (!roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Role cannot set this status');
    if (!from.includes(o.status)) fail(409, 'ILLEGAL_TRANSITION', `${o.status} -> ${status} not allowed`);
    if (req.user.role === 'customer' && o.status === 'READY') fail(409, 'ILLEGAL_TRANSITION', 'Food is already prepared');
    if (status === 'ACCEPTED' && !o.paid) fail(409, 'PAYMENT_REQUIRED', 'Payment not received');
    if (status === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider assigned');
    if (['DELIVERED', 'CANCELLED'].includes(status) && o.rider_id)
      await c.query('UPDATE users SET active_orders=active_orders-1 WHERE id=$1', [o.rider_id]);
    if (status === 'CANCELLED') await c.query(`UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING'`, [o.id]);
    await c.query('INSERT INTO order_events(order_id,status) VALUES($1,$2)', [o.id, status]);
    return (await c.query('UPDATE orders SET status=$2 WHERE id=$1 RETURNING *', [o.id, status])).rows[0];
  });
  if (status === 'READY') await enqueue(order.id);
  if (order.rider_id && ['DELIVERED', 'CANCELLED'].includes(status)) await redis.srem(`rider:${order.rider_id}:orders`, order.id);
  await notify(order.id);
  res.json(view(order));
});

const self = req => { if (req.params.id !== req.user.sub) fail(403, 'FORBIDDEN', 'Not your rider id'); };
app.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  self(req);
  const { lat, lng } = point.parse(req.body);
  await saveLocation(req.user.sub, lat, lng);
  for (const id of await redis.smembers(`rider:${req.user.sub}:orders`)) await notify(id);
  res.json({ ok: true });
});
app.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  self(req);
  const { rows } = await db.query(
    `SELECT id offer_id, order_id FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now()`, [req.user.sub]);
  res.json({ offers: rows });
});
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  self(req);
  const order = await tx(async c => {
    const gone = () => fail(409, 'OFFER_UNAVAILABLE', 'Offer expired or already taken');
    const { rows: [f] } = await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [req.params.offerId, req.user.sub]);
    if (!f) fail(404, 'NOT_FOUND', 'Offer not found');
    // 1) claim order 2) claim offer 3) claim capacity; any failure rolls back all
    const o = await c.query(`UPDATE orders SET rider_id=$2 WHERE id=$1 AND rider_id IS NULL AND status='READY' RETURNING *`, [f.order_id, req.user.sub]);
    if (!o.rowCount) gone();
    const a = await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1 AND status='PENDING' AND expires_at>clock_timestamp()`, [req.params.offerId]);
    if (!a.rowCount) gone();
    const r = await c.query('UPDATE users SET active_orders=active_orders+1 WHERE id=$1 AND active_orders<capacity', [req.user.sub]);
    if (!r.rowCount) fail(409, 'CAPACITY_FULL', 'Rider is at capacity');
    return o.rows[0];
  });
  await redis.sadd(`rider:${req.user.sub}:orders`, order.id);
  await notify(order.id);
  res.json(view(order));
});

app.get('/api/orders/:id', auth(), async (req, res) => res.json(view(await load(req))));
app.get('/api/orders/:id/track', auth(), async (req, res) => {
  const o = await load(req);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const send = d => res.write(`data: ${JSON.stringify(d)}\n\n`);
  bus.on(o.id, send);
  const beat = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => { clearInterval(beat); bus.off(o.id, send); });
  send(await tracking(o.id));
});

app.post('/api/payments/webhook', async (req, res) => {
  const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.get('X-Signature') || '');
  if (!m || !req.raw || Math.abs(Date.now() / 1000 - m[1]) > 300) fail(401, 'BAD_SIGNATURE', 'Missing or stale signature');
  const expected = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${m[1]}.`).update(req.raw).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(m[2], 'hex'))) fail(401, 'BAD_SIGNATURE', 'Signature mismatch');
  const b = z.object({ id: z.string(), type: z.literal('payment.succeeded'),
    data: z.object({ order_id: z.string().uuid(), amount: z.number() }) }).parse(req.body);
  const duplicate = await tx(async c => {
    const e = await c.query('INSERT INTO payment_events(id,order_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [b.id, b.data.order_id]);
    if (!e.rowCount) return true;
    const { rows: [o] } = await c.query('SELECT total,status FROM orders WHERE id=$1 FOR UPDATE', [b.data.order_id]);
    if (!o) fail(404, 'NOT_FOUND', 'Order not found');
    if (o.total !== b.data.amount) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match order');
    if (o.status === 'CANCELLED') fail(409, 'ORDER_CANCELLED', 'Order is cancelled');
    await c.query('UPDATE orders SET paid=true WHERE id=$1', [b.data.order_id]);
    return false;
  });
  res.json({ ok: true, duplicate });
});

app.post('/api/support/ask', auth('customer', 'admin'), limit('ask', 20), async (req, res) => {
  const b = z.object({ order_id: z.string().uuid().optional(), question: z.string().min(1).max(500) }).parse(req.body);
  if (!b.order_id) {
    const { rows: [o] } = await db.query('SELECT id FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [req.user.sub]);
    req.body.order_id = o?.id || fail(404, 'NOT_FOUND', 'No order found');
  }
  res.json(await answer((await load(req)).id, b.question));
});
app.get('/api/ops/delays', auth('admin'), async (_req, res) => {
  const { rows } = await db.query(`SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 100`);
  const facts = await Promise.all(rows.map(r => orderFacts(r.id)));
  res.json({ delays: facts.filter(f => f.delay_reason !== 'NONE').map(f => ({ order_id: f.order_id, status: f.status, reason: f.delay_reason })) });
});

app.get('/api/ops/stats', auth('admin'), async (_req, res) => {
  const { rows } = await db.query('SELECT status, count(*)::int FROM orders GROUP BY status');
  res.json({ orders: rows, riders_online: await redis.zcard('riders:seen'), surge: await surge() });
});

app.use(() => fail(404, 'NOT_FOUND', 'Route not found'));
app.use((e, _req, res, _next) => {
  let [status, code, message] = [500, 'INTERNAL', 'Something went wrong'];
  if (e instanceof AppError) [status, code, message] = [e.status, e.code, e.message];
  else if (e instanceof ZodError) [status, code, message] = [400, 'VALIDATION', e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')];
  else if (e.code === '23505') [status, code, message] = [409, 'CONFLICT', 'Already exists'];
  else if (e.code === '22P02') [status, code, message] = [400, 'VALIDATION', 'Invalid id'];
  else if (e.type === 'entity.parse.failed') [status, code, message] = [400, 'VALIDATION', 'Invalid JSON'];
  else console.error(e);
  res.status(status).json({ error: { code, message } });
});

await migrate();
startWorker();
app.listen(process.env.PORT || 3000, () => console.log('up'));
