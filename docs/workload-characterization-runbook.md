# Workload Characterization Runbook (Phase 5.3.2 Step 2)

**Status:** Procedure/runbook only — no resource limits applied.  
**No workload-test results are claimed in this document.** No workload scenario in this runbook is marked executed unless actual runtime evidence (artifacts, timestamps, command output, job IDs, screenshots/log extracts) is captured and linked.

## Purpose

Define repeatable, executable workload scenarios for the existing CPMIS Docker Compose architecture so real measurements can be collected before any CPU/memory/PID/logging limit decision.

This runbook builds on:
- `scripts/collect-docker-baseline.ps1` (read-only Docker baseline collector)
- `docs/resource-baseline-runbook.md` (idle baseline procedure; idle baseline evidence exists, workload evidence does not)
- `docs/resource-baseline-idle-summary-2026-12-19.md` (sanitized idle-only summary)
- `docs/cadvisor-compatibility.md` (cAdvisor not deployed; Docker CLI baseline remains primary)

## Scope (existing Compose services)

| Service | Container | Role | Notes for workload characterization |
|---|---|---|---|
| `frontend` | `cpmis-frontend` | Next.js web app / BFF (`:3000-3003,:3030`) | Public page loads, authenticated UI navigation, BFF API calls. |
| `api` | `cpmis-api` | Express CPMIS API (`127.0.0.1:4000`) | Auth, portal state/actions, business CRUD, reports, BOQ import, job creation endpoints. |
| `internal` | `cpmis-internal` | FastAPI internal service (`:4010`, internal only) | Job API, coordination, `/health`, `/ready`, `/metrics` (auth). |
| `worker` | `cpmis-worker` | Background worker | Executes queued jobs; exposes Prometheus metrics on `:4020` (internal). |
| `mongo` | `cpmis-mongo` | MongoDB replica set (`127.0.0.1:27017`) | Portal DBs + `vertexa_internal` jobs/coordination; WiredTiger/serverStatus. |
| `prometheus` | `cpmis-prometheus` | Metrics scrape/storage (`127.0.0.1:9090`) | HTTP latency/failure-rate queries, job/worker metrics, alert/rule evaluation. |
| `grafana` | `cpmis-grafana` | Dashboards (`127.0.0.1:3005`) | Visual confirmation only; export/query evidence should come from Prometheus/API/collector. |
| `alertmanager` | `cpmis-alertmanager` | Alert routing (`127.0.0.1:9093`) | Optional observation during stress/failure scenarios. |
| `mongo-init` | `cpmis-mongo-init` | One-shot RS init | Exited after init; no workload scenario targets it. |

## Measurement rules (mandatory)

- Capture an **idle reference** before a workload run (or reuse the latest idle baseline only as context, not as workload evidence).
- Run **one scenario at a time**.
- Record **start/end UTC** timestamps for every run.
- Keep raw machine-specific artifacts local (`artifacts/resource-baseline/` is gitignored). Commit only sanitized CPMIS summaries.
- Separate **measured** values (collector CSV, Prometheus query output, job records, HTTP timings) from **estimates** (expected bottlenecks, hypotheses).
- Do not apply CPU/memory/PID limits, do not run `docker compose down -v`, and do not run destructive Docker cleanup.
- Do not expose secrets/tokens in commands or artifacts. Use environment variables or interactive prompts for credentials.
- A scenario is **not executed** until evidence is captured.

## Common setup

```powershell
# From repo root
$OutRoot = "artifacts/resource-baseline/workload"
New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null

# Confirm stack
docker compose --env-file .env.docker ps

# Optional: quick health checks (no secrets)
curl.exe -sS http://127.0.0.1:4000/api/v1/health
curl.exe -sS -o NUL -w "frontend_root status=%{http_code} total=%{time_total}s`n" http://127.0.0.1:3000/
```

## Baseline collector commands (safe)

The collector is read-only (no prune/down/rm/volume removal). It records per-sample container CPU/mem/net/block/PIDs/state/restart/OOM and `docker system df`.

```powershell
# Idle reference (short)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 `
  -Once -SkipDockerSystemDf `
  -Services cpmis-frontend,cpmis-api,cpmis-internal,cpmis-worker,cpmis-mongo,cpmis-prometheus,cpmis-grafana,cpmis-alertmanager

# During a workload (example: 10 minutes, 5s interval)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 `
  -IntervalSeconds 5 -DurationMinutes 10 `
  -Services cpmis-frontend,cpmis-api,cpmis-internal,cpmis-worker,cpmis-mongo,cpmis-prometheus,cpmis-grafana,cpmis-alertmanager `
  -OutputPath "artifacts/resource-baseline/workload/<scenario>-docker-baseline.csv"

