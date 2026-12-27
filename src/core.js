import pg from 'pg'; import Redis from 'ioredis'; import jwt from 'jsonwebtoken';
import crypto from 'node:crypto'; import { EventEmitter } from 'node:events';

pg.types.setTypeParser(1700, Number); // numeric -> number
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
export const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
export const bus = new EventEmitter().setMaxListeners(0);
const SECRET = process.env.JWT_SECRET;
if (!SECRET) throw new Error('JWT_SECRET missing');

export class AppError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const fail = (s, c, m) => { throw new AppError(s, c, m); };
export const sign = u => jwt.sign({ sub: u.id, role: u.role }, SECRET, { expiresIn: '7d' });
export const auth = (...roles) => (req, _res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '') || req.query.token;
  try { req.user = jwt.verify(token, SECRET); } catch { fail(401, 'UNAUTHORIZED', 'Valid token required'); }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Role not allowed');
  next();
};
export const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
export const checkPw = (pw, stored) => !!stored && hash(pw, stored.split(':')[0]) === stored;

export async function tx(fn) {
  const c = await db.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}

export async function migrate() {
  await db.query(`
  CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text NOT NULL,
    email text UNIQUE, password text, lat float8, lng float8,
    capacity int NOT NULL DEFAULT 2, active_orders int NOT NULL DEFAULT 0,
    CHECK (active_orders >= 0 AND active_orders <= capacity));
  CREATE TABLE IF NOT EXISTS orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id uuid NOT NULL REFERENCES users, restaurant_id uuid NOT NULL REFERENCES users,
    rider_id uuid REFERENCES users, status text NOT NULL DEFAULT 'PLACED', paid boolean NOT NULL DEFAULT false,
    total numeric(10,2) NOT NULL, items jsonb NOT NULL, lat float8, lng float8,
    idem_key text NOT NULL, body_hash text NOT NULL, created_at timestamptz DEFAULT now(),
    UNIQUE(customer_id, idem_key));
  CREATE TABLE IF NOT EXISTS order_events(id serial PRIMARY KEY, order_id uuid REFERENCES orders, status text, at timestamptz DEFAULT now());
  CREATE TABLE IF NOT EXISTS offers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid REFERENCES orders,
    rider_id uuid REFERENCES users, status text NOT NULL DEFAULT 'PENDING', expires_at timestamptz NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers(order_id) WHERE status='PENDING';
  CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, status);
  CREATE TABLE IF NOT EXISTS payment_events(id text PRIMARY KEY, order_id uuid, at timestamptz DEFAULT now());`);
  const { ADMIN_EMAIL: e, ADMIN_PASSWORD: p } = process.env;
  if (e && p) await db.query(`INSERT INTO users(role,email,password) VALUES('admin',$1,$2) ON CONFLICT DO NOTHING`, [e, hash(p)]);
}
