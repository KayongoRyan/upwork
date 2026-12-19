# Resource Baseline Runbook (Phase 5.3.2 Step 1)

**Status:** Measurement procedure only — no resource limits applied.  
**No load-test results are claimed in this document.** The completed 15-minute capture is an idle baseline only; representative workload scenarios have not been executed. Run the scenarios below and record actual outputs before making sizing decisions.

## Purpose

Collect repeatable baseline measurements for CPMIS services before implementing container CPU/memory/PID/logging limits.

Services in scope: `frontend`, `api`, `internal`, `worker`, `mongo`, `prometheus`, `grafana`, `alertmanager`, `mongo-init`.

## Prerequisites

- Docker Desktop running (Linux containers), Compose stack started.
- Local secrets/env configured as usual (`.env.docker`, `secrets/*`) — do not print or copy secrets into artifacts.
- PowerShell available (Windows). 
- Optional: `curl` / Invoke-WebRequest, MongoDB shell (`mongosh`) access via `docker exec`.

## Read-only collector (Windows/PowerShell)

Script: `scripts/collect-docker-baseline.ps1`

Collects per sample (CSV): timestamp, container name/service, status/running/restarting, OOMKilled, restart count, health status, CPU%, memory usage/%, net I/O, block I/O, PIDs. Also captures `docker system df` snapshots (separate CSV) and a metadata JSON.

The script is read-only (no `docker prune`, no `compose down`, no volume deletion, no env/secret export).

### Commands

```powershell
# Syntax checks (parse only)
powershell -NoProfile -Command '$e=$null; [void][System.Management.Automation.PSParser]::Tokenize((Get-Content -Raw "scripts/collect-docker-baseline.ps1"),[ref]$e); if($e.Count -gt 0){$e|ForEach-Object{$_.Message}; exit 1}; Write-Output "SYNTAX_OK"'
powershell -NoProfile -Command '$e=$null; [void][System.Management.Automation.PSParser]::Tokenize((Get-Content -Raw "scripts/validate-docker-baseline-runtime.ps1"),[ref]$e); if($e.Count -gt 0){$e|ForEach-Object{$_.Message}; exit 1}; Write-Output "SYNTAX_OK"'

# Local execution harness (not CI evidence)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/validate-docker-baseline-runtime.ps1

# 60-minute baseline, 15s interval (default)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 -IntervalSeconds 15 -DurationMinutes 60

# Short smoke sample (one snapshot)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 -Once

# Focus on core workload services
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 -IntervalSeconds 10 -DurationMinutes 30 -Services cpmis-frontend,cpmis-api,cpmis-internal,cpmis-worker,cpmis-mongo

# Graceful early stop: create the stop file to finish after the current sample
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 -IntervalSeconds 5 -DurationMinutes 30 -StopFile .\artifacts\resource-baseline\stop.collector
```

`-Services` accepts either separate values in an interactive PowerShell session or a comma-separated string when using `powershell -File`. The configured interval is the delay **after** each sample; the effective cadence includes the collection time (`docker inspect`, `docker stats`, and optionally `docker system df`).

Outputs (default `artifacts/resource-baseline/`): `*-docker-baseline.csv`, `*.system-df.csv`, `*.meta.json`.

### Local execution record — not CI evidence (2026-12-19)

`scripts/validate-docker-baseline-runtime.ps1` was run locally against Docker Server `29.10.1`. It selected `cpmis-frontend` (running) and `cpmis-mongo-init` (exited). The local run exercised:

- `docker inspect` state/running/restart count/OOMKilled parsing for running and stopped containers.
- `docker stats` parsing and `-Services` filtering (running stats present, stopped stats blank).
- Three consecutive CSV samples with distinct UTC timestamps, repeated rows, and one `docker system df` snapshot per sample.
- Forced `docker system df --format json` failure via a temporary PATH shim; `text_snapshot` fallback row retained the plain-text table.
- Metadata JSON after graceful interruption (`stop_requested=true`, `samples_collected=3`, Docker server version populated).
- No credential assignments/URIs in generated CSV/JSON/log artifacts.

Artifacts were written under `%TEMP%\opencode\cpmis-baseline-execution-*`. This is local evidence only.

### CI status

The workflow is defined at `.github/workflows/resource-baseline-validation.yml`. It runs PowerShell syntax checks/Vitest on `windows-latest` and executes the collector harness against real Docker CLI output on `ubuntu-latest`.

The first pushed runs for commit `9a10e59` failed:

- `windows-latest`: `npm ci` hit a `vitest`/`@types/node` peer-dependency conflict. The workflow now uses `npm ci --legacy-peer-deps --ignore-scripts`, matching `.github/workflows/container-security-validation.yml`.
- `ubuntu-latest`: the fallback-shim test failed with `The variable '$REAL_DOCKER' cannot be retrieved because it has not been set.` The shell script now escapes `$REAL_DOCKER` so PowerShell does not interpolate it.

A new Actions run is required after those fixes are pushed. Until a passing run is visible, treat the collector as locally executed but not CI-verified. Failed run: <https://github.com/KayongoRyan/upwork/actions/runs/50501229161>.

