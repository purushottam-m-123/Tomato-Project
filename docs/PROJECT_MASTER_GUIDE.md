# Tomato Live — Project Master Guide

This is the entry point to the 16-chapter project handbook. It documents the
repository that exists now, not a hypothetical rewrite. Service-dependent
features and unavailable test results are explicitly marked **Not verified**.

The chapter files live in the root `project-handbook/` folder, which is
intentionally excluded from GitHub by `.gitignore`. Chapter paths below are
available in the local workspace only; this master guide remains in `docs/`.

**Simple Hinglish:** yeh guide batati hai ki project ki files kaise judi hain,
API kaise chalti hai, aur kaunse tests sach mein run hue. Jahan MongoDB/Redis
ya live AI service check nahi hui, wahan us feature ko verified nahi bataya.

## Read in order

| # | Chapter | Covers |
|---:|---|---|
| 01 | Project Overview (`project-handbook/01-PROJECT-OVERVIEW.md`) | Purpose, main flow, implementation versus verification status, challenge marks. |
| 02 | Project Setup (`project-handbook/02-PROJECT-SETUP.md`) | Runtime, environment, Mongo replica set, Redis, actual startup commands. |
| 03 | Tools and Websites (`project-handbook/03-TOOLS-AND-WEBSITES.md`) | Dependencies, installed versions, external-service/installer evidence. |
| 04 | Folder and File Structure (`project-handbook/04-FOLDER-AND-FILE-STRUCTURE.md`) | Full inventory, responsibilities and all JavaScript files. |
| 05 | Modules and File Connections (`project-handbook/05-MODULES-AND-FILE-CONNECTIONS.md`) | Routes/controllers/services/models/workers and test relationships. |
| 06 | API Reference (`project-handbook/06-API-REFERENCE.md`) | Auth, orders, riders, offers, payment, SSE, support and eval contracts. |
| 07 | Database and Models (`project-handbook/07-DATABASE-AND-MODELS.md`) | Schemas, references, indexes, GeoJSON, transactions, TTL. |
| 08 | Order Lifecycle (`project-handbook/08-ORDER-LIFECYCLE.md`) | Idempotency, state machine, payment gate, outbox event. |
| 09 | Auth and Payment Security (`project-handbook/09-AUTH-PAYMENT-SECURITY.md`) | JWT, role/ownership checks, HMAC, replay and security gaps. |
| 10 | Dispatch and Concurrency (`project-handbook/10-DISPATCH-ENGINE-AND-CONCURRENCY.md`) | Rider selection, capacity, offers, acceptance, expiry, races. |
| 11 | Redis, BullMQ and Outbox (`project-handbook/11-REDIS-BULLMQ-OUTBOX.md`) | Queue concepts, process roles, retries, idempotency and crash recovery. |
| 12 | Rider Location and Geosearch (`project-handbook/12-RIDER-LOCATION-AND-GEOSEARCH.md`) | GeoJSON, 2dsphere, `$geoNear`, freshness and assigned-order publishing. |
| 13 | Live Tracking and ETA (`project-handbook/13-LIVE-TRACKING-AND-ETA.md`) | Fetch-stream SSE, event lifecycle, Redis Pub/Sub and Haversine limitations. |
| 14 | AI Support (`project-handbook/14-AI-SUPPORT-AND-TOOL-CALLING.md`) | OpenAI tool flow, ownership, real DB tools and delay evidence. |
| 15 | Testing, Debugging and Deployment (`project-handbook/15-TESTING-AND-DEBUGGING.md`) | Actual run results, skipped integrations, commands and deployment checklist. |
| 16 | Interview Preparation (`project-handbook/16-INTERVIEW-PREPARATION.md`) | 20-minute walkthrough, 40 interview Q&As, truthful resume line, next steps. |

## Quick project facts

- **Language/runtime:** CommonJS JavaScript on Node.js.
- **HTTP:** Express 5 API entry `src/api.js`.
- **Persistence:** Mongoose models in root `models/`; transactions require MongoDB
  replica set/mongos.
- **Background work:** separate `src/outbox.js` and `src/worker.js` processes;
  BullMQ uses Redis.
- **Live customer updates:** order-owned SSE stream backed by Redis Pub/Sub.
- **AI:** OpenAI Responses API tool calling with an allowlisted server-side
  tool registry.
- **Interactive API docs:** `GET /docs`.
- **Environment:** read directly from `process.env`; project does not load
  `.env` automatically.
- **Scope:** backend; no customer web/mobile frontend is included in inventory.

## How to run (only after services are configured)

Set at least `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET` (32+ bytes). AI endpoint
also needs `AI_API_KEY` and `AI_MODEL`; payment webhook needs
`PAYMENT_WEBHOOK_SECRET`.

Open three PowerShell terminals with identical service configuration:

```powershell
npm run start:api
npm run start:outbox
npm run start:worker
```

The package scripts are present. API, worker and outbox were not demonstrated
against live MongoDB/Redis in the latest recorded run because those services
were unavailable.

## Quick verification

```powershell
npm test
npm run simulate -- --dry-run --evaluation
```

Latest recorded full test result: **42 passed, 10 skipped, 0 failed**.
MongoDB replica-set, Redis/BullMQ and live SSE integration tests skipped.
Simulator dry-run completed; no real load report was created. See the [full
test/deployment chapter](../project-handbook/15-TESTING-AND-DEBUGGING.md) in
the local-only folder before making production or concurrency claims.

## Reference documents

- [Root README](../README.md): setup, variables, startup, test caveats.
- [Architecture](../ARCHITECTURE.md): system diagrams and transaction flows.
- [API support notes](ai-support.md), [tracking notes](live-tracking.md),
  [simulator guide](simulator.md).
- [Plain-text complete guide](TOMATO_LIVE_COMPLETE_GUIDE.txt): convenient
  reading/copying without Markdown formatting.
- `../project-handbook/`: detailed chapters; available locally, excluded from
  GitHub as requested.

## Accuracy rules for this handbook

1. If repository does not show evidence for a setup action, call it a
   recommendation or mark it **Not verified**.
2. Package installation is not proof a database, desktop utility, provider
   account or website was installed/configured.
3. Passing mocked/unit tests is not real MongoDB concurrency verification.
4. Do not invent challenge marks, deployment history, live provider results,
   load metrics or test users/passwords.
5. Keep real secrets and bearer tokens out of code, docs and output.
