# Tomato delivery API

Open this folder in Antigravity. Use the integrated terminal from the project root.

## Feature status

- [x] **M1 · API and access.** JWT roles, request validation, consistent errors, evaluation actor hook and Swagger at `/docs`.
- [x] **M2 · Orders.** Idempotent checkout, legal status transitions and role-specific cancellation.
- [x] **M3 · Rider location.** Latest-location upsert, PostGIS index, optional GPS sequence and 60-second offline cutoff.
- [x] **M4 · Dispatch.** Asynchronous database queue, nearest eligible rider, 30-second offers, safe expiry, capacity checks and race tests.
- [x] **M5 · Tracking.** Owner-only SSE with current order state, rider GPS and estimated time remaining.
- [x] **M6 · Mock payments.** Signed webhook, timestamp tolerance, replay rejection and payment-gated kitchen acceptance.
- [x] **M7 · AI support.** Live Gemini tool selection, owner-scoped database answers, delay classification and grounded fallback.
- [x] **G1 · Integration tests.** 14 tests against isolated Neon schemas, including parallel dispatch and acceptance.
- [x] **G2 · Load simulator.** Verified 200- and 300-order runs with 100 moving riders. The final 300-order run delivered all orders in 114 seconds with zero duplicate acceptances.
- [x] **Bonus · Dispatch.** Compatible two-order batching, wider search during local demand spikes and per-route rate limiting.
- [x] **Extra · Operations and demo.** Delay forecasts, admin metrics, dispatch history with observed skip reasons and a live one-button presentation.
- [ ] **Production onboarding and payments.** Real signup/login and payment settlement are outside the evaluation build. The live environment uses synthetic actors and mock payments.

See the [architecture diagram, data model and trade-offs](ARCHITECTURE.md).

## AI usage log

| Stage | Tool | How it was used | How the work was checked |
| --- | --- | --- | --- |
| Planning | OpenAI Codex | Broke the brief into milestones, reviewed edge cases and explained the code with the pizza walkthrough. The project author set the scope, chose the cloud services and exercised the Swagger flow. | Compared the plan with the required API contract and documented project decisions. |
| Backend implementation and testing | OpenAI Codex | Assisted with Fastify routes, PostgreSQL/PostGIS migrations, dispatch locking, SSE, test fixtures and the load simulator. | TypeScript check, Neon integration tests and 200/300-order Render simulations. |
| Support prototype and implementation | Google AI Studio, Gemini API and OpenAI Codex | Prototyped function calling with synthetic examples, then integrated Gemini as a selector for `get_order` and `explain_delay`. Codex assisted with authorization, output validation and fallback tests. | Tested forged tool calls and cross-customer access in Neon, and verified real Gemini and fallback responses on Render. |
| Demo and documentation | OpenAI Codex | Assisted with the one-button page, Render deployment and the README, architecture and walkthroughs. | Ran the hosted demo from checkout to delivery with SSE and three observed Gemini tool calls. |

At runtime, Gemini receives the customer question. The backend checks ownership, runs the allowed read-only lookup and writes the answer from current order data. Keys stay in private environment variables.

## Day 1

The API creates evaluation actors, signs their tokens and checks identity. PostgreSQL stores actors and PostGIS indexes restaurant pickup points. Orders and mock payments are available below. See Day 3 for live rider offers.

| Path | What to read here |
| --- | --- |
| server.ts | Startup, environment and database connection |
| src/app.ts | HTTP routes, authentication, errors and documentation |
| src/actors.ts | Input rules, actor creation and token issuance |
| migrations/001.sql | Actor storage and geographic index |
| test/day1.test.ts | API tests with cloud PostgreSQL and PostGIS |
| docs/day1.md | Guided walkthrough and scoring criteria |

## Try the deployed API

