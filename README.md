# Tomato delivery API

Open this folder in Antigravity. Use the integrated terminal from the project root.

## Day 1

The API creates evaluation actors, signs their tokens and checks identity. PostgreSQL stores actors and PostGIS indexes restaurant pickup points. Dispatch and orders are scheduled for later days.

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
- `npm test` checks authentication, validation and a ten-metre PostGIS lookup. It creates a temporary schema inside a transaction and rolls back the changes. The test role needs permission to create schemas and enable PostGIS. PostGIS stays installed after the test.
- The Day 1 AI feasibility check used Gemini in AI Studio with a synthetic response. The model requested `get_order` and reported no ETA when given a null value. The order support API is planned for Day 5.

## Connect Antigravity to cloud PostgreSQL

Use Node 22.18+ and npm. Install dependencies with `npm ci`. Run `npm run check` to verify types. Development, integration tests and deployment use cloud storage.

For the server, supply a PostgreSQL database with PostGIS available. Copy `.env.example` to `.env`, set DATABASE_URL and generate a private JWT_SECRET with `openssl rand -hex 32`. Enable evaluation actors only for test environments. Use the direct Neon connection string (pooling off) with `sslmode=verify-full` for TLS certificate and hostname verification. Run `npm test` to exercise an isolated test schema. Run `npm run dev` and visit [Swagger UI](http://localhost:3000/docs).

On the cloud host run `npm ci --omit=dev` and `npm start`. Set the same variables in the hosting dashboard. Use a different JWT secret for each environment.

Keep credentials in the local environment. The evaluation endpoint creates synthetic users and must only use test data.
