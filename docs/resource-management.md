# Resource Management Audit (Phase 5.3.2)

**Status:** Audit only — no resource limits implemented.  
**Date:** 2026-12-19  
**Scope:** Docker Compose services `frontend`, `api`, `internal`, `worker`, `mongo`, `prometheus`, `grafana`, `alertmanager`, `mongo-init` (current CPMIS local/single-host Compose architecture).

This document is based on inspected repo configuration/code, effective Docker Compose config, and a point-in-time runtime snapshot collected from the running local stack. It does **not** claim production load measurements.

## 1. Existing resource-management configuration

### Compose / Docker (effective config)

Inspected: `docker-compose.yml` + `docker compose --env-file .env.docker config --format json`.

| Area | Current state |
|---|---|
| CPU limits/reservations (`deploy.resources`, `cpus`) | **None** configured on any service |
| Memory limits/reservations (`mem_limit`, `deploy.resources`) | **None** configured on any service |
| PID limits (`pids_limit`) | **None** |
| ulimits | **None** |
| blkio/storage quotas | **None** |
| Docker logging driver/options | **Default `local` driver**, no `max-size`/`max-file`/rotation options configured (all inspected containers show `LogConfig.Type=local`, empty config) |
| Restart policies | `unless-stopped` for long-running services; `mongo-init` is `no` (one-shot) |
| Healthchecks | Present for all long-running services (and used for dependencies) |
| tmpfs mounts | `frontend/api/internal/worker/mongo-init/prometheus/grafana/alertmanager`: `/tmp:size=64m`; `frontend` also `/app/.next/cache:size=64m,uid=100,gid=101,mode=0755` |
| Read-only rootfs / security | Preserved (Phase 5.3.1): no-new-privileges + cap_drop ALL + read_only on hardened services; mongo exception documented |
| Persistent volumes | `mongo_data`, `mongo_config`, `prometheus_data`, `grafana_data`, `alertmanager_data`, `uploads_data` |
| Prometheus retention | `--storage.tsdb.retention.time=15d` (size cap not set) |
| Alertmanager retention | No explicit retention flag (Alertmanager defaults apply) |
| Mongo cache/config | No `--wiredTigerCacheSizeGB` / memory limits configured; default MongoDB behavior |

### Application/runtime concurrency settings (inspected)

| Component | Setting/evidence | Current behavior |
|---|---|---|
| Frontend | `server.js` custom Next server | One Node process serves 5 portal listeners (3000,3001,3002,3003,3030). No cluster/workers. `keepAliveTimeout=0`, request/header timeouts set. |
| API | `backend/Dockerfile` CMD `tsx backend/src/index.js` | Single Node/TSX process, Express API. No cluster/workers. |
| Internal | `backend/internal_service/Dockerfile` CMD `uvicorn internal_service.main:app --host 0.0.0.0 --port 4010` | Single uvicorn process (no `--workers` configured). |
| Worker | `internal_service/worker.py` + `config.py` | Single async Python process, sequential poll/claim/process loop (`run_once` claims one job; processes it; waits `poll_interval`). No parallel job execution. Heartbeat/lease intervals configurable via env. |
| Mongo | `docker-compose.yml` `mongod --replSet cpmis-rs --bind_ip_all` | Single mongod container (RS single-member). |
| Prometheus | command flags | Local TSDB, 15d retention, 15s scrape/eval, 3 scrape targets. |
| Grafana/Alertmanager | official images | Single-process app servers with small local state. |

## 2. Runtime snapshot (observed, point-in-time)

Collected 2026-12-19 from local running stack (`docker stats --no-stream`, `docker ps`, `docker inspect` log config). Host Docker memory visible to containers: **7.679 GiB**.

