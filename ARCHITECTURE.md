# Tomato architecture

Tomato is a competition backend for one-city food delivery. The hosted system uses one Fastify service on Render, PostgreSQL with PostGIS on Neon, and Gemini for support tool selection. PostgreSQL is the source of truth for order, payment, location and assignment data.

## System diagram

```mermaid
flowchart LR
  Customer["Customer or demo"] -->|"Place order, read status, ask support"| API["Fastify HTTP API"]
  Restaurant["Restaurant"] -->|"Accept paid order, mark ready"| API
  Rider["Rider"] -->|"Send GPS every 5 s, poll and accept offers"| API
  Provider["Mock payment provider"] -->|"Signed payment webhook"| API
  Admin["Admin"] -->|"Operations and dispatch history"| API
  API -->|"Read and write orders, actors, pings and offers"| DB[("Neon PostgreSQL + PostGIS")]
  API -. "Wake after READY is committed" .-> Worker["Async dispatch worker"]
  Worker -->|"Claim due READY rows and write expiring offers"| DB
  Customer -->|"Subscribe with customer JWT"| SSE["Tracking gateway · SSE"]
  SSE -->|"Read shared snapshots and route ETAs"| DB
  SSE -->|"Stream changed GPS, ETA and order status"| Customer
  API -->|"Send question for tool selection"| Gemini["Gemini"]
  Gemini -->|"Return one allowed tool name"| API
```

The API, worker timer and SSE gateway run in the same deployable process. The worker runs separately from the HTTP request. PostgreSQL itself holds the durable queue. A committed `READY` order with no rider is a job, and `retry_at` controls when it is due. On process startup, the worker resumes due jobs from the database.

## Data model

| Table or view | Main fields and relationships | Invariants and lookup paths |
| --- | --- | --- |
| `actors` | UUID, role, rider capacity, restaurant pickup point | A rider has a positive capacity. A restaurant has a pickup point indexed with GiST. |
| `orders` | UUID, customer, restaurant, optional rider, items and delivery JSON, total in paise, status, payment event and timestamps, dispatch retry and ETA target | Customer plus creation key is unique. Payment event ID is unique. Payment is required beyond PLACED except on cancellation. Picked up and delivered orders require a rider. Partial indexes cover due dispatch jobs and active rider load. |
| `rider_locations` | One row per rider, current PostGIS geography point, last-seen time, optional GPS sequence | The rider UUID is the primary key. Upsert replaces the latest point and rejects repeated or older sequence numbers. The GiST position index supports radius queries. |
| `offers` | UUID, order and rider foreign keys, offer time, expiry, closure and acceptance timestamps, search radius, distance and a small sample of closer riders | Partial unique indexes allow one open offer and one accepted offer per order. A live offer reserves a rider slot until expiry or closure. |
| `occupied_slots` | View of assigned active orders and current pending offers | A job moves from a pending slot to an assigned slot when accepted. Delivery or cancellation releases the slot. |
| `order_insights` | View of status, live ETA, preparation or delivery risk and observed delay reason | Shared by support and operations. Missing or stale GPS yields an unknown ETA. Terminal orders leave delay monitoring. |

The actor table has three separate foreign key relationships from an order. A customer can own many orders, a restaurant can prepare many orders, and a rider can deliver many orders over time. Each order can have many historical offers and at most one accepted offer.

```mermaid
erDiagram
  ACTORS ||--o{ ORDERS : "customer owns"
  ACTORS ||--o{ ORDERS : "restaurant prepares"
  ACTORS o|--o{ ORDERS : "rider delivers"
  ACTORS ||--o| RIDER_LOCATIONS : "rider sends"
  ORDERS ||--o{ OFFERS : "receives"
  ACTORS ||--o{ OFFERS : "rider receives"
```

## Order and payment flow

