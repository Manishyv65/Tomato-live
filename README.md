# Tomato Live
Order dispatch and live tracking backend: Node, Express, Postgres, Redis + BullMQ, SSE.

## Setup
    npm install
    cp .env.example .env        # fill values
    node --env-file=.env src/server.js
    npm test                    # server must be running, EVAL_ENABLED=true
    npm run simulate            # 200 orders, 100 riders (BASE_URL for remote)

API docs: `/docs`. Test logins: admin from ADMIN_EMAIL / ADMIN_PASSWORD; other roles via `POST /api/auth/register`.

## Flow
PLACED -> (signed payment webhook) -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED.
Cancel: PLACED/ACCEPTED (customer), up to READY (restaurant, admin).
Tracking: `GET /api/orders/:id/track` (SSE, Bearer header or `?token=`).

## Feature status
M1-M7, G1, G2. Bonus: order batching, surge-aware radius, rate limiting (login, support). Ops: `/api/ops/stats`, `/api/ops/delays`.

## AI usage log
Code, tests and docs were generated with Claude (Anthropic). Record your own review and changes here.
