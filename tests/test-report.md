# Test Report

## Result

Ran `npm test` after the project audit fixes and regression tests.

- Jest/Supertest: **8 suites passed; 27 passed, 3 skipped, 0 failed**.
- Retained Node test suites: **15 passed, 7 skipped, 0 failed**.
- Combined: **42 passed, 10 skipped, 0 failed**.

The Swagger tests verified the required paths in the OpenAPI document and
confirmed that `GET /docs` serves the UI and `/docs/swagger-ui-init.js` serves
the locally hosted initialization script containing the payment webhook path.
All **67 project JavaScript files** passed `node --check`; runtime import
checks passed for **47 non-startup application modules**. The simulator
evaluation-profile dry run completed without connecting to services or
creating data.

The skipped tests require integration services. `MONGODB_URI` and `REDIS_URL`
were not configured for the test run, so transaction, real database,
BullMQ/Redis, and live SSE integration behavior was not verified. MongoDB
integration helpers explicitly require a replica set (or mongos); mocked or
unit tests are not evidence of transaction concurrency safety.

The simulator default and evaluation dry runs passed configuration checks. A
real evaluation run was attempted only with loopback test settings and stopped
before actor provisioning because local MongoDB was unavailable. No simulation
data or performance report was created; no throughput metrics are claimed.

## Running the Suites

`npm test` runs the Jest suites first, then the retained Node suites. The
Jest suites use Supertest for the HTTP APIs. Configure `MONGODB_URI` to point
to a MongoDB replica set and `REDIS_URL` to a real Redis instance to enable the
service-backed integration tests.

Use `npm run test:jest` or `npm run test:legacy` to run either group alone.