| Service | CPU % | Mem usage | Mem % | PIDs | Net I/O | Block I/O | Notes |
|---|---:|---:|---:|---:|---:|---:|---|
| frontend | 0.00% | 73.07 MiB | 0.93% | 19 | 3.13kB / 2.12kB | 10.1MB / 0B | Idle snapshot |
| api | 1.16% | 83.44 MiB | 1.06% | 34 | 1.28MB / 1.31MB | 2.77MB / 0B | Light traffic/healthchecks |
| internal | 0.34% | 54.15 MiB | 0.69% | 10 | 949kB / 1.58MB | 21.6MB / 0B | Idle/light |
| worker | 1.31% | 41.24 MiB | 0.52% | 39 | 2.93MB / 3.05MB | 3.87MB / 0B | Idle polling + heartbeats |
| mongo | 49.79% | 294.9 MiB | 3.75% | 95 | 4.86MB / 6.77MB | 373MB / 90.2MB | Highest memory/PIDs/IO; CPU spike can be normal for mongod/internal tasks but needs load-profile confirmation |
| prometheus | 0.47% | 29.95 MiB | 0.38% | 13 | 2.65MB / 558kB | 18.6MB / 3.58MB | Small local scrape set |
| grafana | 0.07% | 47.49 MiB | 0.60% | 14 | 34.8kB / 11.9kB | 2.89MB / 197kB | Idle |
| alertmanager | 0.24% | 17.05 MiB | 0.22% | 11 | 3.26kB / 948B | 3.68MB / 0B | Idle |
| mongo-init | n/a (exited) | n/a | n/a | n/a | n/a | n/a | One-shot init completed (Exit 0) |

**Interpretation caveat:** this is an idle/light local snapshot, not peak load. It is useful for lower-bound sizing but not sufficient for hard production limits.

## 3. Service-by-service resource analysis

| Service | CPU profile | Memory profile | Process/profile notes | Main resource risks |
|---|---|---|---|---|
| frontend | Low-moderate, bursty (SSR/Next request handling, image optimizer). | Moderate; Node heap + Next runtime + image optimizer cache usage. | Single Node process, 5 listeners. PIDs low now (19). | No memory cap => leak or request spike can consume host RAM; image optimizer cache bounded by 64MB tmpfs; no log rotation. |
| api | Low-moderate, bursty per request; JSON/report/export work possible. | Moderate; Node/TSX runtime + request payloads + in-memory processing. | Single process. PIDs 34 now. | Unbounded memory growth on large payload/report operations; no log rotation; no PID cap. |
| internal | Low-moderate; FastAPI/uvicorn request handling. | Moderate, usually stable for small API. | Single uvicorn process (no workers). PIDs 10 now. | No cap; future worker-count increase would multiply memory; no log rotation. |
| worker | Variable (depends on job type). Currently sequential one-job-at-a-time loop. | Variable by job handler; can spike during analytics/report/BOQ processing. | Single async process with heartbeat task per active job. PIDs 39 now. | A single heavy job can consume CPU/RAM for long period; no container-level hard kill; retries/logging can grow; no memory cap means host impact. |
| mongo | High/variable. Query/index/WiredTiger checkpoint/journal activity. | Highest and most sensitive. WiredTiger cache defaults can be large relative to container memory. | Many threads (PIDs 95 now). | OOM or host memory contention; disk growth from data/journal/indexes; no WiredTiger cache cap; no log rotation. |
| prometheus | Low bursty on scrape/rule eval/compaction. | Grows with TSDB head/chunks/series cardinality; 15d retention. | Single process, low PIDs. | Disk growth from TSDB; memory growth with series cardinality; no size-based retention cap. |
| grafana | Low. | Low-moderate (DB/plugins/UI). | Single process. | Plugin/dashboard growth in volume; SQLite DB growth; no log rotation. |
| alertmanager | Very low. | Low. | Single process. | Small state/log growth; mostly low risk but still unbounded logs. |
| mongo-init | Very low, short-lived. | Very low. | One-shot shell+mongosh process. | Low; can hang if mongo unhealthy (but depends_on/startup handled). No resource caps, but impact minimal. |

## 4. Identified risks

