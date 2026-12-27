# Tomato Live

Tomato Live is an Express and MongoDB backend for restaurant ordering, payment
webhooks, rider location and dispatch, live order tracking, and AI-assisted
customer support. Open the interactive API reference at `GET /docs`.

## Project handbook

For the detailed, evidence-based guide to setup, API contracts, module
connections, data models, dispatch, SSE, AI support, tests, and interview
preparation, start at the [Project Master Guide](docs/PROJECT_MASTER_GUIDE.md).
The detailed 16-chapter `project-handbook/` folder is local-only and is
intentionally excluded from GitHub by `.gitignore`. A plain-text edition is available at
[docs/TOMATO_LIVE_COMPLETE_GUIDE.txt](docs/TOMATO_LIVE_COMPLETE_GUIDE.txt).
The handbook marks live MongoDB/Redis, provider, simulator, and deployment
behavior as unverified wherever it was not actually tested.

## Features

- JWT authentication and role-based authorization for customers, restaurants,
  riders, and admins.
- Customer order creation with server-calculated menu pricing and
  `Idempotency-Key` protection.
- HMAC-SHA256 payment webhook verification using the original request bytes,
  timestamp freshness, constant-time comparison, replay protection, and
  transactional payment/order updates.
- Rider location upserts as GeoJSON Points, fresh-location filtering, and
  MongoDB geospatial search.
- Transactional outbox publication to BullMQ/Redis and a separate dispatch
  worker with capacity reservation, bounded retries, expiring offers, and
  concurrency-safe acceptance.
- Customer-owned SSE tracking with Redis Pub/Sub and Haversine ETA estimates.
- OpenAI Responses API tool calling grounded in owned MongoDB order data.
- An explicitly gated evaluation actor endpoint and a bounded local-only
  load/dispatch simulator.

## Technology

- Node.js, Express 5, Mongoose 9, MongoDB
- Redis, BullMQ, ioredis
- JWT, bcryptjs, Zod
- OpenAI Node.js SDK
- Jest, Node.js test runner, Supertest
- OpenAPI 3 and Swagger UI Express

## Prerequisites

- Node.js **20.19 or newer, below 27** (the supported range in
  `package.json`; required by the MongoDB driver and bounded for Render).
- npm.
- MongoDB configured as a replica set for transactions.
- Redis for BullMQ, outbox publishing, and tracking Pub/Sub.
- OpenAI credentials only if the AI support endpoint will be used.

## Install

```powershell
npm ci
```

The application reads configuration from process environment variables; it
does not load a `.env` file. Use [`.env.example`](./.env.example) as a variable
template and inject the values into each process environment or a secret
manager. Replace all secret placeholders; never commit real credentials.

## MongoDB

Transactions are used for order creation/status changes, payment handling, and
dispatch. A standalone MongoDB server is insufficient; use a replica set.
For a local single-node replica set, create a database directory and start
MongoDB with:

```powershell
New-Item -ItemType Directory -Force C:\data\tomato-live | Out-Null
mongod --replSet rs0 --dbpath C:\data\tomato-live --bind_ip 127.0.0.1
```

In another terminal, initialize it once:

```powershell
mongosh --eval "rs.initiate()"
```

Use a replica-set URI such as
`mongodb://127.0.0.1:27017/tomato_live?replicaSet=rs0`.

## Redis

Install and start a local Redis-compatible service, then configure
`REDIS_URL`, for example `redis://127.0.0.1:6379`. Do not expose Redis directly
to the public internet.

## Environment variables

