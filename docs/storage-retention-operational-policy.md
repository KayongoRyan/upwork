# CPMIS Storage Growth & Retention Operational Policy (Phase 5.3.2)

**Status:** Operational policy for gaps that cannot be enforced purely by Docker Compose config.  
**Date:** 2026-12-23  
**Scope:** Local single-host Docker Compose deployment (no Kubernetes, no app logic changes).

## Bounds already applied (config-enforced, verified)

| Area | Control | Evidence |
|---|---|---|
| Docker logs | `local` driver, `max-size=10m`, `max-file=5`, `compress=true` for all services | `docker inspect` on running CPMIS containers |
| Prometheus TSDB | `--storage.tsdb.retention.time=15d`, `--storage.tsdb.retention.size=2GB` | `docker inspect` args |
| Alertmanager data | `--data.retention=120h` | `docker inspect` args |
| Prometheus/Alertmanager self-metrics scrape | `cpmis-prometheus` and `cpmis-alertmanager` scrape jobs in `docker/prometheus/prometheus.yml` | Prometheus targets `up`; rules loaded healthy |
| TSDB/target storage alerts | `docker/prometheus/rules/cpmis-storage-alerts.yml` (`CpmisPrometheusTsdbStorageHigh/Critical`, target-down alerts) | `promtool check rules/config` PASS; Prometheus `/api/v1/rules` healthy |
| MongoDB cache | `--wiredTigerCacheSizeGB 0.5` under `1536m` container limit | `docker inspect` args + API readiness |
| tmpfs | `/tmp:size=64m`; frontend `/app/.next/cache:size=64m` | Compose config |

## Read-only monitoring

Run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-docker-storage.ps1` on a regular ops cadence (daily on a busy host, weekly otherwise). It reports:
- `docker system df` / `docker system df -v`
- CPMIS container log config (bounded?)
- CPMIS-named volumes
- Prometheus/Alertmanager retention args

The script is read-only: it never prunes, deletes, or modifies containers, images, or volumes.

## Gaps requiring operational/app-layer decisions (not silently changed)

| Volume | Gap | Required decision/action |
|---|---|---|
| `mongo_data`, `mongo_config` | No Docker volume size quota; no TTL/data lifecycle policy | Define backup cadence, retention period, and collection-level TTL/index policy with product/DB owners. Monitor volume size and host free disk. |
| `uploads_data` | No volume quota or upload cleanup/orphan policy | Enforce max upload size and periodic orphan cleanup in the application/ops process (app change requires review). Monitor volume size. |
| `grafana_data` | No volume quota | Back up Grafana DB/dashboards before upgrades/resets; monitor size. |
| `prometheus_data`, `alertmanager_data` | Retention-bounded, no volume filesystem quota | Keep config retention; monitor TSDB-size alerts and actual disk growth/cardinality; adjust retention size if needed. |
| Host disk / Docker build cache | No true host-filesystem free-space alerting in Prometheus (no node/volume exporter; Docker Desktop/WSL2 paths make container-only disk metrics incomplete) | Use `scripts/check-docker-storage.ps1` + external host/disk alerting and approved cleanup cadence for images/build cache. Do **not** use destructive cleanup without approval. |

## Threshold guidance (operational trigger, not an implemented alarm)

- Host free disk < 20% or < 10 GiB: investigate and escalate.
- Any CPMIS named volume showing sustained/unexpected growth: review application data, backups, and retention policy.
- `docker system df` build-cache/images reclaimable > 10 GiB: schedule reviewed cleanup (never run `docker compose down -v` or blind prune as part of routine monitoring).

## Safety constraints

- No destructive Docker cleanup, no `docker compose down -v`, no privileged cAdvisor, no Kubernetes.
- Do not delete user uploads, Mongo collections, or monitoring data without an explicit operational approval and verified backup.
- Do not claim host/volume alerting or volume quotas exist until they are implemented and verified.