### High / immediate
1. **No container memory limits** (all services): a leak or workload spike (especially mongo/worker/api/frontend) can exhaust host memory and cause host instability or OOM kills.
2. **No Docker log rotation** (all services): default `local` logging with no `max-size`/`max-file` can grow unbounded over time, causing disk exhaustion.
3. **Mongo memory is unconstrained**: mongod can use substantial memory (WiredTiger cache defaults) and had highest observed footprint/PIDs.

### Medium
4. **No CPU limits/quotas**: worker/mongo bursts can contend with API/monitoring on the same host.
5. **No PID limits**: low current risk but easy hardening against runaway process creation.
6. **Prometheus TSDB has time retention (15d) but no size cap**: disk growth depends on series churn/cardinality.
7. **Uploads volume unbounded**: user uploads can fill disk; no quota/cleanup policy observed.
8. **Tmpfs `/tmp` fixed at 64MB for all**: generally safe now, but may be tight for future report generation/image processing/large temp files (api/worker).

### Low
9. **mongo-init has no resource limits** (low impact, one-shot).
10. **No container-level OOM/restart/cpu/memory metrics** in Prometheus/Grafana (app metrics exist, container runtime metrics do not).

## 5. Recommended CPU limits and reservations (proposal)

> **Do not apply yet.** Conservative starting points for single-host Docker Compose dev/small deployment. Validate with real load before tightening.

| Service | CPU limit | CPU reservation | Rationale / assumptions |
|---|---:|---:|---|
| frontend | 1.00 | 0.25 | One Node process serving 5 portals + occasional SSR/image optimizer work. Idle was ~0%. 1 CPU gives burst room without starving others. |
| api | 1.00 | 0.25 | Request bursts/report formatting possible; single process. Idle 1.16% snapshot. |
| internal | 0.50 | 0.10 | Small FastAPI internal API, low observed usage. |
| worker | 1.00 | 0.25 | Sequential job execution but CPU-heavy jobs possible (reports/analytics/BOQ parsing). Limit prevents worker starving API/mongo. |
| mongo | 2.00 | 0.50 | Highest CPU observed (49.8% momentary snapshot) and DB background threads; needs headroom for queries/checkpoints. |
| prometheus | 0.50 | 0.10 | Small scrape set (3 targets, 15s). |
| grafana | 0.50 | 0.10 | UI mostly idle. |
| alertmanager | 0.25 | 0.05 | Very low load. |
| mongo-init | 0.25 | 0.05 | One-shot mongosh shell script. |

**Assumption:** host has >=4 CPU cores available to Docker. On smaller hosts, lower mongo/worker limits proportionally and retest startup/health.

## 6. Recommended memory limits and reservations (proposal)

> **Do not apply yet.** Start with headroom above observed idle usage, then tune using peak metrics.

| Service | Mem limit | Mem reservation | Rationale / assumptions |
|---|---:|---:|---|
| frontend | 512 MiB | 128 MiB | Observed ~73 MiB idle. Next/Node can spike with SSR/image optimizer; 512 MiB gives headroom while capping leaks. |
| api | 512 MiB | 128 MiB | Observed ~83 MiB idle. JSON/report processing may spike; keep bounded. |
| internal | 256 MiB | 64 MiB | Observed ~54 MiB idle. FastAPI/uvicorn single process. |
| worker | 512 MiB | 128 MiB | Observed ~41 MiB idle but job payloads/parsing/report tasks can spike; sequential execution reduces concurrency risk. |
| mongo | 1 GiB | 512 MiB | Observed ~295 MiB idle on 7.7 GiB host. Needs room for WiredTiger cache + connections + indexes; 1 GiB is a conservative dev cap. Also set `--wiredTigerCacheSizeGB` explicitly when cap is added. |
| prometheus | 512 MiB | 128 MiB | Observed ~30 MiB idle now, but TSDB memory grows with series/chunks; 512 MiB safe for small setup. |
| grafana | 256 MiB | 64 MiB | Observed ~47 MiB idle. |
| alertmanager | 128 MiB | 32 MiB | Observed ~17 MiB idle. |
| mongo-init | 128 MiB | 32 MiB | One-shot mongosh; minimal memory. |

