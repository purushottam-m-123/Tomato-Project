# Tomato Live Architecture

For the complete 16-chapter implementation and verification handbook, see
[docs/PROJECT_MASTER_GUIDE.md](docs/PROJECT_MASTER_GUIDE.md). It documents
the current API contracts, source-file connections, integration-test limits
and deployment prerequisites without treating unverified services as proven.

## System overview

```mermaid
flowchart LR
  Client[Customer / Restaurant / Rider clients] -->|HTTP + JWT| API[Express API]
  API --> Mongo[(MongoDB replica set)]
  API -->|publish committed tracking events| PubSub[(Redis Pub/Sub)]
  API -->|SSE stream| Client
  Mongo -->|OutboxEvent polling| Outbox[Outbox processor]
  Outbox -->|idempotent jobs| Queue[(BullMQ / Redis)]
  Queue --> Worker[Dispatch worker]
  Worker -->|transactions / offer updates| Mongo
  Worker -->|tracking events after commit| PubSub
  Worker -->|offer timeout jobs| Queue
  Support[Support module] -->|allowlisted tool calls| Mongo
  Support -->|Responses API| OpenAI[OpenAI]
  API --> Support
```

MongoDB is the source of truth for orders, payments, riders, offers, and
outbox events. Redis transports background jobs and cross-process tracking
events; it is not the authoritative store for assignment state.

`GET /health` is an unauthenticated process-liveness check and does not probe
MongoDB, Redis, or OpenAI. The API connects to MongoDB before it starts
listening. Runtime configuration comes from process environment variables;
`.env.example` documents the variables but is not loaded by the application.

## Request and event lifecycles

### HTTP request

1. Express mounts the route, including route-specific raw parsing for the
   payment webhook before ordinary JSON parsing.
2. Authentication middleware validates the JWT and attaches the actor.
3. Role, ownership, and request-shape checks run before service mutations.
4. The service reads/writes MongoDB. Multi-document invariants use MongoDB
   transactions and conditional updates; transaction operations on a shared
   session are sequential.
5. The controller returns a response only after the service has succeeded.

### READY order to rider offer

```mermaid
sequenceDiagram
  participant Restaurant
  participant API
  participant Mongo as MongoDB transaction
  participant Outbox
  participant Redis as BullMQ / Redis
  participant Worker
  participant Rider
  Restaurant->>API: mark order READY
  API->>Mongo: update order + insert OutboxEvent
  Mongo-->>API: commit
  API-->>Restaurant: success
  Outbox->>Mongo: claim pending outbox record
  Outbox->>Redis: publish idempotent dispatch job
  Worker->>Mongo: validate READY/unassigned order
  Worker->>Mongo: find eligible nearest rider
  Worker->>Mongo: reserve slot + create pending offer (transaction)
  Worker->>Redis: enqueue 30-second timeout
  Rider->>API: accept offer
  API->>Mongo: atomically assign rider, move counters, accept offer
```

The HTTP request that marks an order READY does not run rider dispatch.
Persisting the status and outbox record in one transaction means a committed
READY event remains discoverable after a process crash. Outbox publication and
worker execution are idempotent, so retries do not rely on exactly-once message
delivery.

## Folder responsibilities

| Path | Responsibility |
|---|---|
| `src/api.js` | Express setup, `/health`, middleware, Swagger UI, and API startup. |
| `src/modules/*` | Feature routes, controllers, and service logic. |
| `src/models/` | Mongoose schemas, indexes, and persisted domain entities. |
| `src/config/` | MongoDB, Redis, authentication, and runtime configuration. |
| `src/queues/` | BullMQ queue definitions and producer utilities. |
| `src/worker.js` | Separate background worker process startup and shutdown. |
| `src/outbox.js` | Outbox polling/publishing process. |
| `src/docs/swagger.js` | OpenAPI schema and Swagger UI configuration. |
| `src/utils/` | Shared utilities such as ETA calculation. |
| `scripts/` | Local operational scripts, including the bounded simulator. |
| `tests/` | Jest/Supertest, service-backed integration, and legacy Node tests. |

`npm run start:api`, `npm run start:outbox`, and `npm run start:worker` are
separate processes. Each requires `MONGODB_URI`; the worker and outbox also
need Redis for queue publication/consumption. `REDIS_URL` defaults to local
Redis when unset.

## Render deployment modes

The production [`render.yaml`](render.yaml) Blueprint keeps the API, Outbox,
and dispatch worker in three services. The optional
[`render-free.yaml`](render-free.yaml) demo Blueprint defines one Free web
service; `src/free.js` owns the combined lifecycle without changing the
production startup commands.

The combined entrypoint validates required environment variables, connects
MongoDB, creates the existing dispatch worker and waits for it to be ready,
recovers a bounded batch of eligible initial READY orders, starts the existing
Outbox processor, and then listens on `0.0.0.0` and `PORT`. Its shutdown is
single-flight and attempts every cleanup step: stop HTTP acceptance and
Outbox polling, close dispatch worker and queue, close tracking connections,
and disconnect MongoDB. API liveness at `/health` does not prove that the
database, Redis, worker, or Outbox is healthy.