# Stop early but still write metadata
New-Item -ItemType File -Force -Path "artifacts/resource-baseline/workload/stop.txt" | Out-Null
# (start collector with -StopFile "artifacts/resource-baseline/workload/stop.txt")
```

## How to measure HTTP latency and P95

Use repeated requests against implemented endpoints. Record status code, total time, and response size. Do not include credentials in saved command logs.

```powershell
# Example: unauthenticated API health latency sample (N requests)
$N = 30
$results = 1..$N | ForEach-Object {
  $line = curl.exe -sS -o NUL -w "%{http_code} %{time_total}" http://127.0.0.1:4000/api/v1/health
  $parts = $line -split ' '
  [pscustomobject]@{ status = [int]$parts[0]; seconds = [double]::Parse($parts[1], [System.Globalization.CultureInfo]::InvariantCulture) }
}
$ok = $results | Where-Object { $_.status -ge 200 -and $_.status -lt 400 }
$sorted = $ok.seconds | Sort-Object
$p95Index = [Math]::Max([Math]::Ceiling($sorted.Count * 0.95) - 1, 0)
[pscustomobject]@{
  count = $results.Count
  ok = $ok.Count
  errors = $results.Count - $ok.Count
  min_s = ($sorted | Select-Object -First 1)
  p50_s = $sorted[[Math]::Floor(($sorted.Count - 1) * 0.5)]
  p95_s = $sorted[$p95Index]
  max_s = ($sorted | Select-Object -Last 1)
} | Format-List
```

For authenticated endpoints, first establish a session (cookie jar) using a local test account:

```powershell
# Local test credentials (do not hardcode secrets in repo)
$portal = "administrator" # or project_manager / site_engineer / quantity_surveyor
$email = $env:CPMIS_TEST_EMAIL
$password = $env:CPMIS_TEST_PASSWORD
$cookieJar = Join-Path $env:TEMP "cpmis-workload-cookies.txt"
Remove-Item $cookieJar -ErrorAction SilentlyContinue

# Sign-in (same-origin headers required by API)
curl.exe -sS -c $cookieJar -X POST "http://127.0.0.1:4000/api/v1/cpmis/auth/sign-in" `
  -H "Content-Type: application/json" `
  -H "Origin: http://localhost:3000" `
  -H "Host: localhost:3000" `
  --data "{\"portal\":\"$portal\",\"email\":\"$email\",\"password\":\"$password\"}"
```

Then reuse `-b $cookieJar -c $cookieJar` for authenticated API requests. For mutation endpoints, also include the required CSRF/origin behavior expected by the API (see `backend/src/lib/session.ts` / `auth-bridge.ts`); if a request is rejected, record the rejection as evidence and fix the test setup rather than bypassing security.

## How to measure job duration and failure rates

### Job records (Mongo, source of truth for job lifecycle)

```powershell
# Verify internal_jobs exists (read-only)
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); printjson({db:db.getName(), hasInternalJobs:db.getCollectionNames().includes('internal_jobs')})"