**Assumptions:** no large imports/report workloads during this snapshot; if real jobs process large BOQs/reports, worker/api limits may need 768 MiB-1 GiB after measurement.

## 7. Recommended PID limits

| Service | PID limit | Rationale |
|---|---:|---|
| frontend | 256 | Node single process + healthcheck execs; ample margin, blocks runaway child spawning. |
| api | 256 | Node/tsx single process + healthchecks. |
| internal | 128 | Single uvicorn process. |
| worker | 128 | Single python process + occasional subprocess risk low. |
| mongo | 512 | Mongo uses multiple threads; observed 95 PIDs. 512 gives headroom without allowing runaway. |
| prometheus | 128 | Single Go process. |
| grafana | 128 | Single Go process + plugins minimal. |
| alertmanager | 64 | Small single process. |
| mongo-init | 64 | Short-lived shell/mongosh. |

**Note:** PID limits should be validated on Windows Docker Desktop/Linux engine behavior in target environments; too-low values can break mongod or node child-process workflows.

## 8. Logging rotation recommendations

### Current risk
All containers use Docker default `local` log driver with no rotation settings. Logs can grow unbounded and are not capped by compose.

### Recommendation (proposed, not applied)
Use consistent Docker logging options on all long-running services (and mongo-init if desired):

```yaml
logging:
  driver: json-file
  options:
    max-size: "10m"
    max-file: "5"
```

**Why `json-file` here:** simple, widely supported by Docker/Compose, predictable local rotation; easy to inspect with `docker logs`. The `local` driver also supports rotation, but `json-file` is the most explicit/common choice for Compose-managed hosts.

**Per-service tuning (optional):**
- `mongo`, `api`, `worker`: `10m x 5` (50 MB cap each) due to higher log volume potential.
- `frontend/internal/prometheus/grafana/alertmanager/mongo-init`: `10m x 3` or `10m x 5` is sufficient.

**Application-logging compatibility:** current app logs are structured JSON to stdout/stderr (observed in worker/internal patterns). Docker log rotation rotates container log files only; it does **not** modify log content/format. No application code change required.

## 9. Storage and retention recommendations

### Persistent volumes (observed)

| Volume | Purpose | Growth risk | Recommendation |
|---|---|---|---|
| `mongo_data` | MongoDB data | High (documents, indexes, journal, oplog) | Monitor size; set alerts; define backup + prune policy. Consider explicit `--wiredTigerCacheSizeGB` when memory cap is added. |
| `mongo_config` | Mongo configdb | Low | Keep; monitor. |
| `uploads_data` | User uploads | High/unbounded | Add operational quota/cleanup policy and disk alerts; consider max upload size enforcement at app layer and periodic orphan cleanup. |
| `prometheus_data` | TSDB | Medium/High over time (series churn) | Keep 15d time retention; add `--storage.tsdb.retention.size` (e.g. `2GB` or `5GB` based on disk) during implementation; monitor disk usage. |
| `grafana_data` | Grafana DB/plugins/state | Low/Medium | Monitor; backup before upgrades/reset actions. |
| `alertmanager_data` | Alert state/silences | Low | Monitor; keep small. |

### tmpfs (current: 64MB each)

| Mount | Current | Assessment | Recommendation |
|---|---:|---|---|
| `/tmp` (all hardened services) | 64 MiB | Generally sufficient now | Keep 64 MiB initially for mongo-init/internal/alertmanager/prometheus/grafana/frontend base tmp. |
| `/app/.next/cache` (frontend) | 64 MiB | May be tight with many optimized images | Keep 64 MiB for now; monitor image optimizer errors/cache pressure; increase to 128 MiB only if evidence shows eviction/ENOSPC. |
| `/tmp` (api) | 64 MiB | Possibly tight for large report/export/temp file workflows | **Candidate increase to 128 MiB** during implementation if report/export uses temp files; verify with workload test. |
| `/tmp` (worker) | 64 MiB | Possibly tight for report/BOQ/analytics temp artifacts | **Candidate increase to 128 MiB** only with evidence; keep 64 MiB otherwise. |