| Variable | Required | Default / purpose |
|---|---:|---|
| `MONGODB_URI` | Yes | MongoDB replica-set connection string. |
| `REDIS_URL` | For queue/tracking | `redis://127.0.0.1:6379` when omitted by Redis config. |
| `PORT` | No | API listen port; defaults to `3000`. |
| `JWT_SECRET` | Yes | At least 32 bytes; signs and verifies access tokens. |
| `JWT_EXPIRES_IN` | No | JWT lifetime; defaults to `1h`. |
| `PAYMENT_WEBHOOK_SECRET` | For payments | HMAC secret used to verify payment provider webhooks. |
| `AI_API_KEY` | For AI support | OpenAI API key; never put the actual value in source control. |
| `AI_MODEL` | For AI support | OpenAI model name. |
| `ENABLE_EVAL_ENDPOINT` | No | Must equal `true` to enable evaluation actors. When enabled, the endpoint can write synthetic actors to production/Atlas databases; keep false unless that is explicitly intended. |
| `ALLOW_REMOTE_TEST_DATABASES` | No | Test-only opt-in for a dedicated remote MongoDB URI whose database name contains a test/development marker; never use production. |
| `NODE_ENV` | No | Use `development`, `test`, or `production` as appropriate. |
| `RIDER_SEARCH_RADIUS_METERS` | No | Nearby/dispatch search radius; dispatch defaults to 5,000 metres. |
| `ETA_AVERAGE_SPEED_KMH` | No | Straight-line ETA speed; defaults to 25 km/h. |
| `ETA_DELAY_BUFFER_MINUTES` | No | ETA buffer; defaults to 2 minutes. |
| `DISPATCH_RETRY_DELAY_MS` | No | Initial no-rider retry delay; defaults to 15,000 ms. |
| `DISPATCH_MAX_RETRIES` | No | Bounded dispatch attempts; defaults to 10. |
| `DISPATCH_WORKER_CONCURRENCY` | No | Worker concurrency; defaults to 5. |
| `OUTBOX_POLL_MS` | No | Outbox polling period; defaults to 1,000 ms. |
| `OUTBOX_BATCH_SIZE` | No | Outbox batch size; defaults to 20. |
| `OUTBOX_MAX_ATTEMPTS` | No | Maximum outbox attempts; defaults to 10. |
| `OUTBOX_RETRY_CAP_MS` | No | Maximum outbox backoff; defaults to 60,000 ms. |
| `OFFER_RECOVERY_INTERVAL_MS` | No | Pending offer recovery period; defaults to 10,000 ms. |
| `SUPPORT_PAYMENT_DELAY_MINUTES` | No | Delay classification threshold; defaults to 5 minutes. |
| `SUPPORT_PREPARATION_DELAY_MINUTES` | No | Restaurant preparation threshold; defaults to 20 minutes. |
| `SUPPORT_RIDER_DELAY_MINUTES` | No | Rider delivery threshold; defaults to 30 minutes. |
| `SUPPORT_LOCATION_STALE_SECONDS` | No | Delay classification location freshness; defaults to 60 seconds. |

The simulator has separate `SIMULATOR_*` settings documented in
[docs/simulator.md](./docs/simulator.md).

## Run the services

Run each process in a separate terminal with the same database/Redis
environment:

```powershell
npm run start:api
npm run start:outbox
npm run start:worker
```

- API: Express HTTP routes.
- Outbox: publishes committed outbox records to BullMQ.
- Worker: consumes dispatch and offer-timeout jobs.

Swagger UI is at `http://localhost:3000/docs`.
The unauthenticated liveness endpoint is `GET http://localhost:3000/health`;
it reports whether the API process is responding, not whether MongoDB or Redis
is healthy.

## Authentication

Registering publicly creates a **customer** account only. Privileged roles
cannot be selected in the registration request. Log in to receive a JWT and
send it as `Authorization: Bearer <JWT>` on protected endpoints.

```powershell
$login = Invoke-RestMethod `
  -Method Post `
  -Uri http://localhost:3000/api/auth/login `
  -ContentType 'application/json' `
  -Body '{"email":"customer@example.test","password":"<your-test-password>"}'
$token = $login.token
```

There are no committed test passwords or default admin credentials. For local
testing, use `POST /api/eval/actors` against a disposable test/development
MongoDB database with `ENABLE_EVAL_ENDPOINT=true`. The endpoint returns
role-specific JWTs; use those returned tokens rather than trying to log in
(evaluation passwords are random and not returned). The flag is the enablement
guard in every environment, including production and MongoDB Atlas. Enabling it
creates synthetic actor data in the configured database, so do so only when
that write is explicitly intended.

Evaluation restaurants include available menu items. Use a customer token from
the actors response to discover their IDs:

```powershell
$restaurantId = $actors.restaurants[0].id
$customerToken = $actors.customers[0].token
Invoke-RestMethod `
  -Uri "http://localhost:3000/api/eval/restaurants/$restaurantId/menu" `
  -Headers @{ Authorization = "Bearer $customerToken" }
```

Example evaluation request (the actor tokens in the response are sensitive;
do not paste them into logs or commit them):

```powershell
$actors = Invoke-RestMethod `
  -Method Post `
  -Uri http://localhost:3000/api/eval/actors `
  -ContentType 'application/json' `
  -Body '{"riders":2,"restaurants":1,"customers":2,"run_id":"local-check","near":{"lat":22.7196,"lng":75.8577},"rider_capacity":2}'
```

## API examples

Create an order using the customer token and a real restaurant/menu item ID.
The total is calculated by the server; clients cannot submit a trusted total.

