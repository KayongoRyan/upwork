# CPMIS Metrics (Phase 5.2.1 instrumentation + Phase 5.2.2 Prometheus collection)

This document describes the CPMIS application metrics and the Prometheus collector configuration.

## Architecture

- **Instrumentation (Phase 5.2.1):** Express API, FastAPI internal service, and background worker emit Prometheus-format metrics with bounded labels only.
- **Collection (Phase 5.2.2):** a Prometheus container scrapes those endpoints on the private Docker `backend-net` network.
- **Exposure:** metrics endpoints are private. They are not exposed through the Next.js frontend and are not unauthenticated public routes. The Prometheus UI is bound to localhost only.
- **Label policy (bounded):** only fixed labels with bounded values are emitted. The implementation never uses user IDs, request IDs, job IDs, email addresses, raw request paths, secrets, or tokens as metric labels.

## Prometheus scrape targets

Configured in `docker/prometheus/prometheus.yml` (mounted read-only into the Prometheus container).

| Job | Target | Metrics path | Auth | Network |
|---|---|---|---|---|
| `cpmis-api` | `api:4000` | `/metrics` | `Authorization: Bearer <INTERNAL_SERVICE_KEY>` via `credentials_file: /run/secrets/internal_service_key` | `backend-net` only |
| `cpmis-internal` | `internal:4010` | `/metrics` | `Authorization: Bearer <INTERNAL_SERVICE_KEY>` via `credentials_file: /run/secrets/internal_service_key` | `backend-net` only |
| `cpmis-worker` | `worker:4020` | `/metrics` | None (private network endpoint; no business API) | `backend-net` only |

- **Scrape interval:** 15s (global and per-job).
- **Scrape timeout:** 10s.
- **Retention:** 15 days (`--storage.tsdb.retention.time=15d`).
- **TSDB storage:** named Docker volume `prometheus_data`.

## Authentication

### API / FastAPI metrics endpoints

`GET /metrics` on the Express API and FastAPI internal service accepts either:

- `X-Internal-Service-Key: <INTERNAL_SERVICE_KEY>` (existing header, preserved)
- `Authorization: Bearer <INTERNAL_SERVICE_KEY>` (for Prometheus `credentials_file`)

Behavior:
- **503** `metrics-auth-not-configured` when `INTERNAL_SERVICE_KEY` is missing (fail closed).
- **401** `unauthorized` when credentials are missing or invalid.
- Credential comparison is constant-time.
- Ordinary business endpoints are unchanged.

### Worker metrics endpoint

The worker exposes metrics on a private HTTP listener (`INTERNAL_WORKER_METRICS_HOST:INTERNAL_WORKER_METRICS_PORT`, default `127.0.0.1:4020`; Compose uses `0.0.0.0:4020` on `backend-net` only). It is not a business API and is not published to the host.

## Secret setup (required for Prometheus scraping)

Prometheus reads the bearer token from a Docker secret file mounted at `/run/secrets/internal_service_key`.

1. Ensure `INTERNAL_SERVICE_KEY` is set in `.env.docker` (local, not committed).
2. Create the local secret file with **exactly the same value**:

   ```powershell
   New-Item -ItemType Directory -Force -Path secrets | Out-Null
   Set-Content -Path secrets/internal_service_key `
     -Value 'dev-internal-service-key' `
     -Encoding ascii -NoNewline
   ```

   The value must exactly match `INTERNAL_SERVICE_KEY` in `.env.docker`. On Windows PowerShell, use `-Encoding ascii -NoNewline` to avoid UTF-16/BOM/newline issues that can break authentication.

3. The file path is `secrets/internal_service_key` (ignored by git). Do not commit it.
4. Docker Compose declares the secret in `docker-compose.yml` (`secrets.internal_service_key.file`).

If the secret file is missing, Docker Compose/Prometheus will fail to start or scrape as configured. There is **no unauthenticated fallback**.

## Prometheus UI / health

- **UI (localhost only):** http://localhost:9090
- **Prometheus health:** http://localhost:9090/-/healthy
- **Prometheus readiness:** http://localhost:9090/-/ready
- **Target health:** http://localhost:9090/targets (or API: `http://localhost:9090/api/v1/targets`)

Check targets:

