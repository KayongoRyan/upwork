# CPMIS Phase 5.2.1 Metrics Foundation

This document describes the application metrics implemented for Phase 5.2.1 (Prometheus instrumentation foundation).

## Collection model

- **Collector:** Prometheus (scrape model).
- **Format:** Prometheus text exposition (`text/plain; version=0.0.4` / client default).
- **Exposure:** private endpoints only. Metrics are never exposed through the public Next.js frontend and are not unauthenticated public routes.
- **Label policy (bounded):** only fixed labels with bounded values are emitted. The implementation never uses user IDs, request IDs, job IDs, email addresses, raw request paths, secrets, or tokens as metric labels.

## Endpoints and auth

| Source | Endpoint / bind | Auth | Notes |
|---|---|---|---|
| Express API (`backend`) | `GET /metrics` on the API service (not under `/api/v1`) | `X-Internal-Service-Key` must match `INTERNAL_SERVICE_KEY` | Returns `503 metrics-auth-not-configured` when no key is configured; `401 unauthorized` for missing/invalid key. Not proxied by the public frontend. |
| FastAPI internal service | `GET /metrics` on the internal service | `X-Internal-Service-Key` must match `INTERNAL_SERVICE_KEY` | Strict auth (fails closed with `503` when key is not configured, `401` when invalid). Internal service is on the private backend Docker network. |
| Background worker | Private HTTP scrape endpoint started by `prometheus_client.start_http_server` | Network-private only (no auth header; not a business API) | Binds to `INTERNAL_WORKER_METRICS_HOST`:`INTERNAL_WORKER_METRICS_PORT` (defaults `127.0.0.1:4020`). Docker Compose sets `0.0.0.0:4020` and exposes port `4020` only on the backend network. |

### Scrape examples (private network / trusted operator)

```bash
# Express API (private)
curl -H "X-Internal-Service-Key: $INTERNAL_SERVICE_KEY" http://api:4000/metrics

# FastAPI internal service (private backend network)
curl -H "X-Internal-Service-Key: $INTERNAL_SERVICE_KEY" http://internal:4010/metrics

# Worker metrics (private backend network)
curl http://worker:4020/metrics
```

## Express API metrics

Source: `backend/src/lib/metrics.js` (middleware) and `backend/src/routes/metrics.js` (endpoint).

| Metric name | Type | Labels | Meaning | Collection source |
|---|---|---|---|---|
| `cpmis_api_http_requests_total` | Counter | `method`, `route`, `status_class` | Total HTTP requests handled by the Express API, counted when the response finishes. | Express middleware (`app.use(metricsMiddleware)`) records every request, including errors and unmatched routes. |
| `cpmis_api_http_request_duration_seconds` | Histogram | `method`, `route`, `status_class` | HTTP request duration in seconds for Express API requests. | Same Express middleware; duration measured with `process.hrtime.bigint()` from request start to response `finish`. Buckets: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds. |

### Express label values

- `method`: uppercase HTTP method for `GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`; anything else becomes `OTHER`.
- `route`: Express route template (`baseUrl + route.path`), e.g. `/api/v1/projects/:id`, `/metrics`. Unmatched requests use `unmatched` (raw request paths are never used).
- `status_class`: `1xx`-`5xx` derived from response status code; invalid codes become `unknown`.

## FastAPI internal service metrics

Source: `backend/internal_service/metrics.py` and `backend/internal_service/main.py`.

| Metric name | Type | Labels | Meaning | Collection source |
|---|---|---|---|---|
| `cpmis_internal_http_requests_total` | Counter | `method`, `route`, `status_class` | Total HTTP requests handled by the FastAPI internal service. | FastAPI HTTP middleware (`request_context_middleware`) records after each response; exceptions are recorded as `5xx`. |
| `cpmis_internal_http_request_duration_seconds` | Histogram | `method`, `route`, `status_class` | HTTP request duration in seconds for FastAPI internal service requests. | Same middleware; duration measured with `time.perf_counter()`. Buckets: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds. |

### FastAPI label values

- `method`: uppercase HTTP method for `GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`; anything else becomes `OTHER`.
- `route`: matched FastAPI route template (`route.path_format` / `route.path`, including root path). Unmatched requests use `unmatched` (raw request paths are never used).
- `status_class`: `1xx`-`5xx` derived from HTTP status code; invalid codes become `unknown`.

## Background worker metrics

Source: `backend/internal_service/metrics.py` and `backend/internal_service/worker.py`.

| Metric name | Type | Labels | Meaning | Collection source |
|---|---|---|---|---|
| `cpmis_worker_jobs_total` | Counter | `outcome`, `job_type` | Total background jobs processed, by terminal handling outcome. | Worker `_process_claimed_job()` records after each claimed job finishes handling (success, retry scheduled, or failure). |
| `cpmis_worker_job_duration_seconds` | Histogram | `outcome`, `job_type` | Background job execution duration in seconds. | Same worker path; duration measured with `time.perf_counter()` around handler execution/result persistence. Buckets: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds. |
| `cpmis_worker_heartbeats_total` | Counter | `result` | Worker coordinator heartbeat attempts, by result. | Worker `_heartbeat_worker()` records `success` when coordinator accepts the heartbeat; `failure` when coordinator rejects/missing worker or heartbeat call raises. |

### Worker label values

- `outcome`: `completed` (job completed successfully), `retried` (job failed but was scheduled for retry), `failed` (job failed without retry / dead-lettered / completion rejected / unsupported job type).
- `job_type`: bounded allowlist of known job types (`internal.echo`, `analytics.predictive`, `analytics.project`, `report.monthly-progress`, `report.project-workbook`, `boq.parse`); unknown values become `other`.
- `result`: `success` or `failure`.

## Non-goals / safety notes

- No default process metrics are enabled in this phase; emitted metrics are limited to the names documented above.
- Metrics are not persisted to MongoDB.
- Health/readiness endpoints remain separate (`/health`, `/ready`); metrics do not replace them.
- No Kubernetes manifests, Grafana dashboards, or Prometheus alert rules are added in this task.
- Request correlation IDs and existing JSON request logs remain unchanged; metrics are recorded alongside logging, not instead of it.