```powershell
$order = Invoke-RestMethod `
  -Method Post `
  -Uri http://localhost:3000/api/orders `
  -Headers @{ Authorization = "Bearer $token"; 'Idempotency-Key' = 'customer-order-001' } `
  -ContentType 'application/json' `
  -Body '{"restaurantId":"<restaurant-id>","items":[{"menuItemId":"<menu-item-id>","quantity":1}],"deliveryLocation":{"lat":22.7196,"lng":75.8577}}'
```

For a rider location ping, use that rider's JWT:

```powershell
Invoke-RestMethod `
  -Method Post `
  -Uri 'http://localhost:3000/api/riders/<rider-id>/location' `
  -Headers @{ Authorization = 'Bearer <rider-jwt>' } `
  -ContentType 'application/json' `
  -Body '{"lat":22.7196,"lng":75.8577}'
```

Payment webhooks must use `POST /api/payments/webhook` with the exact JSON body
signed as `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, timestamp + "." + rawBody)` and
header `X-Signature: t=<unix-seconds>,v1=<hex-digest>`. Do not copy a signature
from an example; it is body- and timestamp-specific.

For live tracking, API clients should use `fetch()` streaming with the JWT in
the Authorization header; browser `EventSource` cannot set that header:

```javascript
const response = await fetch(`/api/orders/${orderId}/track`, {
  headers: { Authorization: `Bearer ${token}` },
});
const reader = response.body.getReader();
```

The complete request/response definitions are in Swagger at `/docs`.

## Testing and current results

Run all tests with:

```powershell
npm test
```

Or run the Jest/Supertest suites and retained Node suites separately:

```powershell
npm run test:jest
npm run test:legacy
```

Tests that exercise MongoDB transactions require `MONGODB_URI` to point to a
replica set. BullMQ and live tracking integrations also require `REDIS_URL`.
When those services are absent, the integration suites skip those cases; unit
tests do not establish database concurrency safety.

Integration test helpers refuse to run with `NODE_ENV=production` and, by
default, accept only loopback MongoDB hosts. Remote testing requires the
explicit `ALLOW_REMOTE_TEST_DATABASES=true` opt-in and a test-marked database
name in the URI. Tests create unique `*_test_*` databases and drop only the
database they created; never point them at production infrastructure.

**Latest verified run:** after `npm ci`, Jest/Supertest completed 11 suites
with 38 passed and 3 skipped; retained Node suites completed with 15 passed
and 7 skipped. Combined: **53 passed, 10 skipped, 0 failed**. All changed
JavaScript files passed `node --check`, both Render YAML files parsed and
passed shape checks, and the 100-rider/300-order simulator dry run passed.
`MONGODB_URI` and `REDIS_URL` were not configured, so the service-backed tests
and live service startup remain unverified. Unit tests do not establish
database concurrency safety. See
[tests/test-report.md](./tests/test-report.md) for the recorded test details.

The load simulator and safe test prerequisites are documented in
[docs/simulator.md](./docs/simulator.md). A dry run validates configuration;
performance results are only produced after a real run and are never
fabricated.

## Deployment

### Render (native Node.js, no Docker)

The repository includes a [`render.yaml`](./render.yaml) Blueprint defining
one Node.js web service (`npm run start:api`) and two Node.js background
workers (`npm run start:outbox` and `npm run start:worker`). Each runs
`npm ci`; the API health check uses `/health`. The API binds to `0.0.0.0` and
Render's injected `PORT`. API health is a liveness check; it does not verify
Atlas or Redis connectivity.

Before deploying:

1. Create a MongoDB Atlas cluster configured as a replica set and a Redis
   service reachable from Render. Allow the Render service egress/network
   access in each provider's access controls. Use TLS for Redis when offered.
2. Connect the repository to Render and create services from `render.yaml`.
   The Blueprint shares `NODE_ENV`, generated JWT/payment secrets, and runtime
   defaults through a Render environment group. `ENABLE_EVAL_ENDPOINT` is
   false by default.
3. Provide the same Atlas `MONGODB_URI` and Redis `REDIS_URL` for each of the
   three services when Render prompts for the `sync: false` variables. They
   are deliberately not committed. Render Blueprints do not support
   `sync: false` values in environment groups; you may instead manage them in a
   Render environment group through the dashboard and link that group to all
   three services.
4. Use an Atlas URI with credentials URL-encoded as needed and the correct
   database name. Use the Redis provider's TLS URL (`rediss://...`) when
   applicable. Confirm both providers' IP/network allowlists admit Render.
5. Keep `ENABLE_EVAL_ENDPOINT=false` unless synthetic actor creation in the
   production database is explicitly intended. The application permits the
   endpoint in production when the flag is true.
6. Set `AI_API_KEY` in the API service only if AI support is required. Set
   `AI_MODEL` if selecting a specific supported model.

