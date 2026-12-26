# Workload Evidence Summary (Phase 5.3.2 Step 2) — Sanitized

**Status:** Partial real workload evidence captured (local, controlled).  
**Scope:** Frontend, API, internal processing, worker, MongoDB, monitoring snapshots.  
**No resource limits applied. No app logic/security changes. No Kubernetes. No destructive Docker cleanup.**

## Evidence handling

- Raw collector/latency/job artifacts were written locally under `artifacts/resource-baseline/workload/` (gitignored by `.gitignore` rule `artifacts/resource-baseline/`).
- This summary is sanitized: no hostnames, absolute local paths, usernames, credentials, tokens, session cookies, raw job payloads, or raw failure messages.
- Measured values below come from executed commands/artifacts. Estimates are labeled where present.

## Environment (measured context)

- Docker Compose stack was running (healthy): `cpmis-frontend`, `cpmis-api`, `cpmis-internal`, `cpmis-worker`, `cpmis-mongo`, `cpmis-prometheus`, `cpmis-grafana`, `cpmis-alertmanager` (plus initialized `mongo-init`).
- Load-testing tools checked (not found): `k6`, `hey`, `ab`, `autocannon`, `wrk`, `bombardier`, `artillery`.
- No test credentials were available in environment variables for authenticated scenarios (`CPMIS_TEST_EMAIL` / `CPMIS_TEST_PASSWORD` not set).

## Executed scenarios (3 independent runs each)

### F1 — Frontend public page load (sequential, follow redirects)

- **Category:** Frontend
- **Method:** sequential `curl` requests with redirect follow (`-L`) to 3 public/login entry URLs (`/`, `/vertexa`, `/pm/login`) while Docker baseline collector sampled selected services.
- **Parameters (each run):** sequential mode, 10 requests per URL, 30 requests total per run, follow_redirects=true, services monitored `cpmis-frontend,cpmis-api,cpmis-prometheus`, collector interval 5s with stop file.
- **Not a concurrency test.**

| Run | Start UTC | End UTC | Total/OK/Fail | Status dist | p50 (s) | p95 (s) | max (s) |
|---|---|---:|---:|---|---:|---:|---:|
| F1-run1 | 2026-12-21T21:11:47.9569235Z | 2026-12-21T21:11:57.9132960Z | 30/30/0 | 200=30 | 0.054787 | 0.288937 | 0.315654 |
| F1-run2 | 2026-12-21T21:12:07.3654427Z | 2026-12-21T21:12:15.8851950Z | 30/30/0 | 200=30 | 0.033144 | 0.105477 | 0.203599 |
| F1-run3 | 2026-12-21T21:12:25.8976764Z | 2026-12-21T21:12:35.3634320Z | 30/30/0 | 200=30 | 0.047713 | 0.108721 | 0.113484 |

**Measurement note:** A discarded pre-run attempt captured redirect-only `307` responses (no `-L`); it was not counted as one of the 3 runs and was replaced.

### A1 — API health/read latency (unauthenticated control)

- **Category:** API
- **Endpoints (verified):** `GET /api/v1/health` (liveness), `GET /api/v1/health/ready` (readiness, MongoDB dependency).
- **Parameters (each run):** sequential mode, 30 requests per endpoint, 60 requests total per run, services monitored `cpmis-api,cpmis-mongo,cpmis-prometheus`, collector interval 5s with stop file.
- **Not a concurrency test.**

| Run | Start UTC | End UTC | Total/OK/Fail | Status dist | p50 (s) | p95 (s) | max (s) |
|---|---|---:|---:|---|---:|---:|---:|
| A1-run1 | 2026-12-21T21:13:03.9636697Z | 2026-12-21T21:13:13.6504024Z | 60/60/0 | 200=60 | 0.010826 | 0.016739 | 0.026471 |
| A1-run2 | 2026-12-21T21:13:22.7809081Z | 2026-12-21T21:13:33.4617335Z | 60/60/0 | 200=60 | 0.017343 | 0.043563 | 0.074273 |
| A1-run3 | 2026-12-21T21:13:44.3477950Z | 2026-12-21T21:13:56.0895937Z | 60/60/0 | 200=60 | 0.022485 | 0.116074 | 0.213168 |

### J1 — Internal processing + worker job lifecycle (internal.echo)

