# Tomato Live Load and Dispatch Simulator

The simulator creates run-scoped evaluation actors, a test menu item, and
orders through the local API. It signs each payment webhook with
`PAYMENT_WEBHOOK_SECRET`, updates rider locations every five seconds, and
accepts only offers belonging to that run. It reads final assignment, offer,
capacity, order-event, and BullMQ data from MongoDB and Redis; it does not
assume that requests succeeded.

## Safety and setup

The simulator refuses to run unless:

- `NODE_ENV` is `test` or `development`.
- `ENABLE_EVAL_ENDPOINT=true`.
- The API URL is plain HTTP on localhost or a loopback address.
- `MONGODB_URI` points to a local replica-set database whose name contains a
  clear `dev`, `test`, `sim`, or `eval` marker.
- `REDIS_URL` points to local Redis.
- `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET` are set.
- The API-side evaluation endpoint is explicitly enabled with
  `ENABLE_EVAL_ENDPOINT=true`. That flag also permits evaluation requests in
  production and against Atlas, so this simulator applies its own stricter
  local-only checks and must not be pointed at those environments.

This deliberately rules out remote and production targets. The simulator does
not delete orders, actors, offers, or queue jobs. Evaluation actors are
isolated per run using `run_id`; use a disposable test database and Redis
instance, and reset them outside the simulator when desired.

Set the environment for the API, outbox processor, worker, and simulator in
separate PowerShell terminals. Use the same local database and secrets in each
terminal; replace the placeholders with local-only test values:

```powershell
$env:NODE_ENV = 'test'
$env:ENABLE_EVAL_ENDPOINT = 'true'
$env:MONGODB_URI = 'mongodb://127.0.0.1:27017/tomato_sim_test?replicaSet=rs0'
$env:REDIS_URL = 'redis://127.0.0.1:6379'
$env:JWT_SECRET = '<local test JWT secret of at least 32 bytes>'
$env:PAYMENT_WEBHOOK_SECRET = '<same local webhook secret used by the API>'
```

In three terminals start the API, outbox processor, and dispatch worker:

```powershell
npm run start:api
npm run start:outbox
npm run start:worker
```

In a fourth terminal, set the same environment and run the default workload:

```powershell
npm run simulate
```

For the evaluation workload (100 riders and 300 orders, with a two-minute
settle deadline):

```powershell
npm run simulate -- --evaluation
```

Use `npm run simulate -- --dry-run` to inspect the selected workload without
connecting to services or creating data.

## Configuration

The default workload uses 100 riders, 10 restaurants, 200 customers, and 200
orders. Override counts and timing with:

- `SIMULATOR_RIDERS`, `SIMULATOR_RESTAURANTS`, `SIMULATOR_CUSTOMERS`,
  `SIMULATOR_ORDERS`
- `SIMULATOR_CONCURRENCY` (bounded to 1–20; default 8)
- `SIMULATOR_TIMEOUT_MS` (default 10 minutes; evaluation default 120 seconds)
- `SIMULATOR_POLL_INTERVAL_MS` (default 1 second)
- `SIMULATOR_EXPIRE_EVERY` (default workload leaves every 25th observed offer
  to expire naturally; evaluation defaults to 0; set to 0 to disable)
- `SIMULATOR_CENTER_LAT`, `SIMULATOR_CENTER_LNG`
- `SIMULATOR_BASE_URL` (must still be a loopback URL)

Actor counts must remain within the evaluation endpoint's 500-actor limit, and
orders cannot exceed customers.

## Report metrics

The console summary and a unique JSON file under `reports/` show actual
database/queue outcomes for the run:

- **Total Orders:** orders successfully created and later found in MongoDB.
- **Assigned Orders:** run orders with an assigned rider at report time.
- **Unassigned Orders:** created run orders without an assigned rider.
- **Duplicate Assignments:** run orders with more than one accepted offer.
- **Capacity Violations:** run riders whose active plus reserved count exceeds
  configured capacity at report time.
- **Expired Offers:** run offers whose stored status is `EXPIRED`.
- **Average Dispatch Latency:** mean milliseconds between the order's stored
  READY event and an accepted offer response.
- **P95 Dispatch Latency:** 95th-percentile of those same measured latencies.
- **Worker Errors:** failed BullMQ jobs associated with this run's orders,
  offers, or outbox events.
- **Outbox Publication Errors:** run outbox records with a stored publication
  error, including errors that may since have been retried.

Latency is reported as unavailable when there are no accepted-offer samples.
The evaluation profile sets a two-minute wait deadline; it does not promise
that a particular number of orders will be assigned within that time. The
report also lists request and order-setup errors separately.
