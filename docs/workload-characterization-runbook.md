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
| `frontend` | `cpmis-frontend` | Next.js web app / BFF (single origin `:3000`, pathname-routed portals) | Public page loads, authenticated UI navigation, BFF API calls. |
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
- Record **start/end UTC** timestamps for every run (`Get-Date).ToUniversalTime().ToString("o")`).
- Keep raw machine-specific artifacts local (`artifacts/resource-baseline/` is gitignored). Commit only sanitized CPMIS summaries.
- Separate **measured** values (collector CSV, Prometheus query output, job records, HTTP timings) from **estimates** (expected bottlenecks, hypotheses).
- Do not apply CPU/memory/PID limits, do not run `docker compose down -v`, and do not run destructive Docker cleanup.
- Do not expose secrets/tokens in commands or artifacts. Do not print or persist credentials or session cookies.
- A scenario is **NOT EXECUTED** until runtime evidence is captured.

## Repeatability and evidence standard

- For each **executed** scenario, perform **at least three independent runs**.
- Each run gets its own start/end UTC timestamps, its own collector artifact, and its own latency/job/Mongo evidence.
- Record the actual parameters used per run: request count, sequential/concurrent mode, actual concurrency (if any), file size, job count, project/data scope.
- Distinguish **idle**, **normal**, and **peak** observations. A sequential loop is baseline/sequential evidence, not peak-concurrency evidence.
- If a scenario has no runtime evidence, leave it marked **NOT EXECUTED**.

## Common setup

```powershell
# From repo root
$OutRoot = "artifacts/resource-baseline/workload"
New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null

# Confirm stack
docker compose --env-file .env.docker ps

# Liveness (process alive; no dependency checks): backend/src/routes/health.js GET /
curl.exe -sS http://127.0.0.1:4000/api/v1/health

# Readiness (MongoDB dependency check): backend/src/routes/health.js GET /ready
curl.exe -sS http://127.0.0.1:4000/api/v1/health/ready

# Frontend public check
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
  -OutputPath "artifacts/resource-baseline/workload/<scenario>-run1-docker-baseline.csv"

# Stop early but still write metadata
New-Item -ItemType File -Force -Path "artifacts/resource-baseline/workload/stop.txt" | Out-Null
# (start collector with -StopFile "artifacts/resource-baseline/workload/stop.txt")
```

## How to measure HTTP latency and P95 (sequential sample)

This is a **sequential request sample**, not a concurrency benchmark. Run it as a baseline/normal measurement. For concurrency, use the separate concurrency scenario.

```powershell
# Example: sequential unauthenticated API health latency sample (N requests)
$N = 30
$results = 1..$N | ForEach-Object {
  $line = curl.exe -sS -o NUL -w "%{http_code} %{time_total}" http://127.0.0.1:4000/api/v1/health
  $parts = $line -split ' '
  $status = 0
  $seconds = $null
  [void][int]::TryParse($parts[0], [ref]$status)
  $parsedSeconds = 0.0
  if ($parts.Count -gt 1 -and [double]::TryParse($parts[1], [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$parsedSeconds)) {
    $seconds = $parsedSeconds
  }
  [pscustomobject]@{ status = $status; seconds = $seconds }
}

$total = $results.Count
$ok = @($results | Where-Object { $_.status -ge 200 -and $_.status -lt 400 -and $null -ne $_.seconds })
$failed = $total - $ok.Count
$statusDistribution = @($results | Group-Object status | Sort-Object Name | ForEach-Object { "{0}={1}" -f $_.Name, $_.Count }) -join ', '

$summary = [ordered]@{
  mode = 'sequential'
  total_requests = $total
  successful_requests = $ok.Count
  failed_requests = $failed
  status_distribution = $statusDistribution
  min_s = $null
  p50_s = $null
  p95_s = $null
  max_s = $null
}

if ($ok.Count -gt 0) {
  $sorted = @($ok.seconds | Sort-Object)
  $p50Index = [Math]::Floor(($sorted.Count - 1) * 0.5)
  $p95Index = [Math]::Max([Math]::Ceiling($sorted.Count * 0.95) - 1, 0)
  $summary.min_s = $sorted[0]
  $summary.p50_s = $sorted[$p50Index]
  $summary.p95_s = $sorted[$p95Index]
  $summary.max_s = $sorted[$sorted.Count - 1]
}

[pscustomobject]$summary | Format-List
```

