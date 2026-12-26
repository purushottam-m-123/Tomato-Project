# Test Report

## Result

Verified after `npm ci`:

- `npm test`: Jest/Supertest **8 suites passed; 30 passed, 3 skipped**.
- Retained Node suites: **15 passed, 7 skipped**.
- Combined: **45 passed, 10 skipped, 0 failed**.
- `npm run test:jest` and `npm run test:legacy` also passed independently with
  the same suite results.
- `node --check` passed for all **67 project JavaScript files**.
- `npm run simulate -- --dry-run --evaluation` passed and reported 100 riders,
  10 restaurants, 300 customers, and 300 orders without connecting to
  services or creating data.
- The health endpoint regression test passed.

The evaluation route's production/Atlas gate test passed validation with
`NODE_ENV=production`, `ENABLE_EVAL_ENDPOINT=true`, and an Atlas-shaped URI.
The request intentionally used invalid actor counts to verify that the
enablement gate passed without attempting database writes.

The service startup commands were invoked, but each stopped at its required
`MONGODB_URI` check because no database URI was configured. This verifies the
commands are wired and fail fast; it does not verify a live service startup.

## Integration limitations

`MONGODB_URI`, `REDIS_URL`, and `JWT_SECRET` were not configured. Ten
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
the full dependency tree; `npm audit --omit=dev` reported **0 production
dependency vulnerabilities**. npm also emitted optional lifecycle-script
approval notices for `@parcel/watcher`, `@scarf/scarf`, and
`msgpackr-extract`.

## Running the suites

`npm test` runs Jest first and then the retained Node suites. Run either group
alone with `npm run test:jest` or `npm run test:legacy`. Configure
`MONGODB_URI` for a dedicated replica-set test database and `REDIS_URL` for a
reachable test Redis service to enable the service-backed cases.
