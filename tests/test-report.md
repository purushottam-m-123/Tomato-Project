# Test Report

## Result

Verified after `npm ci` and the Render Free startup/recovery changes:

- `npm test`: Jest/Supertest **11 suites passed; 38 passed, 3 skipped**.
- Retained Node suites: **15 passed, 7 skipped**.
- Combined: **53 passed, 10 skipped, 0 failed**.
- All changed JavaScript files passed `node --check`.
- Both Render Blueprint YAML files parsed; the Free blueprint shape check
  confirmed exactly one Free web service, `/health`, generated secrets,
  private Atlas/Redis variables, and evaluation disabled. The production
  `render.yaml` remains unchanged.
- `npm run simulate -- --dry-run --evaluation` passed and reported 100 riders,
  10 restaurants, 300 customers, and 300 orders without connecting to
  services or creating data.
- The health endpoint regression test passed.
- Focused Free startup, dispatch recovery, and Redis readiness tests passed:
  **8 passed**.

The evaluation route's production/Atlas gate test passed validation with
`NODE_ENV=production`, `ENABLE_EVAL_ENDPOINT=true`, and an Atlas-shaped URI.
The request intentionally used invalid actor counts to verify that the
enablement gate passed without attempting database writes.

The API, Outbox, dispatch worker, and combined Free service were not started
against live infrastructure in this run because no `MONGODB_URI` or
`REDIS_URL` was configured. Startup ordering and cleanup for the combined
service are covered with isolated unit tests; those do not verify live
connectivity.

## Integration limitations

`MONGODB_URI` and `REDIS_URL` were not configured. Ten
service-backed tests were skipped, including transaction/concurrency checks,
real dispatch races and rider-capacity contention, offer expiry, webhook
replay, live SSE tracking, evaluation actor/menu order creation, and BullMQ
queue interaction. Those behaviors are not claimed as runtime-verified.
MongoDB integration tests require a replica set (or mongos), and Redis-backed
tests require a reachable Redis service.

The evaluation-profile dry run does not exercise the live simulator. It
creates no actors, orders, locations, payments, queue jobs, or performance
report. No throughput results are claimed.

## Dependency install

`npm ci` completed successfully. npm reported 18 moderate advisories across
the full dependency tree and emitted optional lifecycle-script approval
notices for `@parcel/watcher`, `@scarf/scarf`, and `msgpackr-extract`.

## Running the suites

`npm test` runs Jest first and then the retained Node suites. Run either group
alone with `npm run test:jest` or `npm run test:legacy`. Configure
`MONGODB_URI` for a dedicated replica-set test database and `REDIS_URL` for a
reachable test Redis service to enable the service-backed cases.