Startup recovery is intentionally conservative: it only queues up to 100
paid, initially READY orders with no active assignment, pending offer, or
unprocessed READY outbox event. Pending-offer timeout recovery is also capped
at 100 per pass. A retry count for `RETRY_WAIT` jobs currently lives in
BullMQ/Redis rather than MongoDB, so the combined entrypoint must not recreate
those jobs with a reset retry count after Redis data loss. For durable
production operation, retain the separate production services and verify
MongoDB replica-set, Redis persistence, networking, and provider limits.

The Free demo uses existing Atlas and Redis connection values entered through
Render's Dashboard; secrets and evaluation webhook values are never stored in
the Blueprint. Its evaluation endpoint is off by default. Free-tier sleep and
resource limits can delay jobs and interrupt in-memory SSE sessions, so it is
not an availability or performance guarantee.

## Data relationships

```mermaid
erDiagram
  USER ||--o{ ORDER : places
  RESTAURANT ||--o{ ORDER : receives
  ORDER ||--o| PAYMENT : has
  ORDER ||--o{ ORDER_EVENT : records
  ORDER ||--o{ OFFER : receives
  RIDER ||--o| RIDER_LOCATION : reports
  RIDER ||--o{ OFFER : receives
  RIDER ||--o{ ORDER : assigned_to
  ORDER }o..o{ OUTBOX_EVENT : emits
  USER ||--o{ IDEMPOTENCY : owns
  IDEMPOTENCY }o..o| ORDER : resolves_to
```

`Restaurant` menu entries are embedded. `RiderLocation` is a single mutable
location document per rider. Webhook event IDs are held in a separate event
collection with a unique index to reject replay. Outbox records are linked to
domain changes through their event type and payload rather than a foreign-key
constraint.

## Order lifecycle

The order status and dispatch state are distinct. A typical lifecycle is:

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: payment succeeded; restaurant accepts
  ACCEPTED --> READY: restaurant prepares order
  READY --> PICKED_UP: assigned rider collects
  PICKED_UP --> DELIVERED: delivery completed
  PLACED --> CANCELLED: permitted cancellation
  ACCEPTED --> CANCELLED: permitted restaurant/admin cancellation
  READY --> CANCELLED: permitted cancellation policy