### Evidence collected so far (2026-12-19)

- **Completed:** 15-minute idle baseline at a 15-second interval (36 samples). Local raw artifacts were generated under `artifacts/resource-baseline/` (gitignored; machine-specific). Sanitized CPMIS-only summary: `docs/resource-baseline-idle-summary-2026-12-19.md`. This records idle/system behavior only.
- **Not executed:** representative BOQ processing, report generation, concurrent frontend/API requests, exports, and Mongo query/index/WiredTiger workload scenarios.
- **Conclusion:** there is no workload-behavior or load-test evidence yet. Do not use the idle baseline to infer behavior under the scenarios in sections 3–6.

## Measurement rules

- Capture an **idle baseline** first (no user load) for at least 10–15 minutes.
- Run **one scenario at a time**; record start/end timestamps.
- For each scenario record: peak CPU%, peak memory (MiB), peak PIDs, restart/OOM changes, net/block I/O deltas, and any errors.
- Do not claim success/performance if the scenario was not executed.
- Store artifacts locally; do not commit secrets or real production data.

## 1. Frontend (Next.js) scenarios

### F1. SSR navigation (manual or scripted)
- **Execute:** with collector running, navigate through representative portal pages (admin/pm/se/qs/vertexa) including dashboard/list/detail pages. Repeat the same path 3–5 times to observe warm/cold behavior.
- **Measure:** `cpmis-frontend` CPU/mem/PIDs from CSV; browser DevTools response times; container logs for errors (no EROFS/permission). Note `/_next/image` requests separately.
- **Record:** pages visited, number of requests, peak CPU/mem/PIDs, any 5xx/timeout.

### F2. Concurrent page requests
- **Execute:** use a safe local load tool only against local/dev stack (e.g. `npx autocannon -c 10 -d 60 http://localhost:3000/admin` or equivalent). Adjust target path to an accessible non-destructive page.
- **Measure:** frontend CPU/mem/PIDs, response latency/errors, Docker net/block I/O.
- **Record:** concurrency, duration, RPS, p95 latency, error rate, peak resources. Do not run against production.

### F3. Next.js image optimization
- **Execute:** request representative optimized images via `/_next/image?url=<encoded-local-asset>&w=64&q=75` (and larger sizes used by UI) with moderate concurrency.
- **Measure:** frontend CPU/mem/PIDs, `/app/.next/cache` tmpfs usage (`docker exec cpmis-frontend sh -lc "df -h /tmp /app/.next/cache"`), HTTP status/latency.
- **Record:** image sizes/count, status codes, cache tmpfs usage, peak CPU/mem. Current known issue: optimizer path may return 500 in some environments (track separately; do not treat as resource baseline).

## 2. Express API scenarios

### A1. Authenticated API traffic (representative)
- **Execute:** run a scripted sequence of authenticated read/write requests representative of normal PM/SE/QS usage (project list/detail, dashboard, BOQ read). Use test credentials in local dev only.
- **Measure:** `cpmis-api` CPU/mem/PIDs, request latency/error rate, Mongo CPU/mem correlation.
- **Record:** endpoints hit, request rate/concurrency, payload sizes, peak resources.

### A2. Report/export generation
- **Execute:** trigger report/export endpoints/jobs used by the product (monthly progress/project workbook/report export paths). Use representative project data size.
- **Measure:** API + worker + mongo CPU/mem/PIDs/tmpfs usage (`df -h /tmp` in api/worker containers), job duration, response size/time.
- **Record:** report type, dataset size, duration, peak resources, temp-file/tmpfs pressure.

### A3. Representative payload sizes
- **Execute:** submit typical and max-size payloads for create/update/import endpoints (including BOQ parse payloads where applicable). Stay within validation limits.
- **Measure:** API memory/CPU spikes, request outcome, DB impact.
- **Record:** payload bytes, endpoint, status, peak resources.

## 3. FastAPI internal service scenarios

### I1. Internal processing/health under load
- **Execute:** call `/health` and representative internal endpoints (with required internal key) at low/moderate concurrency. For job-related internal endpoints, use safe test jobs only.
- **Measure:** `cpmis-internal` CPU/mem/PIDs, latency/error rate.
- **Record:** endpoint, concurrency, duration, p95 latency, peak resources.

## 4. Worker scenarios

Known registered job types (code): `internal.echo`, `boq.parse`, `analytics.project`, `analytics.predictive`, `report.monthly-progress`, `report.project-workbook`.

### W1. BOQ processing
- **Execute:** enqueue `boq.parse` jobs with representative small/medium/large valid CSV/XLSX payloads (within supported limits). Capture job IDs.
- **Measure:** worker CPU/mem/PIDs, job duration, queue depth (`queued/running` counts), success/failure/retry counts, tmp usage.
- **Record:** payload size/rows, duration, peak resources, outcome.

### W2. Analytics/recalculation jobs
- **Execute:** enqueue `analytics.project` and `analytics.predictive` with representative project-state payloads.
- **Measure:** worker CPU/mem/PIDs, duration, queue depth, retries.
- **Record:** job type, input size, duration, peak resources, outcome.