Render supplies these service environment variables to each process. The
checked-in [`.env.example`](./.env.example) is a local development template,
not a file loaded by the application. Never commit real credentials.

### Separate Render Free demo

For a low-volume demonstration, the repository also includes
[`render-free.yaml`](./render-free.yaml). It creates exactly one Free Node.js
web service and runs the API, Outbox processor, and dispatch worker together
with `npm run start:free`. This is separate from the production
[`render.yaml`](./render.yaml), which remains the three-service production
deployment. Do not replace or reconfigure a production deployment to use the
demo blueprint.

To create the demo, select `render-free.yaml` as the Blueprint file in Render.
Provide the Atlas replica-set URI and a reachable Redis URL in the Render
Dashboard when prompted. Use a disposable demo database where practical,
ensure Atlas/network rules allow the Render service, and keep MongoDB and Redis
in a compatible region. The Blueprint requests Render's `free` plan, but
account-level identity or payment-card prompts are controlled by Render and
cannot be guaranteed by repository configuration. The blueprint generates JWT
and payment secrets. Never put provider credentials or evaluation webhook
values in repository files, logs, or chat. `ENABLE_EVAL_ENDPOINT` defaults to
false. If synthetic
actors are needed for evaluation, change that variable only in the demo
service's Render Dashboard and understand that actor creation writes to the
configured database.

The combined process connects MongoDB, starts and verifies the dispatch
worker, performs bounded startup recovery for eligible initial READY orders,
starts Outbox polling, and only then binds HTTP on `0.0.0.0:$PORT`. Shutdown
stops HTTP acceptance and Outbox polling, drains/closes the worker and queue,
closes tracking Redis connections, then disconnects MongoDB. `/health` is
process liveness only; it is not a MongoDB/Redis readiness check.

This is a demo option, not a production substitute. Render Free services can
sleep or be resource-constrained, causing slow first requests, delayed jobs,
and interrupted in-memory SSE streams. Redis/BullMQ is required for dispatch
and tracking; use a Redis service reachable from Render and check that its
plan/limits meet the demo's needs. Startup recovery is deliberately bounded to
100 initial READY orders and pending offer timeouts. It does not reconstruct
lost retry counters for `RETRY_WAIT` jobs if Redis data is lost, so Redis
persistence and service-backed recovery must be verified before relying on
the demo for real orders.

To return to the production layout, keep the production Blueprint on
[`render.yaml`](./render.yaml) and its three separate services. Do not copy
production environment values into source files or into the demo blueprint.

### Other deployment platforms

1. Deploy MongoDB as a replica set and Redis on private network segments.
2. Provide `MONGODB_URI`, `REDIS_URL`, JWT/payment secrets, and optional AI
   credentials through the deployment platform's secret manager.
3. Deploy the API, outbox processor, and dispatch worker as separate
   processes or services. Scale workers independently and monitor failures.
4. Keep `ENABLE_EVAL_ENDPOINT` unset/false by default. Do not log prompts,
   tokens, webhook bodies, or secrets.

## Feature completion status

| Feature | Code status | Verification caveat |
|---|---|---|
| JWT auth and role checks | Implemented | Jest/Supertest coverage passes. |
| Orders, pricing, idempotency, state transitions | Implemented | Replica-set transaction cases were skipped without MongoDB. |
| Signed payment webhook | Implemented | Replica-set replay/concurrent-delivery cases require MongoDB. |
| Rider location and geospatial search | Implemented | MongoDB-backed freshness/search cases require MongoDB. |
| Outbox, BullMQ, dispatch, offers and capacity guards | Implemented | Real MongoDB/Redis concurrency suite was skipped in the latest run. |
| SSE tracking and ETA | Implemented | Live Redis Pub/Sub integration was skipped without Redis/MongoDB. |
| AI support tool calling | Implemented | Live provider calls are not part of the current test run; mocked provider and DB tests are separate. |
| Evaluation/load simulator | Implemented | The latest real run could not start because local MongoDB was unavailable; no performance result is claimed. |
| Swagger UI and API reference | Implemented | `GET /docs` and the embedded spec endpoint are covered by Jest. |

## AI usage log

The customer-support feature uses the OpenAI Responses API with an allowlisted
set of backend tools. Order facts, location, ETA, and delay classifications
are fetched from owned database records; the model is not given arbitrary
database access. The current application does not persist per-request prompts,
model responses, or token usage. Provider/tool failures log limited status and
error-code metadata; no API key or payment secret is intentionally logged.

AI assistance was used during development and documentation of this project.
No live customer AI request was made while preparing these docs.