- **Categories:** Internal processing, worker, MongoDB (job store/coordination)
- **Method:** created `internal.echo` jobs via internal service HTTP API (`POST /jobs` on `cpmis-internal:4010`) from inside the internal container using the in-container `INTERNAL_SERVICE_KEY` (key not printed). Polled job status via `GET /jobs/{jobId}`. Collected Mongo job-window counts/documents (run-window filtered) and Mongo `serverStatus`/WiredTiger snapshots before/after. Docker baseline collector sampled `cpmis-api,cpmis-internal,cpmis-worker,cpmis-mongo,cpmis-prometheus`.
- **Parameters (each run):** sequential job creation, 5 jobs per run, job type `internal.echo`, collector interval 5s with stop file.

| Run | Start UTC | End UTC | Jobs | Final statuses | Queue wait (ms, min-max) | Execution (ms, min-max) | Error code |
|---|---|---:|---:|---|---:|---:|---|
| J1-run1 | 2026-12-21T21:16:57.6844324Z | 2026-12-21T21:17:17.8246646Z | 5 | failed=5 | 71-1325 | 51-113 | unsupported-job-type=5 |
| J1-run2 | 2026-12-21T21:17:32.1170625Z | 2026-12-21T21:17:51.7301840Z | 5 | failed=5 | 89-1610 | 60-115 | unsupported-job-type=5 |
| J1-run3 | 2026-12-21T21:18:07.2604520Z | 2026-12-21T21:18:27.3115541Z | 5 | failed=5 | 123-1757 | 50-133 | unsupported-job-type=5 |

**Historical finding (pre-fix, 2026-12-21):** all `internal.echo` jobs were accepted by the internal service and claimed/executed by the worker, but ended as `failed` with error code `unsupported-job-type` ("No handler registered for job type 'internal.echo'"). Formal read-only investigation confirmed a source-level registration wiring defect in `WorkerRunner.__init__` (empty `HandlerRegistry()` without `load_builtin()`), not stale image/import/runtime configuration.

#### J1 post-fix runtime verification (2026-12-26, PR #197)

After merging the minimal fix (`main` commit `88331b2e494b5b07cbeea3985a6cdd8db1489bac`, fix commit `e79d845`), the `internal`/`worker` image was rebuilt and recreated (`--no-deps --force-recreate`), all 6 built-in handlers were verified registered inside `cpmis-worker`, and the same J1 procedure was repeated as 3 independent runs × 5 newly created `internal.echo` jobs. Full unsanitized evidence (job IDs, timings, logs, health/inspect output) is in the local gitignored report `artifacts/resource-baseline/workload/J1-worker-runtime-verification.md`.

| Run | Start UTC | End UTC | Jobs | Final statuses | Queue wait (ms, min-max) | Execution (ms, min-max) | Error code |
|---|---|---|---:|---|---:|---:|---|
| J1-run1 (post-fix) | 2026-12-26T13:18:15.0075447Z | 2026-12-26T13:19:00.5262565Z | 5 | succeeded=5 | 467-2040 | 127-739 | none |
| J1-run2 (post-fix) | 2026-12-26T13:19:28.9177582Z | 2026-12-26T13:20:09.0991567Z | 5 | succeeded=5 | 286-2127 | 140-227 | none |
| J1-run3 (post-fix) | 2026-12-26T13:20:39.2121914Z | 2026-12-26T13:21:03.4738576Z | 5 | succeeded=5 | 260-1921 | 50-140 | none |

**Post-fix measured result:** 15/15 persisted `succeeded`, `attemptsMade=1` for all 15, 0 `unsupported-job-type` failures, 0 retries/dead-letter jobs, worker healthy with 0 restarts and no OOM.

### M1 — MongoDB read pressure (representative read-only queries)

- **Category:** MongoDB
- **Method:** repeated read-only `mongosh` commands against `vertexa_internal` (`internal_jobs` find/aggregate + `db.stats()`), with before/after `serverStatus`/WiredTiger snapshots and Docker baseline collector.
- **Parameters:** sequential mode; 3 queries per iteration; services monitored `cpmis-mongo,cpmis-api,cpmis-prometheus`; collector interval 5s with stop file.
- **Not a concurrency test.**

| Run | Start UTC | End UTC | Iterations | Total queries | p50 (ms/iteration) | p95 (ms/iteration) | max (ms/iteration) |
|---|---|---:|---:|---:|---:|---:|---:|
| M1-run1 | 2026-12-21T21:19:07.4050587Z | 2026-12-21T21:22:33.3238056Z | 30 | 90 | 5906 | 10400 | 11178 |
| M1-run2 | 2026-12-21T21:22:55.0077092Z | 2026-12-21T21:24:10.0632474Z | 10 | 30 | 6013 | 10040 | 10040 |
| M1-run3 | 2026-12-21T21:24:29.6836430Z | 2026-12-21T21:25:45.0046517Z | 10 | 30 | 6456 | 9692 | 9692 |

