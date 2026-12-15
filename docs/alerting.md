# CPMIS Alerting (Phase 5.2.4)

This document describes Prometheus alert rules and Alertmanager routing for the existing CPMIS monitoring stack.

## Architecture / notification flow

1. **Prometheus** (`prom/prometheus:v2.54.1`, `backend-net`, localhost UI `127.0.0.1:9090`) scrapes existing CPMIS metrics targets (`cpmis-api`, `cpmis-internal`, `cpmis-worker`) and evaluates rule files from `docker/prometheus/rules/*.yml`.
2. When an alert condition is true for its `for` duration, Prometheus transitions it to **firing** and sends it to **Alertmanager** at `alertmanager:9093` on the private `backend-net`.
3. **Alertmanager** (`prom/alertmanager:v0.27.0`, `backend-net`, localhost UI `127.0.0.1:9093`) groups/deduplicates/inhibits alerts and routes notifications to configured receivers.
4. Current receiver: **email** (placeholder SMTP settings until operator configures a real destination/SMTP). Resolved notifications are enabled.

No Kubernetes, message broker, or new backend services are introduced. Existing Prometheus/Grafana architecture remains unchanged.

## Configuration files

- Prometheus config: `docker/prometheus/prometheus.yml` (scrape jobs + `rule_files` + Alertmanager target)
- Alert rules: `docker/prometheus/rules/cpmis-alerts.yml`
- Alertmanager config: `docker/alertmanager/alertmanager.yml`
- Docker Compose services: `prometheus`, `alertmanager` in `docker-compose.yml`

## Security

- No real SMTP credentials committed. SMTP password is read from Docker secret file `secrets/alertmanager_smtp_password` (gitignored), mounted as `/run/secrets/alertmanager_smtp_password`.
- Alertmanager/Prometheus/Grafana UIs are localhost-bound only (`127.0.0.1`); services run on private `backend-net`.
- Existing metrics endpoint authentication is unchanged (`X-Internal-Service-Key` or `Authorization: Bearer <INTERNAL_SERVICE_KEY>` for API/internal `/metrics`).
- Do not print secrets in logs/commands. Use placeholder values in committed config.

## SMTP secret/setup (Windows PowerShell)

Create the local secret file (ASCII, no newline):

```powershell
New-Item -ItemType Directory -Force -Path secrets | Out-Null
Set-Content -Path secrets/alertmanager_smtp_password `
  -Value 'replace-with-smtp-password' `
  -Encoding ascii -NoNewline
```

Then configure real SMTP settings in `docker/alertmanager/alertmanager.yml`:
- `global.smtp_smarthost` (e.g. `smtp.example.com:587`)
- `global.smtp_from`
- `global.smtp_auth_username`
- receiver `email_configs[].to`
- keep `smtp_auth_password_file: /run/secrets/alertmanager_smtp_password`

The committed config uses placeholder recipient/SMTP host values (`ops@example.invalid`, `smtp.example.invalid`) so no real destination is assumed.

## Alert catalog

All alerts include `severity` and `service` labels, plus summary/description annotations.

### Service availability

| Alert | Severity | Service | Expression | For | Meaning |
|---|---|---|---|---:|---|
| `CpmisApiTargetDown` | critical | cpmis-api | `up{job="cpmis-api"} == 0` | 1m | Prometheus cannot scrape API metrics target. |
| `CpmisInternalTargetDown` | critical | cpmis-internal | `up{job="cpmis-internal"} == 0` | 1m | Prometheus cannot scrape internal metrics target. |
| `CpmisWorkerMetricsTargetDown` | critical | cpmis-worker | `up{job="cpmis-worker"} == 0` | 2m | Prometheus cannot scrape worker metrics target. This indicates metrics visibility loss, **not** definitive proof the worker process stopped. |

### API errors/latency

| Alert | Severity | Service | Threshold / condition | For |
|---|---|---|---|---:|
| `CpmisApiHigh5xxErrorRateWarning` | warning | cpmis-api | 5xx ratio > 5% and traffic > 0.1 req/s (5m rate window) | 5m |
| `CpmisApiHigh5xxErrorRateCritical` | critical | cpmis-api | 5xx ratio > 15% and traffic > 0.1 req/s (5m rate window) | 5m |
| `CpmisApiHighP95LatencyWarning` | warning | cpmis-api | P95 latency > 2s and traffic > 0.1 req/s (5m windows) | 5m |

PromQL (API 5xx ratio):
```promql
(
  sum(rate(cpmis_api_http_requests_total{status_class="5xx"}[5m]))
  /
  clamp_min(sum(rate(cpmis_api_http_requests_total[5m])), 0.001)
) > 0.05
and
sum(rate(cpmis_api_http_requests_total[5m])) > 0.1
```

