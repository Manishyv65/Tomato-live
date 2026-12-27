# Tomato Live
Order dispatch and live tracking backend: Node, Express, Postgres, Redis + BullMQ, SSE.

**Live:** https://tomato-live-auo7.onrender.com (API docs: /docs)

## Test logins (POST /api/auth/login)
- customer@demo.com / Demo@12345
- restaurant@demo.com / Demo@12345
- rider@demo.com / Demo@12345

## Setup
    npm install
    cp .env.example .env        # fill values
    node --env-file=.env src/server.js
    npm test                    # server must be running, EVAL_ENABLED=true
    npm run simulate            # 200 orders, 100 riders (BASE_URL for remote)

Admin login comes from ADMIN_EMAIL / ADMIN_PASSWORD. Other roles: `POST /api/auth/register`.

## Flow
PLACED -> (signed payment webhook) -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED.
Cancel: PLACED/ACCEPTED (customer), up to READY (restaurant, admin).
Tracking: `GET /api/orders/:id/track` (SSE, Bearer header or `?token=`).

## Feature status
M1-M7, G1, G2. Bonus: order batching, surge-aware radius, rate limiting (login, support). Ops: `/api/ops/stats`, `/api/ops/delays`.

## AI usage log
Code, tests and docs were generated with Claude (Anthropic).
I deployed the app and ran the integration tests and load simulator against the live server.