### W3. Report-generation jobs
- **Execute:** enqueue `report.monthly-progress` and `report.project-workbook` with representative state.
- **Measure:** worker CPU/mem/PIDs/tmp, duration, queue depth.
- **Record:** report type, input size, duration, peak resources, outcome.

### Queue depth / duration measurement (Mongo)
Run during/after worker scenarios (read-only queries).

The internal service and worker use database **`vertexa_internal`** via
`INTERNAL_SERVICE_MONGODB_DB` in Compose. The job collection is **`internal_jobs`**,
not `background_jobs` (`backend/internal_service/jobs.py` and `db.py`).

First verify the collection exists before relying on the query:

```javascript
// docker exec -i cpmis-mongo mongosh --quiet --eval '<script>'
db = db.getSiblingDB('vertexa_internal');
printjson({
  db: db.getName(),
  collections: db.getCollectionNames(),
  jobCount: db.internal_jobs.countDocuments({})
});
```

If `internal_jobs` is absent or empty despite worker activity, stop and verify the
worker/internal service configuration before interpreting counts. Do not substitute
another database or collection.

Then read status counts and representative jobs:

```javascript
db = db.getSiblingDB('vertexa_internal');
db.internal_jobs.aggregate([
  { $group: { _id: "$status", count: { $sum: 1 } } },
  { $sort: { _id: 1 } }
]);
db.internal_jobs.find(
  { status: { $in: ["queued","running","succeeded","failed","dead_letter","cancelled"] } },
  { _id:0, jobId:1, type:1, status:1, attemptsMade:1, maxAttempts:1, createdAt:1, startedAt:1, completedAt:1, updatedAt:1 }
).sort({ updatedAt: -1 }).limit(20);
```

Also compute job duration from `startedAt`/`completedAt` for completed jobs.
Valid job statuses are `queued`, `running`, `succeeded`, `failed`, `dead_letter`,
and `cancelled`; the attempt counter field is `attemptsMade`.

## 5. MongoDB scenarios

### M1. Representative queries/aggregations
- **Execute:** run representative read queries/aggregations used by dashboards/reports (project summary, BOQ totals, progress analytics). Use explain/profile only in safe local environments.
- **Measure:** mongo CPU/mem/PIDs/block I/O, query latency.

### M2. Index operations
- **Execute:** only in disposable/local data environments if needed; capture `currentOp`/duration. Do not run risky index builds on production data.
- **Measure:** CPU/mem/disk I/O spikes.

### M3. WiredTiger cache/eviction pressure
- **Execute:** run representative read/write workload (A/W scenarios) while sampling serverStatus.
- **Measure:** see commands below.

## 6. MongoDB measurement commands (read-only)

Set the database explicitly so `db.stats()` measures `vertexa_internal`, not mongosh's implicit default (`test`) database.

```powershell
docker exec -i cpmis-mongo mongosh --quiet --eval "db = db.getSiblingDB('vertexa_internal'); const s=db.serverStatus(); JSON.stringify({mem:s.mem, wiredTigerCache:s.wiredTiger.cache, connections:s.connections, opcounters:s.opcounters, ts:new Date()})"
```

```powershell
docker exec -i cpmis-mongo mongosh --quiet --eval "db = db.getSiblingDB('vertexa_internal'); JSON.stringify(db.stats())"
```

```powershell
# Focused WiredTiger cache/eviction indicators
docker exec -i cpmis-mongo mongosh --quiet --eval "db = db.getSiblingDB('vertexa_internal'); const c=db.serverStatus().wiredTiger.cache; JSON.stringify({bytes_currently_in_cache:c['bytes currently in the cache'], max_bytes_configured:c['maximum bytes configured'], dirty_bytes:c['tracked dirty bytes in the cache'], pages_evicted:c['pages evicted by application threads'], modified_pages_evicted:c['modified pages evicted'], unmodified_pages_evicted:c['unmodified pages evicted'], pages_read_into_cache:c['pages read into cache'], pages_written_from_cache:c['pages written from cache'], cache_overhead:c['percentage overhead'], tracked_bytes:c['tracked bytes belonging to internal pages in the cache']})"
```

Record samples before/during/after workload; chart or compare deltas. Do not apply `--wiredTigerCacheSizeGB` or memory limits during this step.

## 7. Evidence to capture per scenario

- Collector CSV + system-df CSV + meta JSON.
- Command(s) executed (redact secrets).
- Start/end UTC timestamps.
- Service peak CPU/mem/PIDs and OOM/restart changes.
- Notes on errors/timeouts (including known non-resource issues).
- For worker: job IDs, types, queue depth, durations, retries/failures.

## 8. Exit criteria for Step 1

- Collector script runs on Windows and produces valid CSV/metadata. ✅ `20261219T151046Z-*`
- At least one idle baseline capture completed. ✅ `20261219T151046Z-*`
- At least one representative scenario executed per in-scope component (or explicitly marked “not executed” with blocker). ❌ Not executed.
- Findings fed back into `docs/resource-management.md` before any limits are proposed for implementation. Pending workload evidence.