If `successful_requests` is 0, percentiles remain `null` and the failure/status distribution is the evidence.

## Authenticated API setup (safe)

Use local test credentials from environment variables. Do not hardcode, print, or persist credentials or session cookies.

```powershell
# Local test credentials (do not hardcode secrets in repo)
$portal = "administrator" # or project_manager / site_engineer / quantity_surveyor
$email = $env:CPMIS_TEST_EMAIL
$password = $env:CPMIS_TEST_PASSWORD
$cookieJar = Join-Path $env:TEMP "cpmis-workload-cookies.txt"
Remove-Item $cookieJar -ErrorAction SilentlyContinue

# PowerShell-native JSON construction (avoids manual escaping issues)
$body = @{
  portal = $portal
  email = $email
  password = $password
} | ConvertTo-Json -Compress

curl.exe -sS -c $cookieJar `
  -X POST "http://127.0.0.1:4000/api/v1/cpmis/auth/sign-in" `
  -H "Content-Type: application/json" `
  -H "Origin: http://localhost:3000" `
  -H "Host: localhost:3000" `
  --data-binary "$body"
```

Then reuse `-b $cookieJar -c $cookieJar` for authenticated API requests. For mutation endpoints, also include the required CSRF/origin behavior expected by the API (`backend/src/lib/session.ts` / `backend/src/lib/auth-bridge.ts`); if a request is rejected, record the rejection as evidence and fix the test setup rather than bypassing security.

## How to measure job duration and failure rates

### Job records (Mongo, source of truth for job lifecycle)

Collection/fields verified against `backend/internal_service/jobs.py`: database `vertexa_internal`, collection `internal_jobs` (`vertexa_internal.internal_jobs`), fields include `jobId`, `type`, `status`, `attemptsMade`, `maxAttempts`, `createdAt`, `startedAt`, `completedAt`, `runAt`, `updatedAt`, `result`, `lastError`, `history`.

```powershell
# Capture run window (UTC)
$runStartUtc = (Get-Date).ToUniversalTime().ToString("o")
# ...execute scenario...
$runEndUtc = (Get-Date).ToUniversalTime().ToString("o")

# Verify internal_jobs exists (read-only)
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); printjson({db:db.getName(), hasInternalJobs:db.getCollectionNames().includes('internal_jobs')})"

# Jobs created in the actual run window (set RUN_START_UTC / RUN_END_UTC)
$runStartUtc = "<RUN_START_UTC>"
$runEndUtc = "<RUN_END_UTC>"
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); const start=new Date('$runStartUtc'); const end=new Date('$runEndUtc'); printjson(db.internal_jobs.find({createdAt:{`$gte:start,`$lte:end}},{_id:0,jobId:1,type:1,status:1,attemptsMade:1,maxAttempts:1,createdAt:1,startedAt:1,completedAt:1,runAt:1,updatedAt:1}).sort({createdAt:-1}).limit(50).toArray())"