# Recent jobs for a scenario window (adjust timestamps)
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); printjson(db.internal_jobs.find({createdAt:{`$gte:new Date('2026-01-01T00:00:00Z')}},{_id:0,jobId:1,type:1,status:1,attemptsMade:1,maxAttempts:1,createdAt:1,startedAt:1,completedAt:1,runAt:1,updatedAt:1}).sort({createdAt:-1}).limit(20).toArray())"

# Status counts
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); printjson(db.internal_jobs.aggregate([{`$group:{_id:'`$status',count:{`$sum:1}}},{`$sort:{_id:1}}]).toArray())"
```

Compute duration from `startedAt` to `completedAt` for succeeded/failed terminal jobs. Record:
- `jobId`, `type`, `status`, `attemptsMade/maxAttempts`
- queue wait (`startedAt - createdAt` or `startedAt - runAt` when scheduled)
- execution duration (`completedAt - startedAt`)
- failure reason code (if present) without copying sensitive payloads

### Prometheus metrics (rates/latency/failures)

Prometheus scrapes (see `docker/prometheus/prometheus.yml`):
- API: `cpmis-api` -> `api:4000/metrics` (bearer auth via secret file)
- Internal: `cpmis-internal` -> `internal:4010/metrics` (bearer auth)
- Worker: `cpmis-worker` -> `worker:4020/metrics`

Use Prometheus UI (`http://127.0.0.1:9090`) for ad hoc queries; record the query, time window, and result. Example PromQL (confirm metric names in UI before relying on them):

```promql
# API request rate by status class
sum(rate(cpmis_api_http_requests_total[5m])) by (status_class)

# API p95 latency (seconds) by route
histogram_quantile(0.95, sum(rate(cpmis_api_http_request_duration_seconds_bucket[5m])) by (le, route))

# Internal service p95 latency
histogram_quantile(0.95, sum(rate(cpmis_internal_http_request_duration_seconds_bucket[5m])) by (le, route))

# Worker outcomes/failure rate
sum(rate(cpmis_worker_jobs_total[5m])) by (job_type, outcome)

# Worker p95 execution duration by job type/outcome
histogram_quantile(0.95, sum(rate(cpmis_worker_job_duration_seconds_bucket[5m])) by (le, job_type, outcome))

# Worker heartbeat failures
sum(rate(cpmis_worker_heartbeats_total[5m])) by (result)
```

If a metric name differs, use Prometheus "Metrics explorer" / `/api/v1/label/__name__/values` and record the actual name used.

## MongoDB WiredTiger / resource measurement

Run before/during/after a scenario (read-only):

```powershell
# WiredTiger cache/eviction/memory snapshot
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); const s=db.serverStatus(); const c=s.wiredTiger.cache; printjson({ts:new Date(), db:db.getName(), mem:s.mem, connections:s.connections, opcounters:s.opcounters, cache:{bytes_currently_in_cache:c['bytes currently in the cache'], max_bytes_configured:c['maximum bytes configured'], dirty_bytes:c['tracked dirty bytes in the cache'], pages_evicted:c['pages evicted by application threads'], modified_pages_evicted:c['modified pages evicted'], unmodified_pages_evicted:c['unmodified pages evicted'], pages_read_into_cache:c['pages read into cache'], pages_written_from_cache:c['pages written from cache']}})"

# DB stats (explicit DB)
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); printjson(db.stats())"
```

For portal DB impact (when scenario uses portal state/actions), repeat `db.stats()` for the relevant portal DB (for example `vertexa_admin` / `vertexa_pm` / `vertexa_se` / `vertexa_qs` / `vertexa_cpmis`) using explicit `getSiblingDB(...)`. Do not guess which DB was affected; verify from the scenario.

## Scenarios

Each scenario includes: purpose, implemented features/endpoints, services to monitor, measurements, commands, and evidence to record. All are **not executed** by this document.

### F1 — Frontend public page load (baseline web)

- **Purpose:** measure frontend container response/CPU/memory under simple public HTTP load.
- **Implemented features:** Next.js public routes (`/`, `/vertexa`, `/pm/login`, `/admin/login`) served by `cpmis-frontend`.
- **Services to monitor:** `cpmis-frontend` (primary), `cpmis-api` (should remain mostly idle), `cpmis-prometheus`.
- **Measurements:** HTTP status/time_total (p50/p95/max/error count), frontend CPU%, mem usage/%, PIDs, restarts/OOM.
- **Load pattern (normal):** 30 sequential requests to `/` and `/vertexa`.
- **Load pattern (peak):** 5–10 minute repeated requests (controlled concurrency only if you have a safe local tool; otherwise sequential loops). Record actual concurrency used.

```powershell
# Collector (start before load)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 `
  -IntervalSeconds 5 -DurationMinutes 10 `
  -Services cpmis-frontend,cpmis-api,cpmis-prometheus `
  -OutputPath "artifacts/resource-baseline/workload/F1-frontend-public.csv"

# Public page latency sample
$urls = @('http://127.0.0.1:3000/','http://127.0.0.1:3000/vertexa','http://127.0.0.1:3000/pm/login')
foreach ($u in $urls) { 1..10 | ForEach-Object { curl.exe -sS -o NUL -w "$u status=%{http_code} total=%{time_total}`n" $u } }
```

**Evidence:** collector CSV/meta, latency output, start/end UTC, any 5xx/timeout.

### F2 — Authenticated frontend workspace navigation

- **Purpose:** measure frontend+API behavior during real authenticated navigation.
- **Implemented features:** Next.js login pages and workspace pages (`/pm/login`, `/admin/login`, `/pm/*`, `/admin/*`); BFF calls to API (`/api/cpmis/*` on frontend; proxies to API).
- **Services to monitor:** `cpmis-frontend`, `cpmis-api`, `cpmis-mongo`.
- **Measurements:** browser network timing (or `curl` for BFF endpoints), API request latency/failure rates in Prometheus, container CPU/mem/PIDs.
- **Method:** manual browser run with DevTools Network tab (preferred for authenticated UI). Record scenario steps and timestamps.

**Evidence:** collector CSV/meta, Prometheus query screenshots/values, manual step log (portal, pages visited, start/end UTC). Do not capture credentials.

### A1 — API health/read latency (unauthenticated control)

- **Purpose:** control measurement for Express API overhead.
- **Implemented features:** `GET /api/v1/health`, `GET /api/v1/health/live`, `GET /api/v1/health/ready` (`backend/src/routes/health.js`).
- **Services to monitor:** `cpmis-api`, `cpmis-mongo` (ready check touches DB).
- **Measurements:** p50/p95/max latency, error count, API CPU/mem/PIDs.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 `
  -IntervalSeconds 5 -DurationMinutes 5 `
  -Services cpmis-api,cpmis-mongo `
  -OutputPath "artifacts/resource-baseline/workload/A1-api-health.csv"

# Run the P95 sample snippet against /api/v1/health and /api/v1/health/ready
```

**Evidence:** latency summary, collector CSV/meta, Prometheus p95/5xx query results.

### A2 — Authenticated API read (portal state)

- **Purpose:** characterize authenticated read load on session + portal state path.
- **Implemented features:** `POST /api/v1/cpmis/auth/sign-in` (`backend/src/routes/cpmis.ts`), `GET /api/v1/cpmis/portal/:portal/state` (requires session cookie).
- **Services to monitor:** `cpmis-api`, `cpmis-mongo`.
- **Measurements:** sign-in latency, state-read latency p50/p95/max, 4xx/5xx rate, CPU/mem/PIDs.

```powershell
# After sign-in cookie jar is created (see setup)
1..30 | ForEach-Object {
  curl.exe -sS -o NUL -w "state status=%{http_code} total=%{time_total}`n" `
    -b $cookieJar `
    -H "Origin: http://localhost:3000" -H "Host: localhost:3000" `
    "http://127.0.0.1:4000/api/v1/cpmis/portal/$portal/state"
}
```

**Evidence:** latency summary, collector CSV/meta, no cookie/token values recorded.

### A3 — Authenticated API business operations (safe representative writes)

- **Purpose:** measure write-path behavior on real business endpoints.
- **Implemented features (examples, choose by role/data availability):** `GET/POST /api/v1/cpmis/business/projects` (admin), `GET/POST /api/v1/cpmis/business/tasks`, `POST /api/v1/cpmis/business/tasks/:id/progress`, `GET /api/v1/cpmis/business/boq` (all in `backend/src/routes/business.ts`). Use only test data.
- **Services to monitor:** `cpmis-api`, `cpmis-mongo`, `cpmis-frontend` (if driven through UI).
- **Measurements:** per-endpoint latency, HTTP status distribution, Mongo opcounters/cache deltas, API/mongo CPU/mem/PIDs.
- **Safety:** use a disposable/test project and non-destructive records. Do not delete/overwrite user-owned production data.

**Evidence:** exact endpoints used, request counts, timestamps, collector CSV/meta, Prometheus rates/p95.

### D1 — BOQ import preview (document parsing/upload)

- **Purpose:** characterize multipart upload + parse/validation path.
- **Implemented features:** `POST /api/v1/cpmis/business/boq/import/preview` (multer upload, 25 MB limit) and `POST /api/v1/cpmis/business/boq/import/accept` (`backend/src/routes/business.ts`); worker-side BOQ parser also exists (`boq.parse`, `backend/internal_service/processing/boq_parse.py`).
- **Services to monitor:** `cpmis-api`, `cpmis-mongo`, `cpmis-frontend` (if UI-driven), `cpmis-internal`/`cpmis-worker` only if using `boq.parse` job path.
- **Measurements:** upload time, response status, payload/file size, API CPU/mem/PIDs/tmpfs, Mongo write/load indicators.
- **Load pattern:** small/typical/large representative BOQ files (sanitized test data). Run preview first; use accept only in a disposable test project.

```powershell
# Preview import (authenticated cookie jar + CSRF/origin as required)
curl.exe -sS -o NUL -w "boq_preview status=%{http_code} total=%{time_total}`n" `
  -b $cookieJar `
  -H "Origin: http://localhost:3000" -H "Host: localhost:3000" `
  -F "file=@C:\path\to\sanitized-test-boq.csv" `
  "http://127.0.0.1:4000/api/v1/cpmis/business/boq/import/preview?projectId=<test-project-id>"
```

**Evidence:** file size/category (not file contents), endpoint used, status/latency, collector CSV/meta.

### D2 — Document/report generation export

- **Purpose:** measure synchronous report/export generation.
- **Implemented features:** `GET /api/v1/cpmis/reports/workbook?project=...` and `GET /api/v1/cpmis/reports/monthly-progress?month=YYYY-MM&project=...` (`backend/src/routes/cpmis-remaining.ts`); `POST /api/v1/cpmis/pm/costs/pdf` (cost PDF).
- **Services to monitor:** `cpmis-api`, `cpmis-mongo`.
- **Measurements:** response time, response size, status code, CPU/mem/PIDs during generation.

```powershell
curl.exe -sS -o "$OutRoot\monthly-progress.xlsx" -w "monthly status=%{http_code} total=%{time_total} size=%{size_download}`n" `
  -b $cookieJar -H "Origin: http://localhost:3000" -H "Host: localhost:3000" `
  "http://127.0.0.1:4000/api/v1/cpmis/reports/monthly-progress?month=2026-12&project=all"
```

**Evidence:** status/time/size, collector CSV/meta, Prometheus route latency. Do not commit generated exports containing real project data.

### J1 — Background job lifecycle (queue/claim/execute)

- **Purpose:** characterize worker and internal-service job processing.
- **Implemented features:** job creation/status/retry via `POST/GET /api/v1/cpmis/jobs/*` (`backend/src/routes/cpmis-jobs.ts`); internal job API (`backend/internal_service/main.py`); worker (`backend/internal_service/worker.py`); handlers: `internal.echo`, `analytics.project`, `analytics.predictive`, `report.monthly-progress`, `report.project-workbook`, `boq.parse`.
- **Services to monitor:** `cpmis-worker`, `cpmis-internal`, `cpmis-mongo`, `cpmis-api` (if created via API).
- **Measurements:** queue wait, execution duration, attempts, success/failure/retry counts, worker CPU/mem/PIDs, internal API p95.

```powershell
# Start collector
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 `
  -IntervalSeconds 5 -DurationMinutes 10 `
  -Services cpmis-api,cpmis-internal,cpmis-worker,cpmis-mongo `
  -OutputPath "artifacts/resource-baseline/workload/J1-jobs.csv"

# Create jobs via authenticated admin session (preferred path through API surface)
# POST /api/v1/cpmis/jobs with JSON { "type":"internal.echo", "payload":{...} }
# or use the workflow endpoints:
# POST /api/v1/cpmis/jobs/reports/analytics
# POST /api/v1/cpmis/jobs/reports/predictive
# POST /api/v1/cpmis/jobs/reports/monthly-progress
# POST /api/v1/cpmis/jobs/reports/workbook
# POST /api/v1/cpmis/jobs/boq/parse
```

For direct internal-service smoke (no host port published), run inside the internal container using its own environment key without printing it:

```powershell
docker exec -i cpmis-internal python -c "import json,os,urllib.request; key=os.environ.get('INTERNAL_SERVICE_KEY',''); body=json.dumps({'type':'internal.echo','payload':{'source':'workload-runbook'}}).encode(); req=urllib.request.Request('http://127.0.0.1:4010/jobs', data=body, headers={'Content-Type':'application/json','X-Internal-Service-Key':key}); r=urllib.request.urlopen(req, timeout=10); print(r.status)"
```

**Evidence:** job IDs, job JSON (redacted), collector CSV/meta, Prometheus worker metrics, Mongo status counts before/after.

### M1 — MongoDB read pressure (representative queries)

- **Purpose:** observe Mongo behavior during read-heavy API/report scenarios.
- **Implemented features:** portal state reads (`/portal/:portal/state`), business list/read endpoints, report generation queries.
- **Services to monitor:** `cpmis-mongo`, `cpmis-api`.
- **Measurements:** mongo CPU/mem/PIDs/block I/O, `serverStatus().opcounters`, `serverStatus().wiredTiger.cache`, query latency from API side.

Use the WiredTiger command from this runbook before/after A2/D2 runs.

### M2 — MongoDB write pressure (representative state changes)

- **Purpose:** observe Mongo during controlled writes.
- **Implemented features:** authenticated create/update actions (business endpoints) on disposable test data.
- **Services to monitor:** `cpmis-mongo`, `cpmis-api`.
- **Measurements:** opcounters (`insert/update/command`), WiredTiger dirty bytes/cache eviction, disk/block I/O, API write latency.

### MON1 — Monitoring overhead under workload

- **Purpose:** confirm observability stack remains stable during workload capture.
- **Implemented features:** Prometheus scrapes (`api/internal/worker` jobs), Grafana dashboards, Alertmanager.
- **Services to monitor:** `cpmis-prometheus`, `cpmis-grafana`, `cpmis-alertmanager`.
- **Measurements:** Prometheus/Grafana/Alertmanager CPU/mem/PIDs, scrape health (`up`), rule evaluation errors (Prometheus UI), dashboard availability.

```powershell
# Prometheus target health (read-only)
curl.exe -sS "http://127.0.0.1:9090/api/v1/targets" | Out-File -Encoding utf8 "$OutRoot\prometheus-targets.json"

# Grafana health
curl.exe -sS "http://127.0.0.1:3005/api/health"
```

## Normal vs peak workload recording

For every executed scenario, record both:

| Dimension | Normal | Peak |
|---|---|---|
| Duration | 5-15 min steady run | Short burst or sustained max-safe run (document exact duration) |
| Concurrency/users | 1 operator or low request rate | Explicitly measured higher concurrency/rate (only what was actually run) |
| Data size | Small/typical record/file | Largest safe representative record/file |
| Job volume | 1-few jobs | Batch (N jobs) with known count |
| Evidence | Collector CSV/meta + timings + Prometheus queries | Same evidence plus saturation symptoms (latency growth, queue depth, retries, OOM/restarts) |

Never label a run "peak" without the actual parameters used.

## Evidence template (per run)

```text
Scenario: <ID/name>
Status: NOT EXECUTED | EXECUTED
Start UTC:
End UTC:
Services monitored:
Workload parameters (requests, concurrency, file size, job count):
Commands executed (redacted):
Collector artifacts (local, gitignored):
Prometheus queries/results:
Job IDs/statuses/durations:
Mongo before/after snapshots:
Observed errors/timeouts:
Measured values:
Estimates/hypotheses (clearly separated):
```

## Exit criteria for Step 2

- Runbook reviewed against real routes/job types/service names.
- At least one executed scenario per category (frontend, authenticated API, document processing, background jobs, MongoDB, monitoring) **or** explicitly marked not executed with blocker.
- Each executed scenario has collector artifact + latency/job/Mongo evidence as applicable.
- Normal and peak parameters recorded for executed scenarios.
- Sanitized summary committed; raw artifacts kept local.
- No CPU/memory/PID limits applied.

## Current status

- **CI evidence (collector workflow):** confirmed passing for commit `240ca4757f1d24919ab285890b25e9cf9fb4d830` (GitHub Actions run 50510659925). This confirms collector workflow execution, not workload characterization.
- **Idle baseline:** completed (local, sanitized summary in docs).
- **Workload scenarios:** NOT EXECUTED. This document defines how to execute them; it does not claim results.