### Disk exhaustion scenarios
- Unrotated Docker logs fill host disk.
- Prometheus TSDB grows with metric cardinality (no size cap).
- Mongo data/uploads grow without quotas.
- Docker build cache/images already large on this machine (`Build Cache 26.52GB` observed) — operational cleanup needed.

## 10. Resource observability requirements (no second monitoring stack)

Current monitoring: Prometheus scrapes app metrics (`api`, `internal`, `worker`) + Grafana dashboards + Alertmanager. **No container runtime metrics** (CPU/memory/restarts/OOM/PIDs/disk usage) are currently collected.

### Recommended minimal addition
Add **cAdvisor** (single container) to existing Compose/Prometheus/Grafana stack (do not add a second monitoring stack).

- Scrape cAdvisor from Prometheus (`job_name: cadvisor`).
- Use existing Grafana for dashboards/alerts.
- Keep cAdvisor internal-only (no public exposure) and hardened consistently where compatible.

### Metrics to collect/alert

| Requirement | How |
|---|---|
| Container CPU usage | cAdvisor `container_cpu_usage_seconds_total` (rate) per service/container |
| Container memory usage / working set | cAdvisor `container_memory_working_set_bytes`, `container_spec_memory_limit_bytes` |
| Container restarts | cAdvisor `container_start_time_seconds` changes / restart-count patterns |
| Container OOM events | cAdvisor `container_oom_events_total` (if exposed by runtime) + Docker events/log checks; validate on target engine |
| Process counts | cAdvisor `container_processes` / `container_threads` (where supported) |
| Disk/volume usage | Host filesystem/volume monitoring; Prometheus TSDB size metrics (`prometheus_tsdb_storage_blocks_bytes` etc.). If host metrics needed, add node-exporter later (same Prometheus stack). |

### Gaps / validation needed
- cAdvisor metric names vary slightly by version/runtime; confirm on Docker Desktop Windows + Linux engine.
- Docker Desktop volume paths are inside VM; host volume-size visibility may require a host/node exporter or `docker system df`-based scheduled check.

## 11. Proposed implementation sequence (Phase 5.3.2 follow-up)

1. **Observe first (no limits):** add cAdvisor scrape + Grafana container dashboard; collect 7-14 days / representative workload baseline.
2. **Apply log rotation** (low risk): docker logging `max-size/max-file` for all services; verify `docker logs` and structured JSON logs unaffected.
3. **Set conservative memory reservations/limits** for stateless app services first (`frontend`, `api`, `internal`, `worker`, `alertmanager`, `grafana`, `prometheus`) based on baseline + headroom.
4. **Set mongo cap carefully:** add memory limit + explicit `--wiredTigerCacheSizeGB` (fraction of limit) and validate RS health/query latency.
5. **Add CPU limits/reservations** after memory baseline (start generous).
6. **Add PID limits** (conservative) and validate startup/healthchecks.
7. **Tune tmpfs sizes** only where evidence shows pressure (`api/worker` first).
8. **Add storage alerts/retention controls:** Prometheus size cap, disk usage alerts, upload volume monitoring/cleanup policy.

## 12. Assumptions / measurements needed before implementation

- Runtime snapshot was idle/light on a single dev machine (Docker Desktop, 7.679 GiB container-visible memory). Peak production-like loads were **not** measured.
- Need representative measurements for: API report/export requests, worker job execution (BOQ/analytics/report), image optimizer load, Mongo query/index workload.
- Need host constraints (CPU cores/RAM/disk) for target deployment.
- Need confirmation of cAdvisor compatibility/metrics on the target Docker runtime.
- Before enforcing memory limits on Mongo, determine safe WiredTiger cache size and validate with realistic dataset.
