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

## Connect Antigravity to cloud PostgreSQL

Use Node 22.18+ and npm. Install dependencies with `npm ci`. Run `npm run check` to verify types. Development, integration tests and deployment use cloud storage.

For the server, supply a PostgreSQL database with PostGIS available. Copy `.env.example` to `.env`, set DATABASE_URL and generate a private JWT_SECRET with `openssl rand -hex 32`. Enable evaluation actors only for test environments. Use the provider’s TLS connection URL. Run `npm test` to exercise an isolated test schema. Run `npm run dev` and visit [Swagger UI](http://localhost:3000/docs).

On the cloud host run `npm ci --omit=dev` and `npm start`. Set the same variables in the hosting dashboard. Use a different JWT secret for each environment.

Keep credentials in the local environment. The evaluation endpoint creates synthetic users and must only use test data.