[Swagger UI](https://tomato-parvvvv.onrender.com/docs) · [OpenAPI JSON](https://tomato-parvvvv.onrender.com/docs/json) · [Database health](https://tomato-parvvvv.onrender.com/health)

The free Render service and Neon database run in Singapore. The first request after an idle period may need time to start the service. Use synthetic test data only.

1. In Swagger, expand POST `/api/eval/actors`, select **Try it out** and run the sample below.
2. Copy the first rider’s token. Select **Authorize**, paste the token alone and confirm.
3. Run GET `/api/me`. Compare its ID with that rider’s ID. The role should be `rider`.
4. Run GET `/api/admin/health`. Expect 403 because the rider has a valid token but lacks the admin role. Log out in Swagger and retry `/api/me` to see 401 for a missing token.

```json
{
  "riders": 1,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 28.6, "lng": 77.2 },
  "rider_capacity": 2
}
```

The server issues tokens for 24 hours. Only `ENABLE_EVAL=true` exposes the actor generator. The public hook never issues admin tokens. Every successful call creates fresh actors. See the [line-by-line walkthrough](docs/day1.md) for how the request reaches PostgreSQL.

## Verification

- `npm run check` checks TypeScript without generating JavaScript.
- `npm test` checks authentication, validation and a ten-metre PostGIS lookup. It creates an isolated cloud schema and drops it after each test. The test role needs permission to create schemas and enable PostGIS. PostGIS stays installed after the test.

## Day 2 • Order a pizza

[Read the line-by-line explanation](docs/day2.md). The public API uses synthetic actors and mock payments. The exercise uses integer paise and client-supplied unit prices because the brief supplies no menu. Tomato calculates the total.

1. Follow Day 1 to create actors. Authorize with the **customer** token.
2. POST `/api/orders` with a new `Idempotency-Key` such as `pizza-001`. Replace the restaurant ID below. Repeat the request to see the same ID. Changing the body with that key returns 409.
3. Copy the returned order ID. GET `/api/orders/{id}` shows PLACED and paid=false. Only the buyer, the selected restaurant, an assigned rider or an admin can read it.

```json
{
  "restaurant_id": "REPLACE_WITH_RESTAURANT_UUID",
  "items": [{"name":"Pizza","quantity":2,"price":15000}],
  "delivery": {"lat":28.6,"lng":77.2}
}
```

### Simulate the provider

Set `WEBHOOK_SECRET` in the private .env file to the competition test value. In the project terminal replace ORDER_UUID and use the returned total in paise. This example sends a mock payment to the public deployment. It uses Node’s built-in tools.

```bash
node --env-file=.env --input-type=module - ORDER_UUID 30000 <<'JS'
import { createHmac, randomUUID } from 'node:crypto'
const [order_id, amount] = process.argv.slice(2)
const body = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id, amount: Number(amount) } })
const t = Math.floor(Date.now() / 1000)
const digest = createHmac('sha256', process.env.WEBHOOK_SECRET).update(t + '.' + body).digest('hex')
const headers = { 'Content-Type': 'application/json', 'X-Signature': 't=' + t + ',v1=' + digest }
const response = await fetch('https://tomato-parvvvv.onrender.com/api/payments/webhook', { method: 'POST', headers, body })
console.log(response.status, await response.json())
JS
```

The command loads the secret, reads your two arguments, builds one event with a fresh ID, gets the current time in seconds, signs time + dot + body, attaches the signature, posts those exact bytes and prints the reply. The server allows five minutes of clock difference. A bad signature returns 401, an incorrect amount 400 and a replay 409.

### Let the restaurant cook

GET the order again. Payment sets paid=true while the kitchen still sees PLACED. Switch Swagger authorization to the **restaurant** token. POST `/api/orders/{id}/status` with `{"status":"ACCEPTED"}` and then `{"status":"READY"}`. A skipped step returns 409. Only the assigned rider can advance READY → PICKED_UP → DELIVERED. Use the Day 3 flow below to assign a rider.

Use `{"status":"CANCELLED"}` as the customer while PLACED, or the restaurant or admin through READY. A late payment records receipt and flags reconciliation. Cancellation stays final. Refunds are outside the mock provider contract.

## Day 3 • Dispatch a rider

[Follow one order through the worker and SQL](docs/day3.md). Use the same restaurant, order and customer as Day 2. Create two riders with capacity two and keep their IDs and tokens.

1. Before READY, authorize each rider in [Swagger](https://tomato-parvvvv.onrender.com/docs). POST `/api/riders/{id}/location` with `{"lat":28.601,"lng":77.2}` for the first rider and `{"lat":28.61,"lng":77.2}` for the second. These examples assume a restaurant at 28.6, 77.2. Keep sending the latest point every five seconds. Optional increasing integer `seq` values let the server ignore repeated or older readings.
2. As the restaurant, mark the paid, accepted order READY. This queues it. A separate timer in the web service runs the PostgreSQL worker. It resumes pending jobs on startup.
3. Authorize the nearest rider and GET `/api/riders/{id}/offers`. Look for your order in `{"offers":[{"offer_id":"…","order_id":"…"}]}`. Each live offer reserves a slot. The standard search uses a 3 km radius, with wider searches during surges. After 60 seconds without a fresh ping, a rider becomes ineligible.
4. POST `/api/riders/{id}/offers/{offerId}/accept` with that rider’s token and no body. A successful retry returns the same assignment. To test expiry, ignore the first offer and look for the next rider’s offer after 30 seconds. The expired ticket returns 409.
5. Use the winning rider’s token for PICKED_UP and then DELIVERED through the status route. Delivery and cancellation free capacity. The customer can verify the rider ID by reading the order.

Run `npm test` with the Neon settings below. The Day 3 tests race two workers and fill 200 slots with 300 ready orders. Day 5 adds the full moving-rider simulation.

## Day 4 • Live tracking and shared routes

Run `node --env-file=.env simulate.mjs` from the project root with the competition webhook key configured. This sends two synthetic paid orders to the public API and moves one rider twice. It prints remaining seconds and checks that both deliveries complete. [Follow the code line by line](docs/day4.md).

### Watch your order

Use the buyer token and order ID from Day 2. Set CUSTOMER_TOKEN and ORDER_ID in the terminal. Open a second terminal for this stream while the rider moves.

```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "https://tomato-parvvvv.onrender.com/api/orders/$ORDER_ID/track"
```

GET `/api/orders/{id}/track` uses server-sent events (SSE). A hypothetical update looks like this.

```text
event: order
data: {"id":"order-uuid","status":"PICKED_UP","rider_id":"rider-uuid","seen_at":"2026-12-24T06:30:00Z","location":{"lat":28.61,"lng":77.2},"eta_seconds":150}
```

The stream sends a current snapshot, then changed snapshots sampled every 750 ms. Quick intermediate changes can merge into one update. Heartbeats arrive every 15 seconds. Reconnect with the buyer token for a fresh snapshot. Missing or stale GPS gives null location and ETA. Delivery gives zero seconds. Cancellation and delivery end the stream.

### Dispatch and limits

- GET `/api/riders/{id}/route` uses the assigned rider’s token. Stops contain order_id, action and cumulative seconds. An active route has at most two orders, subject to rider capacity. Compare both deliveries against solo estimates at offer and acceptance. The maximum extra time is 300 seconds per order. ETA uses 1.25 × straight-line distance, 25 km/h and 30 seconds per stop.
- The worker normally searches 3 km. It expands to 5 km when nearby due orders exceed free slots by three or after five seconds. It expands to 8 km for a shortage of eight or after 15 seconds. Older due orders go first.
- Per ten-second window, each API process allows 12 GPS writes, four support questions and 300 requests per other route and method, keyed by authenticated actor or the request IP for anonymous calls. On HTTP 429 wait the number of seconds in Retry-After. Counters reset on restart.

## Day 5 • Support, operations and cloud load test

For the one-button presentation, open the [live Render demo](https://tomato-parvvvv.onrender.com/demo) and click **Run pizza demo**. Each step follows a successful API response. Live ETA comes from the tracking stream. The shared demo allows one run at a time and up to six starts per ten minutes. For local development, run `npm run dev` and open [the local demo](http://127.0.0.1:3000/demo). [Read how the presentation works](docs/demo.md).

For a terminal walkthrough with one pizza, run this in Antigravity's terminal. It creates test identities, pays for the order with a signed mock webhook, assigns a rider, streams location and ETA updates, and shows three support calls. The script prints the tool and routing source for each support call. It keeps tokens, signatures and keys out of the output.

```bash
node --env-file=.env simulate.mjs --demo
```

If the cloud service uses local support routing, you can run the demo against the development API with the existing Neon and Gemini settings. Start `npm run dev` in one terminal, then run `TOMATO_API=http://127.0.0.1:3000/api node --env-file=.env simulate.mjs --demo` in a second terminal.

Follow your pizza from support through dispatch and read each new file with the [Day 5 walkthrough](docs/day5.md).

Use the buyer's bearer token to POST `/api/support/ask` with `{"order_id":"ORDER_UUID","question":"Why is my pizza late?"}`. The API returns `answer`, `tool`, `source` and `order` with status, ETA and delay evidence. Try “Where is my order?” with the same ID. Another buyer gets 404. If configured, the free Gemini model receives the question and picks one read-only tool. Tomato checks ownership and renders the answer from PostgreSQL. Use synthetic questions without personal information. Unrelated questions and requests to cancel or refund receive a scope reply with null tool and order fields before any model call. Supported questions still work with local matching when the model is offline or returns an invalid call.

With a trusted admin JWT, GET `/api/admin/operations` for live rider, backlog, delay and dispatch time metrics. GET `/api/admin/orders/{id}/dispatch-history` for a single order's real offers and last unsuccessful search. Evaluation never issues admin tokens.

Run the default simulation or the evaluation-sized run with these commands. By default both target the public Render API and create synthetic actors and orders.

```bash
node --env-file=.env load.mjs
node --env-file=.env load.mjs 300
```

Set `TOMATO_API` to a different base ending in `/api` to test another deployment. Set `GEMINI_API_KEY` privately in the server environment for live classification. The optional `GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`.

## Connect Antigravity to cloud PostgreSQL

Use Node 22.18+ and npm. Install dependencies with `npm ci`. Run `npm run check` to verify types. Development, integration tests and deployment use cloud storage.

For the server, supply a PostgreSQL database with PostGIS available. Copy `.env.example` to `.env`, set DATABASE_URL and WEBHOOK_SECRET, then generate a private JWT_SECRET with `openssl rand -hex 32`. Enable evaluation actors only for test environments. Use the direct Neon connection string (pooling off) with `sslmode=verify-full` for TLS certificate and hostname verification. Run `npm test` to exercise an isolated test schema. Run `npm run dev` and visit [Swagger UI](http://localhost:3000/docs).

On the cloud host run `npm ci --omit=dev` and `npm start`. Set the same variables in the hosting dashboard. Use a different JWT secret for each environment.

Keep credentials in the local environment. The evaluation endpoint creates synthetic users and must only use test data.