```powershell
Invoke-RestMethod http://localhost:9090/api/v1/targets |
  Select-Object -ExpandProperty data |
  Select-Object -ExpandProperty activeTargets |
  Select-Object scrapePool, scrapeUrl, health, lastError
```

Expected healthy targets: `cpmis-api`, `cpmis-internal`, `cpmis-worker` all `up`.

## Grafana (Phase 5.2.3)

### Architecture

- **Grafana** runs as a Docker Compose service (`grafana/grafana:11.2.2`, pinned) on `backend-net` only.
- It connects to Prometheus via server-side/proxy access at `http://prometheus:9090` (provisioned datasource; not browser-direct).
- Dashboards and datasource are **file-provisioned** from the repository at startup (no manual UI setup required).
- Grafana state is persisted in the named Docker volume `grafana_data`; dashboards remain available after recreation because provisioning files are mounted from the repo.

### Local access / security

- **UI (localhost only):** http://localhost:3005 (container listens on 3000; host binding is `127.0.0.1:3005:3000`).
- **Authentication required:** anonymous access disabled (`GF_AUTH_ANONYMOUS_ENABLED=false`), sign-up/org creation disabled.
- **Admin password:** supplied via Docker secret file `secrets/grafana_admin_password`, mounted as `/run/secrets/grafana_admin_password` and referenced by `GF_SECURITY_ADMIN_PASSWORD__FILE`.
- **No default credentials committed.** Do not print passwords in logs.

Create the local admin password secret (PowerShell):

```powershell
New-Item -ItemType Directory -Force -Path secrets | Out-Null
Set-Content -Path secrets/grafana_admin_password `
  -Value '<strong-local-password>' `
  -Encoding ascii -NoNewline
```

`secrets/` is gitignored.

Note: Grafana reads this secret when initializing its database. If Grafana already has a persistent `grafana_data` volume/database, changing `secrets/grafana_admin_password` alone will not reset the existing admin password.

### Provisioning file locations

- Datasource: `docker/grafana/provisioning/datasources/prometheus.yml` (Prometheus, uid `cpmis-prometheus`, default, proxy access).
- Dashboard provider: `docker/grafana/provisioning/dashboards/dashboards.yml` (loads from `/var/lib/grafana/dashboards`, folder `CPMIS`).
- Dashboard JSON files: `docker/grafana/dashboards/`
  - `cpmis-api.json` (`uid: cpmis-api`) — **CPMIS API Performance**.
  - `cpmis-worker.json` (`uid: cpmis-worker`) — **CPMIS Worker Monitoring**.
  - `cpmis-service-health.json` (`uid: cpmis-service-health`) — **CPMIS Service Health**.
  - `cpmis-internal-service.json` (`uid: cpmis-internal-service`) — **CPMIS Internal Service**.

### Dashboard purpose

- **CPMIS API Performance:** Express request rate, total requests over selected range, 4xx/5xx rates, P50/P95/P99 latency, request rate by route/method. Uses `cpmis_api_http_requests_total` and `cpmis_api_http_request_duration_seconds_bucket`.
- **CPMIS Worker Monitoring:** completed/failed/retried jobs per minute, job execution P50/P95 latency, outcomes by job type, coordinator heartbeat successes/failures, worker scrape availability (`up`). Uses `cpmis_worker_jobs_total`, `cpmis_worker_job_duration_seconds_bucket`, `cpmis_worker_heartbeats_total`, `up`. Distinguishes retry-scheduled outcomes from terminal failures; scrape `up` does not prove job processing is healthy.
- **CPMIS Service Health:** scrape availability for `cpmis-api`/`cpmis-internal`/`cpmis-worker`, overall availability, API/internal 4xx/5xx rates and 5xx ratios, current scrape health. Uses `up` and HTTP request counters. Scrape availability does not prove full business functionality.
- **CPMIS Internal Service:** FastAPI internal request throughput, 4xx/5xx rates, P50/P95/P99 latency, request rate by route/method. Uses `cpmis_internal_http_requests_total` and `cpmis_internal_http_request_duration_seconds_bucket`.

### How to change dashboard definitions

1. Edit the JSON in `docker/grafana/dashboards/`.
2. Keep stable `uid` values (or Grafana will treat it as a new dashboard).
3. Restart Grafana to reload provisioned files: `docker compose --env-file .env.docker restart grafana`.
4. If a provisioned dashboard was edited in UI while `allowUiUpdates` is false, repo JSON remains the source of truth on reload.