# Status counts for the same run window
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); const start=new Date('$runStartUtc'); const end=new Date('$runEndUtc'); printjson(db.internal_jobs.aggregate([{`$match:{createdAt:{`$gte:start,`$lte:end}}},{`$group:{_id:'`$status',count:{`$sum:1}}},{`$sort:{_id:1}}]).toArray())"
```

Compute duration from `startedAt` to `completedAt` for terminal jobs. Record:
- `jobId`, `type`, `status`, `attemptsMade/maxAttempts`
- queue wait (`startedAt - createdAt` or `startedAt - runAt` when scheduled)
- execution duration (`completedAt - startedAt`)
- failure category only if needed; do not copy sensitive payloads or raw failure details into committed evidence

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

If a metric name differs, use Prometheus Metrics Explorer / `/api/v1/label/__name__/values` and record the actual name used.

## MongoDB WiredTiger / resource measurement

Run before/during/after a scenario (read-only). Set the database explicitly.

```powershell
# WiredTiger cache/eviction/memory snapshot
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); const s=db.serverStatus(); const c=s.wiredTiger.cache; printjson({ts:new Date(), db:db.getName(), mem:s.mem, connections:s.connections, opcounters:s.opcounters, cache:{bytes_currently_in_cache:c['bytes currently in the cache'], max_bytes_configured:c['maximum bytes configured'], dirty_bytes:c['tracked dirty bytes in the cache'], pages_evicted:c['pages evicted by application threads'], modified_pages_evicted:c['modified pages evicted'], unmodified_pages_evicted:c['unmodified pages evicted'], pages_read_into_cache:c['pages read into cache'], pages_written_from_cache:c['pages written from cache']}})"

# DB stats (explicit DB)
docker exec -i cpmis-mongo mongosh --quiet --eval "db=db.getSiblingDB('vertexa_internal'); printjson(db.stats())"
```

For portal DB impact (when scenario uses portal state/actions), repeat `db.stats()` for the relevant portal DB using explicit `getSiblingDB(...)` (e.g. `vertexa_admin`, `vertexa_pm`, `vertexa_se`, `vertexa_qs`, `vertexa_cpmis`). Do not guess which DB was affected; verify from the scenario.

## Scenarios

Each scenario includes purpose, implemented features/endpoints, services to monitor, measurements, commands, and evidence to record. All are **NOT EXECUTED** by this document.

### F1 — Frontend public page load (sequential baseline)

- **Purpose:** measure frontend container response/CPU/memory under simple sequential public HTTP load.
- **Implemented features:** Next.js public routes (`/`, `/vertexa`, `/pm/login`, `/admin/login`) served by `cpmis-frontend`.
- **Services to monitor:** `cpmis-frontend` (primary), `cpmis-api` (should remain mostly idle), `cpmis-prometheus`.
- **Measurements:** HTTP status/time_total (p50/p95/max/error count), frontend CPU%, mem usage/%, PIDs, restarts/OOM.
- **Load pattern (normal/sequential):** 30 sequential requests to `/` and `/vertexa` (or documented equivalent). This is **not** a concurrency test.

```powershell
# Collector (start before load)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 `
  -IntervalSeconds 5 -DurationMinutes 10 `
  -Services cpmis-frontend,cpmis-api,cpmis-prometheus `
  -OutputPath "artifacts/resource-baseline/workload/F1-frontend-public-run1.csv"

# Public page sequential latency sample
$urls = @('http://127.0.0.1:3000/','http://127.0.0.1:3000/vertexa','http://127.0.0.1:3000/pm/login')
foreach ($u in $urls) { 1..10 | ForEach-Object { curl.exe -sS -o NUL -w "$u status=%{http_code} total=%{time_total}`n" $u } }
```

**Evidence:** collector CSV/meta, latency summary, start/end UTC, any 5xx/timeout.

### F2 — Authenticated frontend workspace navigation

- **Purpose:** measure frontend+API behavior during real authenticated navigation.
- **Implemented features:** Next.js login pages and workspace pages (`/pm/login`, `/admin/login`, `/pm/*`, `/admin/*`); BFF calls to API.
- **Services to monitor:** `cpmis-frontend`, `cpmis-api`, `cpmis-mongo`.
- **Measurements:** browser network timing (DevTools) or BFF endpoint timing, API request latency/failure rates in Prometheus, container CPU/mem/PIDs.
- **Method:** manual browser run with DevTools Network tab (preferred for authenticated UI). Record scenario steps and timestamps.

**Evidence:** collector CSV/meta, Prometheus query values, manual step log (portal, pages visited, start/end UTC). Do not capture credentials.

### A1 — API health/read latency (unauthenticated control)

- **Purpose:** control measurement for Express API overhead.
- **Implemented features (verified in `backend/src/routes/health.js`, mounted by `backend/src/index.js`):**
  - `GET /api/v1/health` — liveness: process is running and can respond; no dependency checks.
  - `GET /api/v1/health/ready` — readiness: checks MongoDB dependency (`ping`) and returns 503 when unavailable.
- **Services to monitor:** `cpmis-api`, `cpmis-mongo` (ready check touches DB).
- **Measurements:** p50/p95/max latency, error count, status distribution, API CPU/mem/PIDs.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/collect-docker-baseline.ps1 `
  -IntervalSeconds 5 -DurationMinutes 5 `
  -Services cpmis-api,cpmis-mongo `
  -OutputPath "artifacts/resource-baseline/workload/A1-api-health-run1.csv"

# Run the sequential P95 sample snippet against /api/v1/health and /api/v1/health/ready separately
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
  -OutputPath "artifacts/resource-baseline/workload/J1-jobs-run1.csv"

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

### C1 — Controlled concurrency (separate scenario, blocked unless tool exists)

- **Purpose:** measure behavior under concurrent requests. This is **not** the same as the sequential latency sample.
- **Status:** **BLOCKED by default** until an existing installed load-testing tool is confirmed.
- **Tool rule:** use an existing installed load-testing tool only if available (for example `k6`, `hey`, or `ab`). Do not silently add a new dependency. Do not use `npx` package downloads as an implicit dependency install.
- **If no tool is available:** mark C1 NOT EXECUTED and record the blocker. Required evidence once unblocked: tool name/version, exact command, target endpoint, concurrency level, request count/duration, success/failure counts, status distribution, latency percentiles, and collector/Prometheus artifacts for the same run window.

```powershell
# Check for an existing installed tool (examples)
Get-Command k6 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
Get-Command hey -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
Get-Command ab -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
```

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

For every executed scenario, record both where applicable:

| Dimension | Normal | Peak |
|---|---|---|
| Duration | 5-15 min steady run | Short burst or sustained max-safe run (document exact duration) |
| Concurrency/users | 1 operator or sequential low-rate requests | Explicitly measured higher concurrency/rate (only what was actually run; C1 blocked unless tool exists) |
| Data size | Small/typical record/file | Largest safe representative record/file |
| Job volume | 1-few jobs | Batch (N jobs) with known count |
| Evidence | Collector CSV/meta + timings + Prometheus queries | Same evidence plus saturation symptoms (latency growth, queue depth, retries, OOM/restarts) |

Never label a run "peak" without the actual parameters used. Never label sequential requests as peak concurrency.

## Evidence template (per run)

```text
Scenario: <ID/name>
Run: <1|2|3>
Status: NOT EXECUTED | EXECUTED
Start UTC:
End UTC:
Services monitored:
Workload parameters (sequential/concurrent, actual concurrency, request count, file size, job count):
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
- For each executed scenario: **at least three independent runs**, each with its own timestamps and evidence.
- Each executed run records actual concurrency, request count, file size, and/or job count as applicable.
- Idle, normal, and peak observations are distinguished; sequential samples are not reported as concurrency tests.
- At least one executed scenario per category (frontend, authenticated API, document processing, background jobs, MongoDB, monitoring) **or** explicitly marked NOT EXECUTED with blocker.
- Sanitized summary committed; raw artifacts kept local.
- No CPU/memory/PID limits applied.

## Current status

- **CI evidence (collector workflow):** confirmed passing for commit `240ca4757f1d24919ab285890b25e9cf9fb4d830` (GitHub Actions run 50510659925). This confirms collector workflow execution, not workload characterization.
- **Idle baseline:** completed (local, sanitized summary in docs).
- **Workload scenarios:** NOT EXECUTED. This document defines how to execute them; it does not claim results.
- **Controlled concurrency (C1):** NOT EXECUTED / BLOCKED by default until an existing installed load-testing tool is confirmed.