PromQL (API P95 latency):
```promql
histogram_quantile(
  0.95,
  sum by (le) (rate(cpmis_api_http_request_duration_seconds_bucket[5m]))
) > 2
and
sum(rate(cpmis_api_http_requests_total[5m])) > 0.1
```

### Internal service errors/latency

| Alert | Severity | Service | Threshold / condition | For |
|---|---|---|---|---:|
| `CpmisInternalHigh5xxErrorRateWarning` | warning | cpmis-internal | 5xx ratio > 5% and traffic > 0.05 req/s | 5m |
| `CpmisInternalHighP95LatencyWarning` | warning | cpmis-internal | P95 latency > 2s and traffic > 0.05 req/s | 5m |

### Worker failures / heartbeats

| Alert | Severity | Service | Condition | For |
|---|---|---|---|---:|
| `CpmisWorkerRepeatedJobFailuresWarning` | warning | cpmis-worker | `sum(increase(cpmis_worker_jobs_total{outcome="failed"}[15m])) >= 3` | 5m |
| `CpmisWorkerHeartbeatFailuresWarning` | warning | cpmis-worker | `sum(increase(cpmis_worker_heartbeats_total{result="failure"}[10m])) >= 2` | 5m |

Notes:
- `outcome="failed"` means terminal worker job failure (verified label). `outcome="retried"` is tracked separately and is not treated as terminal failure.
- `result="failure"` is a coordinator heartbeat failure (verified label).

## Routing / inhibition

- Grouping: `alertname`, `service`, `severity`.
- Critical route: `group_wait 10s`, `group_interval 5m`, `repeat_interval 1h`.
- Warning route: `group_wait 30s`, `group_interval 5m`, `repeat_interval 4h`.
- Resolved notifications: enabled (`send_resolved: true`).
- Inhibition: critical suppresses warning for same `service` + `category` (used for API 5xx warning/critical pair).

## Starting / stopping

```powershell
# start / update monitoring services
docker compose --env-file .env.docker up -d --build prometheus alertmanager grafana

# stop alertmanager only
docker compose --env-file .env.docker stop alertmanager

# start alertmanager
docker compose --env-file .env.docker start alertmanager
```

## Accessing UIs (localhost only)

- Prometheus: http://localhost:9090 (alerts: http://localhost:9090/alerts, rules: http://localhost:9090/api/v1/rules)
- Alertmanager: http://localhost:9093 (API: http://localhost:9093/api/v2/status)

## Checking active alerts

Prometheus:
```powershell
Invoke-RestMethod http://localhost:9090/api/v1/alerts | ConvertTo-Json -Depth 6
Invoke-RestMethod http://localhost:9090/api/v1/rules | ConvertTo-Json -Depth 6
```

Alertmanager:
```powershell
Invoke-RestMethod http://localhost:9093/api/v2/alerts | ConvertTo-Json -Depth 6
```

## Testing an alert safely

Use a controlled, reversible test and clean up immediately.

Example (safe, local): temporarily stop a non-critical scrape target in a dev environment or use a temporary rule file change in a throwaway branch. Prefer a temporary test rule (e.g. `vector(1)` firing) only in local testing, then remove it.

Suggested safe runtime check:
1. Confirm rules loaded in Prometheus `/api/v1/rules`.
2. Confirm Alertmanager reachable in Prometheus runtime/config and Alertmanager status API.
3. For a real firing test, use a temporary test-only rule with short `for` duration, observe **firing** in Prometheus and alert present in Alertmanager, then remove the rule and reload/restart Prometheus; confirm alert resolves.

Do not use destructive actions against MongoDB/upload/Prometheus/Grafana volumes.

## Investigating failed notifications

- Check Alertmanager logs: `docker compose --env-file .env.docker logs --tail=200 alertmanager`
- Check Alertmanager status/config via UI/API.
- Verify `secrets/alertmanager_smtp_password` exists and is ASCII/no-newline.
- Verify SMTP host/username/from/recipient in `docker/alertmanager/alertmanager.yml`.
- Confirm alert reached Alertmanager (`/api/v2/alerts`) even if email delivery failed.

## Resolving and silencing

- Resolve by fixing the underlying condition; Prometheus will mark alert inactive after evaluation.
- Silence in Alertmanager UI (or `/api/v2/silences`) with a short duration, owner, and reason. Remove silence after maintenance.

## Operational limitations

- Email delivery cannot be confirmed without a real SMTP destination/credentials configured and tested.
- `up == 0` means scrape target unavailable (metrics visibility loss), not full business-function proof.
- Low-traffic services may not trigger ratio/latency alerts by design (minimum traffic guards prevent noise).
- Alert thresholds are initial values; tune based on observed production-like traffic.
- No Alertmanager UI auth is configured; it is protected by localhost-only binding + private Docker network.