### Verify Prometheus data-source connectivity

- Grafana UI: Connections/Data sources/Prometheus -> "Save & test" should report success (or check provisioning logs).
- API check (after login session/cookie not needed if using basic auth): `curl -u admin:<password> http://localhost:3005/api/datasources` should show Prometheus with uid `cpmis-prometheus`.
- Prometheus targets must be `up` at http://localhost:9090/targets.

### Restart Grafana after provisioning changes

```powershell
docker compose --env-file .env.docker restart grafana
``` 

### Grafana admin password reset (safe)

`GF_SECURITY_ADMIN_PASSWORD__FILE` is applied when Grafana **initializes its database** (first start on an empty `grafana_data` volume). Changing `secrets/grafana_admin_password` alone does **not** reset the admin password for an existing persistent Grafana database.

**Safe reset (keeps MongoDB/uploads/Prometheus data):**

1. Update the local secret file (ASCII, no newline) so future fresh initializations match:
   ```powershell
   Set-Content -Path secrets/grafana_admin_password -Value '<new-strong-password>' -Encoding ascii -NoNewline
   ```
2. Reset the password in the existing Grafana database (no volumes deleted):
   ```powershell
   docker compose --env-file .env.docker exec grafana grafana cli admin reset-admin-password '<new-strong-password>'
   ```
3. If you intentionally want a full Grafana-only reset (destroys Grafana users/UI state only; dashboards are re-provisioned from repo files), remove **only** the Grafana container/volume (do **not** use `docker compose down -v`):
   ```powershell
   docker compose --env-file .env.docker stop grafana
   docker compose --env-file .env.docker rm -f grafana
   docker volume rm cpmis_grafana_data
   docker compose --env-file .env.docker up -d grafana
   ```

Do not run `docker compose down -v` for a password reset; it deletes MongoDB/upload/Prometheus volumes too.

## Example PromQL queries

```promql
up
```

```promql
rate(cpmis_api_http_requests_total[5m])
```

```promql
rate(cpmis_internal_http_requests_total[5m])
```

```promql
rate(cpmis_worker_jobs_total[5m])
```

```promql
histogram_quantile(0.95, sum by (le) (rate(cpmis_api_http_request_duration_seconds_bucket[5m])))
```

Notes:
- `up` confirms scrape health, not application traffic.
- Rate/histogram queries depend on actual observations. With zero traffic (or before enough samples), results may be empty or uninformative.
- Generate real requests/jobs before expecting non-zero request/job rates.

## Metric catalog (instrumentation)

### Express API

Source: `backend/src/lib/metrics.js` (middleware) and `backend/src/routes/metrics.js` (endpoint).

| Metric name | Type | Labels | Meaning | Collection source |
|---|---|---|---|---|
| `cpmis_api_http_requests_total` | Counter | `method`, `route`, `status_class` | Total HTTP requests handled by the Express API, counted when the response finishes. | Express middleware (`app.use(metricsMiddleware)`) records every request, including errors and unmatched routes. |
| `cpmis_api_http_request_duration_seconds` | Histogram | `method`, `route`, `status_class` | HTTP request duration in seconds for Express API requests. | Same Express middleware; duration measured with `process.hrtime.bigint()` from request start to response `finish`. Buckets: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds. |

Label values:
- `method`: uppercase HTTP method for `GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`; anything else becomes `OTHER`.
- `route`: Express route template (`baseUrl + route.path`), e.g. `/api/v1/projects/:id`, `/metrics`. Unmatched requests use `unmatched`.
- `status_class`: `1xx`-`5xx` derived from response status code; invalid codes become `unknown`.

### FastAPI internal service

Source: `backend/internal_service/metrics.py` and `backend/internal_service/main.py`.

| Metric name | Type | Labels | Meaning | Collection source |
|---|---|---|---|---|
| `cpmis_internal_http_requests_total` | Counter | `method`, `route`, `status_class` | Total HTTP requests handled by the FastAPI internal service. | FastAPI HTTP middleware (`request_context_middleware`) records after each response; exceptions are recorded as `5xx`. |
| `cpmis_internal_http_request_duration_seconds` | Histogram | `method`, `route`, `status_class` | HTTP request duration in seconds for FastAPI internal service requests. | Same middleware; duration measured with `time.perf_counter()`. Buckets: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds. |