**Measurement caveat:** iteration latency includes `docker exec` + `mongosh` process startup/connection overhead per command (3 commands per iteration), not pure MongoDB query latency. Values are still real measured workload timings for this execution method.

### M2 — MongoDB write pressure (temporary test collection, cleaned up)

- **Category:** MongoDB
- **Method:** sequential `mongosh` write/read/update/aggregate operations against a temporary collection in `vertexa_internal` (created for the run only), with before/after `serverStatus`/WiredTiger snapshots and Docker baseline collector. Temporary collection was dropped after each run (cleanup of test-only data).
- **Parameters (each run):** sequential mode; 200 docs; operations `insertMany`, `countDocuments+find(limit 10)`, `updateMany`, `aggregate`, `drop`; services monitored `cpmis-mongo,cpmis-api,cpmis-prometheus`; collector interval 5s with stop file.
- **Not a concurrency test. Not a business-workflow write test.**

| Run | Start UTC | End UTC | Docs | Ops | Total time (ms) | Read check | Update check | Dropped |
|---|---|---:|---:|---:|---:|---|---|---|
| M2-run1 | 2026-12-23T10:47:13.3729535Z | 2026-12-23T10:48:09.5114578Z | 200 | 5 mongosh ops | 37526 | count=200 sample=10 | matched=200 modified=200 | true |
| M2-run2 | 2026-12-23T10:48:39.8942182Z | 2026-12-23T10:49:00.1602708Z | 200 | 5 mongosh ops | 9979 | count=200 sample=10 | matched=200 modified=200 | true |
| M2-run3 | 2026-12-23T10:49:11.7347514Z | 2026-12-23T10:49:42.3338975Z | 200 | 5 mongosh ops | 17924 | count=200 sample=10 | matched=200 modified=200 | true |

**Measurement caveat:** total time includes `docker exec` + `mongosh` startup/connection overhead per operation (5 operations per run), not pure MongoDB write latency. The temp collection was dropped after each run.

### MON1 — Monitoring surface snapshots (supporting)

- **Category:** Monitoring
- **Method:** read-only health/targets snapshots (`Prometheus /api/v1/targets`, Grafana `/api/health`, Alertmanager `/-/healthy`) taken as 3 independent snapshots.
- **Prometheus targets check:** `cpmis-api=up`, `cpmis-internal=up`, `cpmis-worker=up` (captured during evidence window).

| Run | Start UTC | End UTC |
|---|---|---|
| MON1-run1 | 2026-12-21T21:26:15.7223733Z | 2026-12-21T21:26:16.0519633Z |
| MON1-run2 | 2026-12-21T21:26:21.2600071Z | 2026-12-21T21:26:21.3676665Z |
| MON1-run3 | 2026-12-21T21:26:26.4023777Z | 2026-12-21T21:26:26.5336674Z |

## Not executed / blocked (no runtime evidence)

| Scenario | Status | Reason |
|---|---|---|
| C1 Controlled concurrency | BLOCKED | No existing installed load-testing tool found (`k6`/`hey`/`ab`/`autocannon`/`wrk`/`bombardier`/`artillery`). No dependency added. |
| A2 Authenticated API read (portal state) | NOT EXECUTED | No local test credentials available in env; requires authenticated session/CSRF-safe request setup. |
| A3 Authenticated business write operations | NOT EXECUTED | No local test credentials and no confirmed disposable project/test-data scope. |
| D1 BOQ import preview (upload/parse) | NOT EXECUTED | Requires authenticated session and sanitized test file + disposable project scope. |
| D2 Document/report generation export | NOT EXECUTED | Requires authenticated session and safe project/month scope; exports may contain project data. |
| F2 Authenticated frontend workspace navigation | NOT EXECUTED | Requires browser-authenticated session and manual interaction evidence. |
| M2 MongoDB write pressure (representative business writes) | PARTIAL | Safe temp-collection write/read/update/aggregate/drop runs executed (3 runs, cleaned up). Authenticated business-write-path workload (A3/M2 business scenario) still NOT EXECUTED. |
| SMTP alert delivery verification | BLOCKED | Real SMTP config/credentials/recipient not configured. |

## Summary judgment

- Real sequential workload evidence exists for frontend public pages, API health/readiness, internal job creation path, worker claim/execute path, MongoDB read/job-store activity, and MongoDB temp-collection write/read/update/aggregate activity (cleaned up).
- The historical `internal.echo` failure mode was a real source-level registration defect; it was fixed in PR #197 and verified at runtime with 15/15 persisted `succeeded` jobs across 3 independent post-fix runs.
- No peak-concurrency claim is made. No CPU/memory/PID limits were applied by the workload runs.
