# Architecture
```mermaid
flowchart LR
  C[Clients] --> API[Express API]
  API --> PG[(Postgres)]
  API --> R[(Redis GEO)]
  API --> Q[BullMQ] --> W[Dispatch worker]
  W --> PG
  W --> R
  API -- SSE --> C
```
## Data model
users (all roles), orders, order_events, offers, payment_events. Locations live only in Redis.

## No double assignment
- Accept is one transaction of conditional updates: order (`rider_id IS NULL`), offer (PENDING, not expired), rider (`active_orders < capacity`). Any miss rolls back.
- Partial unique index: one PENDING offer per order.
- Dispatcher locks the order row, and the rider row with SKIP LOCKED.
- A CHECK constraint guards capacity.

## Timeouts
A delayed job expires the offer after 30 s and re-dispatches. A late accept gets 409.

## Trade-offs and scaling
- Each ping is O(log N) in Redis and never writes to Postgres. At larger scale, shard GEO keys by city or zone.
- SSE events go through Redis pub/sub, so several instances can serve tracking.
- A 3 s recovery scan re-queues READY orders with no rider and no pending offer, so a lost job does not strand an order.
- Batching and surge are simple heuristics, not route optimisation.
- ETA is straight-line distance at 20 km/h.
- Rider silent for 60 s is ignored by queries and swept every 10 s.