Label values:
- `method`: uppercase HTTP method for `GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`; anything else becomes `OTHER`.
- `route`: matched FastAPI route template (`route.path_format` / `route.path`, including root path). Unmatched requests use `unmatched`.
- `status_class`: `1xx`-`5xx` derived from HTTP status code; invalid codes become `unknown`.

### Background worker

Source: `backend/internal_service/metrics.py` and `backend/internal_service/worker.py`.

| Metric name | Type | Labels | Meaning | Collection source |
|---|---|---|---|---|
| `cpmis_worker_jobs_total` | Counter | `outcome`, `job_type` | Total background jobs processed, by terminal handling outcome. | Worker `_process_claimed_job()` records after each claimed job finishes handling (success, retry scheduled, or failure). |
| `cpmis_worker_job_duration_seconds` | Histogram | `outcome`, `job_type` | Background job execution duration in seconds. | Same worker path; duration measured with `time.perf_counter()` around handler execution/result persistence. Buckets: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds. |
| `cpmis_worker_heartbeats_total` | Counter | `result` | Worker coordinator heartbeat attempts, by result. | Worker `_heartbeat_worker()` records `success` when coordinator accepts the heartbeat; `failure` when coordinator rejects/missing worker or heartbeat call raises. |

Label values:
- `outcome`: `completed` (job completed successfully), `retried` (job failed but was scheduled for retry), `failed` (job failed without retry / dead-lettered / completion rejected / unsupported job type).
- `job_type`: bounded allowlist of known job types (`internal.echo`, `analytics.predictive`, `analytics.project`, `report.monthly-progress`, `report.project-workbook`, `boq.parse`); unknown values become `other`.
- `result`: `success` or `failure`.

## Troubleshooting

- **Target `down` (401/403):** secret file does not match `INTERNAL_SERVICE_KEY`. Recreate `secrets/internal_service_key` with the exact same value and restart Prometheus.
- **Target `down` (connection refused):** service not healthy/listening on expected port; check `docker compose ps` and service logs.
- **Prometheus container fails to start:** missing `secrets/internal_service_key` or invalid mount. Create the local secret file (not committed).
- **`up` shows target but rate queries empty:** no traffic/jobs yet. Generate real API requests and process a real worker job, then re-query.
- **Metrics endpoint 503:** `INTERNAL_SERVICE_KEY` not configured in the target service environment.
- **Metrics endpoint 401:** missing/invalid `X-Internal-Service-Key` or bearer token.
- **Prometheus UI not reachable:** Prometheus is bound to `127.0.0.1:9090` only; use `http://localhost:9090` from the host.
- **Grafana UI not reachable:** Grafana is bound to `127.0.0.1:3005` only; use `http://localhost:3005`.
- **Grafana login fails:** ensure `secrets/grafana_admin_password` exists and matches the intended admin password; recreate/restart Grafana if changed.
- **Grafana datasource shows error:** confirm Prometheus is healthy (`http://localhost:9090/-/healthy`) and targets are up; datasource URL must be `http://prometheus:9090` (server-side, backend-net).
- **Dashboard panels empty:** check selected time range, confirm Prometheus has data (`up` and metric queries), generate real traffic/jobs, and verify metric names/labels were not renamed.
- **Provisioning changes not visible:** restart Grafana (`docker compose --env-file .env.docker restart grafana`); check Grafana logs for provisioning errors.

## Alerting (Phase 5.2.4)

Prometheus alert rules and Alertmanager routing are configured. See [`docs/alerting.md`](docs/alerting.md) for the alert catalog, PromQL, SMTP secret setup, validation, and troubleshooting.

## Non-goals / safety notes

- No default process metrics are enabled; emitted metrics are limited to the names documented above.
- Metrics are not persisted to MongoDB.
- Health/readiness endpoints remain separate (`/health`, `/ready`); metrics do not replace them.
- No Kubernetes manifests are added. Grafana dashboards (Phase 5.2.3) and Prometheus alert rules/Alertmanager (Phase 5.2.4) are configured as documented.
- Request correlation IDs and existing JSON request logs remain unchanged.
- Prometheus/Grafana/Alertmanager UIs are localhost-bound; services run on private `backend-net`.