1. A customer creates an order with an idempotency key. A retry with identical input returns the same order. Reusing the key with different input returns `409`.
2. The mock provider signs the timestamp and raw request body with HMAC-SHA256. The webhook checks signature and age, matches the order total and records payment once. Replays return `409`.
3. The restaurant advances `PLACED → ACCEPTED → READY`. The restaurant can accept only after payment. The assigned rider advances `READY → PICKED_UP → DELIVERED`. Customers can cancel their own PLACED order. The owning restaurant or an admin can cancel through READY. A late payment on a cancelled order is flagged for reconciliation.

## Dispatch and live tracking

1. The worker takes up to 16 due order rows with `FOR UPDATE SKIP LOCKED`, so competing workers can claim different rows. PostGIS narrows the rider search to a radius. The usual radius is 3 km and increases to 5 or 8 km based on waiting time and local demand.
2. The search excludes riders with stale GPS or full capacity. Among compatible candidates it tries riders who have yet to receive the order first, then uses pickup distance. For a second job, it checks possible pickup and drop-off sequences and bounds additional estimated time to 300 seconds per order.
3. Creating an offer and accepting one both lock the rider row and recheck capacity. Acceptance locks the order and checks expiry after locking. The database records the winning rider and offer atomically. A newly attempted acceptance after the 30-second window returns `409`. A retry of a successful acceptance returns the existing assignment.
4. The SSE gateway verifies customer ownership and samples all active subscribers with a shared database read about every 750 ms. It sends changed snapshots. A location older than 60 seconds produces null location and ETA. Delivery sends zero seconds and closes the stream.

## AI support boundary

The customer must own the order before the support handler calls Gemini. An input-scope check returns a brief scope reply for unrelated questions and cancellation or refund requests before they reach the model. Gemini receives the support question and can choose `get_order` or `explain_delay`. The server rejects unknown tools, multiple calls and supplied arguments. It queries the order by the verified customer ID and validated order ID, then builds the reply from the database status, ETA and delay classification. Provider timeout or invalid output falls back to local intent matching. Support responses identify the routing source.

## Trade-offs

| Choice | Benefit | Limit |
| --- | --- | --- |
| PostgreSQL for orders and dispatch | One transaction protects assignments and capacity, and queued work survives restarts. | Dispatch and API traffic share the database. Retry polling adds some read load, and lock contention can delay offers. |
| Latest location only with a GiST index | GPS storage grows with rider count, and radius queries narrow the candidate set. | Historical traces and replay are outside this build. |
| Distance-based ETA and two-order routing | Works without a paid routing service and keeps the route search small. | Street layout and traffic are approximated. The ETA is an estimate. Route planning caps concurrent jobs at two and respects lower rider capacity. |
| SSE with shared snapshot polling | Simple one-way tracking with a catch-up snapshot on reconnect and one database read per polling interval per process. | Fast changes can merge into one update. Long-lived connections use server resources. |
| Gemini for tool selection and database-rendered answers | The model has a narrow role and the API can still answer when Gemini is unavailable. | Support covers order status and delay. Delay reasons describe observed signals, such as stale GPS or an estimate exceeding its target. |
| One free Render service, Neon and in-memory limits | Low-cost deployment with few operational dependencies. | Cold starts can delay initial requests. Rate counters are per process and reset on restart. The tested traffic reflects the competition simulation. |
| Evaluation actors and signed mock payments | Reviewers can exercise the complete flow with synthetic data. | Public sign-up, a real merchant catalog and real payment settlement are outside the competition build. |

## Verification

- The 14-test Neon suite covers ownership, validation, idempotency, payment forgery and replay, dispatch races, offer expiry, capacity, worker recovery, tracking, batching bounds and support guardrails.
- The final 300-order benchmark delivered all orders in 114 seconds with 100 moving riders, zero duplicate acceptances and at most two active orders per rider. The observed 95th percentile from sending READY to acceptance was 2.24 seconds. A separate 200-order simulation and a hosted presentation run also passed.

See the [API and setup guide](README.md) and the [public demo](https://tomato-parvvvv.onrender.com/demo).