```

An order cannot transition to `ACCEPTED` while payment is pending. A
successful payment webhook updates payment/order payment state transactionally.
Marking an order READY also persists an outbox event. Dispatch status (such as
waiting, offering, assigned, or exhausted) tracks rider assignment independently
of the customer-facing order status.

## Payment webhook verification

`POST /api/payments/webhook` uses route-specific raw-body parsing so signature
verification uses the exact received request bytes rather than re-serialized
JSON.

1. Require `X-Signature` with `t=<unix timestamp>,v1=<hex digest>`.
2. Reject malformed or stale timestamps.
3. Compute `HMAC-SHA256(secret, timestamp + "." + originalRawRequestBody)`.
4. Compare equal-length digest buffers with `crypto.timingSafeEqual`.
5. Validate the event type and required data shape.
6. In a MongoDB transaction, verify the order and exact stored total, insert
   the unique event ID, and update payment/order states.
7. A duplicate event ID or concurrent duplicate transaction cannot apply the
   payment a second time; invalid signature, amount, order, and stale timestamp
   are rejected.

The signing secret and payment details are not written to logs. `ACCEPTED`
remains gated on successful payment even if a client tries to skip the webhook
flow.

## Rider location ingestion

`POST /api/riders/:id/location` requires a rider JWT and the authenticated
rider must own `:id`. Coordinates are range-validated and persisted as a
GeoJSON Point in `[longitude, latitude]` order. A `2dsphere` index enables
MongoDB geospatial operations. Each ping upserts the rider's existing location
document and updates `lastSeenAt`; it does not append an unlimited location
history or mutate the main order document.

Dispatch and nearby-rider queries filter `lastSeenAt` against the freshness
window (60 seconds), alongside rider activity/availability and capacity.
Freshness is checked at query time rather than relying on TTL deletion, which
cannot enforce an exact offline boundary. `$near` returns candidates by
geographic distance; configured radius and eligibility filters constrain the
candidate set. A successful ping can publish a rider location event for the
rider's active assigned order.

## Dispatch algorithm and concurrency

1. A worker receives a dispatch job and loads the order.
2. It exits idempotently if the order is absent, not READY, already assigned,
   or not eligible for dispatch.
3. It queries nearby riders using the GeoJSON index and excludes stale,
   inactive, or otherwise unavailable riders.
4. It checks capacity using
   `capacity - activeOrderCount - reservedOfferCount`.
5. A conditional atomic rider update reserves a slot only when capacity is
   still available. A concurrent order cannot reserve the same final slot.
6. In a transaction, it creates the PENDING offer, sets expiry to now plus 30
   seconds, and records the order's active offer reference/state.
7. It schedules a delayed timeout job. Job IDs and database state make repeat
   delivery safe.

Database invariants, not JavaScript pre-checks alone, protect concurrent
acceptance. Acceptance validates authenticated ownership, PENDING status,
expiry, READY/unassigned order state, active-offer identity, and the rider's
reservation. The transaction then assigns the rider, decrements
`reservedOfferCount`, increments `activeOrderCount`, and marks the offer
accepted. Conditional updates and unique indexes prevent two riders from
assigning the same order. Transaction retries are bounded; operations sharing
a MongoDB session are not run with `Promise.all`.

When no rider is eligible, dispatch state records that condition and a
controlled delayed retry is scheduled up to the configured retry bound. There
is no immediate unbounded retry loop.

## Offer timeout and capacity

An offer expires after 30 seconds. The timeout worker independently checks the
database: only a still-PENDING offer whose `expiresAt` is in the past can be
expired. It conditionally changes the offer state, releases the reserved slot
exactly once, clears the order's active offer only if it still references that
offer, and queues another dispatch attempt. A timeout for an already accepted
or expired offer is a no-op. The HTTP accept path repeats the expiry check, so
delayed-queue timing is not trusted as the only guard.

Capacity accounting:

- Offer created: `reservedOfferCount += 1`.
- Offer accepted: `reservedOfferCount -= 1`, `activeOrderCount += 1`.
- Offer expires: `reservedOfferCount -= 1` once.
- Delivery or valid cancellation: `activeOrderCount -= 1` once.

## Live tracking and ETA

`GET /api/orders/:id/track` authenticates a customer and checks order
ownership before opening an SSE stream. It sends an initial snapshot, then
subscribes to an order-specific Redis Pub/Sub channel for status, location, and
ETA events. Heartbeats keep the stream alive; disconnect handling removes
listeners and closes the Redis subscription. Clients authenticate using an
Authorization header and `fetch()` streaming, not native `EventSource`.

Important status and assignment events are published after successful
database commit. A rider location event is sent only after its location update
succeeds. The ETA utility uses Haversine distance between rider and destination,
configured average speed, and an optional delay buffer. This is a straight-line
estimate, not a road route or guaranteed arrival time. If current rider
coordinates are unavailable, the service reports that state rather than
inventing a location or ETA.

## AI support tool calling

`POST /api/support/ask` derives the customer ID from the JWT. The OpenAI
Responses API receives a fixed allowlist of tools, such as order status, rider
location, ETA, and delay reason. When the model requests a tool, backend code
validates its arguments, verifies that the order belongs to the authenticated
customer, reads actual database records, and returns the tool result to the
model. The model cannot issue arbitrary MongoDB queries.

Delay labels (restaurant preparation, no rider, rider delay, payment delay,
missing location, or unknown) are based on recorded order/payment/dispatch
events and location freshness. Provider or required-tool failures are surfaced
as failures; they are not converted into fabricated successful answers.
Admin-only delay inspection is separate from customer-facing support.

## Failure handling

- **API crash after READY commit:** the outbox record remains in MongoDB and is
  retried by the publisher.
- **Outbox/Redis publication failure:** attempts are bounded and use backoff;
  the outbox record remains available for retry/inspection.
- **Duplicate queue delivery:** stable job IDs and persisted order/offer state
  make processing idempotent.
- **Worker crash:** BullMQ retries jobs and recovery logic rechecks pending
  offers and outbox state.
- **No eligible rider:** explicit dispatch state and delayed bounded retry.
- **Expired offer acceptance:** rejected by the API with conflict, regardless
  of timeout-worker scheduling.
- **Redis unavailable:** queue processing/tracking cannot provide their
  integrations; the database remains the source of truth and the failure must
  be monitored.
- **AI provider/tool failure:** return an explicit error or unavailable result,
  never a fabricated order fact.
- **Shutdown:** API, outbox, Redis clients, and BullMQ workers close their
  resources gracefully.

## Engineering trade-offs and verification limits

- A mutable current-location record keeps rider pings cheap; it intentionally
  does not provide a complete location history.
- MongoDB transactions and conditional writes provide multi-document
  invariants, at the cost of requiring a replica set and transaction retries.
- The outbox favors durable eventual publication over trying to publish a job
  inside an HTTP request transaction.
- Redis provides low-latency job and event transport, while MongoDB remains
  authoritative.
- Straight-line Haversine ETA is inexpensive and available without routing
  services, but is not road-distance ETA.
- OpenAI tool calling produces natural-language responses while backend
  ownership checks and allowlisted functions constrain data access.
- The latest recorded automated run passed 53 tests and skipped 10
  service-backed tests, with no failures. MongoDB/Redis concurrency and live
  integration guarantees are not claimed as runtime-verified until those tests
  pass against a real replica set and Redis instance.
