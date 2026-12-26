# Resource Management Audit (Phase 5.3.2)

**Status:** Audit + provisional resource controls applied (2026-12-21). Limits are provisional (idle + limited sequential evidence) — not final production sizing.  
**Date:** 2026-12-19 (corrected 2026-12-19)  
**Scope:** Docker Compose services `frontend`, `api`, `internal`, `worker`, `mongo`, `prometheus`, `grafana`, `alertmanager`, `mongo-init` (current CPMIS local/single-host Compose architecture).

This document is based on inspected repo configuration/code, effective Docker Compose config, and a point-in-time runtime snapshot collected from the running local stack. It does **not** claim production load measurements. A 15-minute idle baseline has been collected; representative BOQ/report/concurrency/database workload scenarios have **not** been executed, so no workload-behavior conclusions are drawn.

**Step 1 artifacts (baseline collection, no limits applied):**
- `scripts/collect-docker-baseline.ps1` â€” Windows/PowerShell read-only Docker baseline collector (CPU/mem/PIDs/IO/state/OOM/restart + `docker system df`). Raw captures are local and gitignored.
- `scripts/validate-docker-baseline-runtime.ps1` â€” read-only local/CI-runnable execution harness (inspect/stats parsing, filtering, multi-sample CSV, `system df` fallback, metadata, graceful interruption, secret scan).
- `.github/workflows/resource-baseline-validation.yml` â€” CI workflow for syntax/tests and collector execution against real Docker CLI output. CI is confirmed passing for commit `240ca4757f1d24919ab285890b25e9cf9fb4d830` (run 50510659925); this confirms collector workflow execution, not workload characterization.
- `docs/resource-baseline-runbook.md` â€” representative workload scenarios and measurement commands (frontend/API/internal/worker/MongoDB).
- `docs/resource-baseline-idle-summary-2026-12-19.md` â€” sanitized CPMIS-only idle baseline summary (no machine-specific raw artifacts).
- `docs/cadvisor-compatibility.md` â€” cAdvisor Docker Desktop/Windows compatibility and security assessment (no privileged deployment).

**Step 2 artifacts (workload characterization, no limits applied):**
- `docs/workload-characterization-runbook.md` - executable workload scenarios mapped to implemented routes/job types/services, with measurement commands (collector/Prometheus/Mongo), normal-vs-peak recording rules, and evidence template.
- `docs/workload-evidence-summary-2026-12-21.md` - sanitized partial real workload evidence (3 independent sequential runs each for F1/A1/J1/M1 + 3 MON1 snapshots). Raw artifacts local/gitignored. No concurrency/peak claim.
- `docs/resource-sizing-recommendation-2026-12-21.md` - production-candidate CPU/memory/PID/process sizing (applied in `docker-compose.yml`; pending final validation).

**Workload evidence status (2026-12-21, updated 2026-12-23):** Real sequential workload evidence exists for frontend public pages, API health/readiness, internal job creation, worker claim/execute lifecycle, MongoDB read/job-store activity, and MongoDB temp-collection write/read/update/aggregate/drop (M2 safe proxy, 3 runs, cleaned up). C1 controlled concurrency is BLOCKED (no existing installed load-testing tool). A2/A3/D1/D2/F2 and real business-write M2 remain NOT EXECUTED (no local test credentials/disposable test-data scope). J1 finding: `internal.echo` jobs accepted/claimed but failed with `unsupported-job-type` on the running worker image (handler exists in source/registry in fresh process) - runtime/image drift signal.

**Resource controls (2026-12-21, updated 2026-12-23):** Production-candidate CPU/memory/PID limits and reservations applied in `docker-compose.yml` (see `docs/resource-sizing-recommendation-2026-12-21.md`). Post-apply smoke verification passed after 2026-12-23 update (all services healthy, no OOM/restarts, health/readiness/frontend/prometheus/grafana/alertmanager checks OK). **Not declared final production limits**: C1 concurrency, authenticated/business/upload/report/browser workloads, real business Mongo writes, and successful worker handler-path evidence are still missing.

## 1. Existing resource-management configuration

### Compose / Docker (effective config)

Inspected: `docker-compose.yml` + `docker compose --env-file .env.docker config --format json`.

| Area | Current state (observed / updated 2026-12-23) |
|---|---|
| CPU limits/reservations (`cpus`, `mem_reservation`) | **Production-candidate limits applied** in `docker-compose.yml` (not declared final). See `docs/resource-sizing-recommendation-2026-12-21.md` for values/rationale. |
| Memory limits/reservations (`mem_limit`, `mem_reservation`) | **Production-candidate limits applied** (frontend/api/prometheus/grafana 256MiB, alertmanager 128MiB, internal 256MiB, worker 512MiB, mongo 1536MiB, mongo-init 256MiB, docker-stats-exporter 128MiB). Pending final validation. |
| PID limits (`pids_limit`) | **Applied** (64/128/256 per service; see recommendation doc). |
| ulimits | **None** (not added). |
| blkio/storage quotas | **None** (not added). |
| Docker logging driver/options | **Explicit `local` logging configured** in Compose (`max-size=10m`, `max-file=5`, `compress=true`) via `x-logging` for all services. |
| Restart policies | `unless-stopped` for long-running services; `mongo-init` is `no` (one-shot). |
| Healthchecks | Present for all long-running services (and used for dependencies). |
| tmpfs mounts | `frontend/api/internal/worker/mongo-init/prometheus/grafana/alertmanager`: `/tmp:size=64m`; `frontend` also `/app/.next/cache:size=64m,uid=100,gid=101,mode=0755`. |
| Read-only rootfs / security | Preserved (Phase 5.3.1): no-new-privileges + cap_drop ALL + read_only on hardened services; mongo exception documented. |
| Persistent volumes | `mongo_data`, `mongo_config`, `prometheus_data`, `grafana_data`, `alertmanager_data`, `uploads_data`. |
| Prometheus retention | `--storage.tsdb.retention.time=15d` and `--storage.tsdb.retention.size=2GB`. |
| Alertmanager retention | `--data.retention=120h` configured. |
| Mongo cache/config | `--wiredTigerCacheSizeGB 0.5` configured (explicit) to fit predictably under 1536MiB container limit; monitor cache/eviction under real workloads. |

### Application/runtime concurrency settings (inspected)

| Component | Setting/evidence | Current behavior (observed in code/config) |
|---|---|---|
| Frontend | `npm run start` (`next start`) | One Node process serves one origin (`:3000`); `proxy.ts` routes portals by pathname. No cluster/workers; Next.js default server timeouts apply. |
| API | `backend/Dockerfile` CMD `tsx backend/src/index.js` | Single Node/TSX process, Express API. No cluster/workers. |
| Internal | `backend/internal_service/Dockerfile` CMD `uvicorn internal_service.main:app --host 0.0.0.0 --port 4010` | Single uvicorn process (no `--workers` configured). |
| Worker | `internal_service/worker.py` + `config.py` | Single async Python process, sequential poll/claim/process loop (`run_once` claims one job; processes it; waits `poll_interval`). No parallel job execution. Heartbeat/lease/timeout values are env-configurable. |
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

**Interpretation caveat (observed vs estimate):** these are observed idle/light-local values from one machine at one point in time, not peak/load measurements. They are useful as lower-bound evidence only; CPU/memory/PID proposals below remain provisional estimates until representative workloads are measured.

## 3. Service-by-service resource analysis

| Service | CPU profile (estimate) | Memory profile (estimate) | Process/profile notes (observed+estimate) | Main resource risks |
|---|---|---|---|---|
| frontend | Low-moderate, bursty (SSR/Next request handling, image optimizer). | Moderate; Node heap + Next runtime + image optimizer cache usage. | Single Node process, 5 listeners. PIDs observed 19 (idle). | No memory cap => leak/request spike can consume host RAM; image optimizer cache bounded by 64MB tmpfs; log cap relies on Docker default (not explicit). |
| api | Low-moderate, bursty per request; JSON/report/export work possible. | Moderate; Node/TSX runtime + request payloads + in-memory processing. | Single process. PIDs observed 34 (idle). | Unbounded memory growth on large payload/report operations; no PID cap; no explicit log policy in Compose. |
| internal | Low-moderate; FastAPI/uvicorn request handling. | Moderate, usually stable for small API. | Single uvicorn process (no workers). PIDs observed 10. | No cap; future worker-count increase would multiply memory. |
| worker | Variable (depends on job type). Sequential one-job-at-a-time loop. | Variable by job handler; can spike during analytics/report/BOQ processing. | Single async process with heartbeat task per active job. PIDs observed 39. | A single heavy job can consume CPU/RAM for long period; no container-level hard kill; retries/logging can grow; no memory cap means host impact. |
| mongo | High/variable. Query/index/WiredTiger checkpoint/journal activity. | Highest and most sensitive. WiredTiger cache defaults can be large relative to container memory. | Many threads. PIDs observed 95. | OOM/host contention; disk growth from data/journal/indexes; no WiredTiger cache cap; no memory limit. |
| prometheus | Low bursty on scrape/rule eval/compaction. | Grows with TSDB head/chunks/series cardinality; 15d retention. | Single process, low PIDs. | Disk growth from TSDB; memory growth with series cardinality; no size-based retention cap. |
| grafana | Low. | Low-moderate (DB/plugins/UI). | Single process. | Plugin/dashboard growth in volume; SQLite DB growth. |
| alertmanager | Very low. | Low. | Single process. | Small state/log growth; mostly low risk. |
| mongo-init | Very low, short-lived. | Very low. | One-shot shell+mongosh process. | Low; can hang if mongo unhealthy (but depends_on/startup handled). |

## 4. Identified risks

### High / immediate
1. **No container memory limits** (all services): a leak or workload spike (especially mongo/worker/api/frontend) can exhaust host memory and cause host instability or OOM kills.
2. **Mongo memory is unconstrained**: mongod can use substantial memory (WiredTiger cache defaults) and had highest observed footprint/PIDs.

### Medium
3. **No CPU limits/quotas**: worker/mongo bursts can contend with API/monitoring on the same host.
4. **No PID limits**: low current risk but easy hardening against runaway process creation.
5. **Prometheus TSDB has time retention (15d) but no size cap**: disk growth depends on series churn/cardinality.
6. **Uploads volume unbounded**: user uploads can fill disk; no quota/cleanup policy observed.
7. **Docker logging relies on daemon defaults (not explicit Compose policy)**: default `local` driver already rotates/caps (~100MiB/container by default), so logs are not "unbounded" by default; however caps are implicit and daemon-config dependent. Explicit settings have measurable benefit only where tighter disk budgets or deterministic per-service caps are required.
8. **Tmpfs `/tmp` fixed at 64MB for all**: generally safe now, but may be tight for future report generation/image processing/large temp files (api/worker).

### Low
9. **mongo-init has no resource limits** (low impact, one-shot).
10. **No container-level OOM/restart/cpu/memory metrics** in Prometheus/Grafana (app metrics exist, container runtime metrics do not).

## 5. Recommended CPU limits and reservations (production-candidate applied)

> **Production-candidate values are applied in `docker-compose.yml` (2026-12-23).** They are not declared final production limits. See `docs/resource-sizing-recommendation-2026-12-21.md` for the applied table and evidence/validation gaps. The detailed per-service rationale below remains useful context.

| Service | CPU limit (provisional) | CPU reservation (provisional) | Rationale / assumptions (estimate unless noted) |
|---|---:|---:|---|
| frontend | 1.00 | 0.25 | One Node process serving all portals on one origin + occasional SSR/image optimizer work. Idle observed ~0.00%. |
| api | 1.00 | 0.25 | Request bursts/report formatting possible; single process. Idle observed 1.16%. |
| internal | 0.50 | 0.10 | Small FastAPI internal API, low observed usage (0.34%). |
| worker | 1.00 | 0.25 | Sequential job execution but CPU-heavy jobs possible (reports/analytics/BOQ parsing). Limit prevents worker starving API/mongo. |
| mongo | 2.00 | 0.50 | Highest CPU observed (49.79% momentary snapshot) and DB background threads; needs headroom for queries/checkpoints. |
| prometheus | 0.50 | 0.10 | Small scrape set (3 targets, 15s). |
| grafana | 0.50 | 0.10 | UI mostly idle. |
| alertmanager | 0.25 | 0.05 | Very low load. |
| mongo-init | 0.25 | 0.05 | One-shot mongosh shell script. |

**Assumption (estimate):** host has >=4 CPU cores available to Docker. On smaller hosts, lower mongo/worker limits proportionally and retest startup/health.

## 6. Recommended memory limits and reservations (production-candidate applied)

> **Production-candidate values are applied in `docker-compose.yml` (2026-12-23).** Not declared final production limits. See `docs/resource-sizing-recommendation-2026-12-21.md` for the applied table and evidence/validation gaps. The detailed rationale below remains useful context.

| Service | Mem limit (provisional) | Mem reservation (provisional) | Rationale / assumptions (observed + estimate) |
|---|---:|---:|---|
| frontend | 512 MiB | 128 MiB | Observed ~73 MiB idle. Next/Node can spike with SSR/image optimizer; 512 MiB is an estimate with headroom. |
| api | 512 MiB | 128 MiB | Observed ~83 MiB idle. JSON/report processing may spike; estimate. |
| internal | 256 MiB | 64 MiB | Observed ~54 MiB idle. FastAPI/uvicorn single process. |
| worker | 512 MiB | 128 MiB | Observed ~41 MiB idle but job payloads/parsing/report tasks can spike; sequential execution reduces concurrency risk. Estimate pending real job measurements. |
| mongo | 1 GiB | 512 MiB | Observed ~295 MiB idle on 7.7 GiB Docker-visible host. Needs room for WiredTiger cache + connections + indexes; 1 GiB is a conservative dev estimate only. Must pair with explicit WiredTiger cache sizing (see Â§6.1). |
| prometheus | 512 MiB | 128 MiB | Observed ~30 MiB idle now, but TSDB memory grows with series/chunks; estimate. |
| grafana | 256 MiB | 64 MiB | Observed ~47 MiB idle. |
| alertmanager | 128 MiB | 32 MiB | Observed ~17 MiB idle. |
| mongo-init | 128 MiB | 32 MiB | One-shot mongosh; minimal memory. |

### 6.1 MongoDB WiredTiger cache sizing (how to determine safely)

Do not set a Mongo container memory limit without an explicit WiredTiger cache decision.

- **Inspect current runtime values first (before any limit):** `db.serverStatus().wiredTiger.cache` (current bytes in cache, dirty/eviction), `db.serverStatus().mem`, `db.adminCommand({getCmdLineOpts:1})` (confirms no explicit cache setting), and host/container memory (`docker stats`, host RAM).
- **Understand default:** MongoDB's default WiredTiger internal cache is calculated as `(RAM - 1GB) * 0.5` with bounds (or 256MB minimum in constrained cases) when not explicitly configured; in containers this can be misleading relative to intended limits. Treat default as "needs verification", not a safe assumption.
- **Choose explicit cache when limiting memory:** set `--wiredTigerCacheSizeGB` (or config equivalent) to a value below the container memory limit, leaving headroom for mongod overhead outside WiredTiger cache (connections, aggregates/sorts, indexes, OS/filesystem cache interaction, journaling, process overhead). A conservative starting point is **~50% of container memory limit** for small dedicated DB containers, then adjust from measurements.
- **Example (provisional):** if mongo is capped at 1 GiB, start around `0.25â€“0.5` GB WiredTiger cache (not 1 GiB) and measure eviction/dirty/cache pressure.
- **Validation required after change:** RS health (`rs.status()`), startup logs (no OOM), query latency, eviction/dirty metrics, and `serverStatus().wiredTiger.cache` under representative workload.

## 7. Recommended PID limits (production-candidate applied)

| Service | PID limit (provisional) | Rationale (estimate) |
|---|---:|---|
| frontend | 256 | Node single process + healthcheck execs; ample margin. |
| api | 256 | Node/tsx single process + healthchecks. |
| internal | 128 | Single uvicorn process. |
| worker | 128 | Single python process. |
| mongo | 512 | Mongo uses multiple threads; observed 95 PIDs. 512 gives headroom without allowing runaway. |
| prometheus | 128 | Single Go process. |
| grafana | 128 | Single Go process. |
| alertmanager | 64 | Small single process. |
| mongo-init | 64 | Short-lived shell/mongosh. |

**Note:** PID limits must be validated on target Docker engine (Windows Docker Desktop/Linux). Too-low values can break mongod or node child-process workflows.

## 8. Logging recommendations (corrected)

### Current state (observed)
- All inspected containers use Docker `local` logging driver with empty per-container options.
- Docker daemon default logging driver is `local` (observed on Docker 29.10.1).
- Docker `local` driver defaults (Docker docs): `max-size=20m`, `max-file=5`, `compress=true` by default. This means automatic rotation and a ~100MiB default cap per container (not unbounded by default).
- Compose does **not** declare explicit `logging:` options.

### Risk assessment
- **Not an unbounded-growth default** under current Docker defaults.
- Residual risk is operational/policy drift: daemon defaults can differ across environments; per-service disk budgets are implicit; high-volume services may warrant tighter explicit caps.

### Recommendation (proposed, not applied)
Do **not** change application logging (app logs remain structured JSON to stdout/stderr; Docker log rotation affects container log files only).

Add explicit Compose `logging:` options only where there is measurable operational benefit:
- **Measure first:** `docker inspect` log config, container log-file growth on disk (Docker Desktop VM/Linux Docker data dir), and per-service log rate during representative workloads.
- **If defaults are acceptable:** keep defaults and document them (no config churn needed).
- **If explicit caps are justified:** set explicit `local` (or `json-file`) options consistently for high-volume services first (`mongo`, `api`, `worker`), then others. Example only when justified:
  ```yaml
  logging:
    driver: local
    options:
      max-size: "20m"
      max-file: "5"
      compress: "true"
  ```
- Prefer keeping `local` unless there is a concrete need for `json-file` tooling compatibility; do not switch drivers without validating observability/ops workflows.

## 9. Storage and retention recommendations

### Implemented storage/retention controls (verified 2026-12-23)

| Area | Applied control | Verified evidence |
|---|---|---|
| Docker container logs | `x-logging` in `docker-compose.yml`: `local`, `max-size=10m`, `max-file=5`, `compress=true` for all services | `docker inspect` on all running CPMIS containers shows bounded `local` config |
| Prometheus TSDB | `--storage.tsdb.retention.time=15d` + `--storage.tsdb.retention.size=2GB` | `docker inspect` args on `cpmis-prometheus` |
| Alertmanager data | `--data.retention=120h` | `docker inspect` args on `cpmis-alertmanager` |
| MongoDB cache | `--wiredTigerCacheSizeGB 0.5` (under 1536MiB container memory limit) | `docker inspect` args on `cpmis-mongo`; API readiness OK |
| tmpfs | `/tmp:size=64m`; frontend `/app/.next/cache:size=64m` | Compose + container inspect |

### Storage growth check (read-only operational monitoring)

- `scripts/check-docker-storage.ps1` — read-only check that reports `docker system df`, `docker system df -v`, CPMIS container log config, CPMIS volumes, and Prometheus/Alertmanager retention args. It does **not** prune or delete anything.
- `docs/storage-retention-operational-policy.md` — operational policy for remaining gaps (volume quotas, upload/Mongo lifecycle, host disk alerting, safe cleanup boundaries).
- Run periodically (host/ops cadence) to detect volume/host disk growth. Docker named volumes have no portable Compose size quota; host disk usage must be monitored externally.

### Remaining operational gaps (not enforceable by Compose config alone)

- `mongo_data`/`mongo_config`, `uploads_data`, `grafana_data`: no filesystem quota/TTL/cleanup policy configured. Mongo WiredTiger cache is bounded, but persistent data growth is not.
- `prometheus_data`/`alertmanager_data`: retention-bounded by application config, but volumes have no filesystem quota.
- Prometheus self/Alertmanager scrape jobs and `docker/prometheus/rules/cpmis-storage-alerts.yml` now provide TSDB-retention-size and target-down alerting (verified). True host-filesystem free-space/volume-capacity alerting is still not wired (no node/volume exporter; Docker Desktop/WSL2 makes container-only disk metrics incomplete).
- **Container CPU/memory/PID/network/block I/O in Prometheus/Grafana:** implemented via a read-only `docker-stats-exporter` service (`docker/docker-stats-exporter/`, `cpmis-docker-stats-exporter`) that reads `docker stats`/`docker inspect` (no privileged cAdvisor). Prometheus scrapes `cpmis-docker-stats` and Grafana dashboard `docker/grafana/dashboards/cpmis-container-resources.json` (`CPMIS Container Resources`) visualizes CPU/memory/PIDs/restarts/OOM/network/block I/O. Docker socket is mounted read-only (`/var/run/docker.sock:/var/run/docker.sock:ro`) which is still Docker API-sensitive; service is backend-net only, no published port, with resource/logging/health controls.

### Persistent volumes (observed)

| Volume | Purpose | Growth risk (estimate) | Recommendation |
|---|---|---|---|
| `mongo_data` | MongoDB data | High (documents, indexes, journal, oplog) | Explicit WiredTiger cache (`0.5`) + memory cap applied. Monitor volume size; define backup + prune policy (no volume quota). |
| `mongo_config` | Mongo configdb | Low | Keep; monitor. |
| `uploads_data` | User uploads | High/unbounded | Add operational quota/cleanup policy and disk alerts; enforce/verify max upload size and periodic orphan cleanup. |
| `prometheus_data` | TSDB | Medium/High over time (series churn) | 15d time retention + 2GB size cap applied; monitor disk usage. |
| `grafana_data` | Grafana DB/plugins/state | Low/Medium | Monitor; backup before upgrades/reset actions. |
| `alertmanager_data` | Alert state/silences | Low | Monitor; keep small. |

### tmpfs (current: 64MB where configured)

| Mount | Current (observed) | Assessment (estimate) | Recommendation |
|---|---:|---|---|
| `/tmp` (all hardened services) | 64 MiB | Generally sufficient now | Keep 64 MiB initially for mongo-init/internal/alertmanager/prometheus/grafana/frontend base tmp. |
| `/app/.next/cache` (frontend) | 64 MiB | May be tight with many optimized images | Keep 64 MiB for now; monitor image optimizer errors/cache pressure; increase to 128 MiB only if evidence shows eviction/ENOSPC. |
| `/tmp` (api) | 64 MiB | Possibly tight for large report/export/temp file workflows | Candidate increase to 128 MiB only with workload evidence. |
| `/tmp` (worker) | 64 MiB | Possibly tight for report/BOQ/analytics temp artifacts | Candidate increase to 128 MiB only with workload evidence. |

### Disk exhaustion scenarios
- Docker logs are now explicitly capped per container (`10m x 5`, compressed), but aggregate across many containers/daemon drift still matters.
- Prometheus TSDB is now capped by both time (`15d`) and size (`2GB`).
- Mongo data/uploads/grafana state still grow without volume quotas or lifecycle/cleanup policy.
- Docker build cache/images already large on this machine (`Build Cache` > 20GB observed) - operational cleanup needed (not performed here; no destructive cleanup).

## 10. Resource observability requirements (no second monitoring stack)

Current monitoring: Prometheus scrapes app metrics (`api`, `internal`, `worker`) + Grafana dashboards + Alertmanager. **No container runtime metrics** (CPU/memory/restarts/OOM/PIDs/disk usage) are currently collected.

### Recommended minimal addition (proposed)
Add **cAdvisor** (single container) to existing Compose/Prometheus/Grafana stack (do not add a second monitoring stack). Pin a specific image version before implementation and validate metrics on the target runtime.

- **Selected reference for metric validation:** cAdvisor Prometheus metrics reference (`google/cadvisor` docs, `docs/storage/prometheus.md`, reviewed 2026-12-19; master reference). Pin an explicit release image at implementation time (e.g. `ghcr.io/google/cadvisor:<pinned-version>`) and re-validate metric names/labels on that version.
- Scrape cAdvisor from Prometheus (`job_name: cadvisor`).
- Use existing Grafana for dashboards/alerts.
- Keep cAdvisor internal-only (no public exposure) and harden consistently where compatible.

### Metrics (validated against cAdvisor reference; availability notes)

| Requirement | cAdvisor metric (reference) | Availability / notes |
|---|---|---|
| Container CPU usage | `container_cpu_usage_seconds_total` (counter; use Prometheus `rate()`) | Reliably exposed in cAdvisor container metrics reference (cpu metric). |
| Container memory usage / working set | `container_memory_working_set_bytes`, `container_memory_usage_bytes` | Reliably exposed (memory metric). |
| Container memory limit (for %) | `container_spec_memory_limit_bytes` | Exposed as container spec metric; value depends on container/runtime limit config. |
| Container restarts / start changes | `container_start_time_seconds` | Exposed (spec/start metric). "Restart count" is derived in PromQL (e.g. `changes()`/`resets()` over start time) â€” not a single authoritative restart counter. |
| Container OOM events | `container_oom_events_total` | Present in reference but **runtime/kernel/cgroup dependent**; validate on target Docker Desktop/engine before alerting. |
| Process/thread counts | `container_processes`, `container_threads` | Present in reference (process metrics). Availability can vary by runtime/cgroup mode; validate on target. |
| Container filesystem usage (per container/fs) | `container_fs_usage_bytes`, `container_fs_limit_bytes` | Exposed (disk metrics). Useful, but **not complete host volume monitoring**. |
| Host machine memory (context) | `machine_memory_bytes` | cAdvisor machine metric (where available); useful context only. |

### What cAdvisor does **not** provide alone (important)
- **Not complete host volume monitoring:** cAdvisor gives container/filesystem-level metrics, not full Docker Desktop VM disk image usage, not Docker named-volume capacity/usage across all host paths, and not Docker build cache/image store exhaustion visibility.
- Docker Desktop disk usage can be dominated by WSL2/VHDX image growth, image layers, build cache, and volume data not fully represented by container fs metrics.

### Docker Desktop resource and disk usage monitoring (required)

Use a combination of signals (same Prometheus/Grafana stack where possible):

1. **Container runtime metrics (Prometheus):** cAdvisor for container CPU/memory/OOM/process/fs signals listed above.
2. **Docker object/disk usage (scheduled check / exporter):** collect `docker system df` (and optionally `docker system df -v`) periodically; record images/containers/volumes/build cache size and reclaimable. Alert on thresholds (e.g. build cache/volumes growth).
3. **Docker Desktop/host disk reality (Windows):** monitor Windows host disk free space for the drive hosting Docker Desktop/WSL data and monitor WSL2 VHDX size growth (Docker Desktop data distro disk image). This is outside cAdvisor.
4. **Named volume usage (targeted):** for critical volumes (`mongo_data`, `prometheus_data`, `uploads_data`, `grafana_data`, `alertmanager_data`) run periodic size checks (`docker run --rm -v <vol>:/v alpine du -s /v` or equivalent platform method) and/or host filesystem monitoring where volumes map.
5. **Prometheus TSDB self-metrics:** `prometheus_tsdb_storage_blocks_bytes`, head series/samples, WAL size (from Prometheus itself) for TSDB growth.
6. **App/DB signals:** Mongo `db.stats()` / `collStats()` and upload-storage application metrics/logging (future) for logical growth.

## 11. Proposed implementation sequence (Phase 5.3.2 follow-up)

1. **Observe first (no limits):** run the read-only baseline collector (`scripts/collect-docker-baseline.ps1`) and follow `docs/resource-baseline-runbook.md` to capture idle + representative workload measurements. Do not add privileged cAdvisor; only consider a minimal internal-only cAdvisor spike after compatibility validation (`docs/cadvisor-compatibility.md`).
2. **Apply explicit logging policy only if justified:** measure log growth/rate; if Docker defaults are insufficient for ops policy, set explicit per-service logging caps (start with high-volume services).
3. **Set conservative memory reservations/limits** for stateless app services first (`frontend`, `api`, `internal`, `worker`, `alertmanager`, `grafana`, `prometheus`) based on baseline + headroom.
4. **Set mongo cap carefully:** add memory limit + explicit `--wiredTigerCacheSizeGB` (fraction of limit) and validate RS health/query latency.
5. **Add CPU limits/reservations** after memory baseline (start generous).
6. **Add PID limits** (conservative) and validate startup/healthchecks.
7. **Tune tmpfs sizes** only where evidence shows pressure (`api/worker` first).
8. **Add storage alerts/retention controls:** Prometheus size cap, disk usage alerts, upload volume monitoring/cleanup policy.

## 12. Workloads/measurements still required before enforcing limits

No production load testing has been performed. Before implementing limits, measure:

- **API workload:** representative authenticated API traffic, report/export generation, largest expected request payloads, concurrent users, peak RSS/CPU/PIDs.
- **Worker workload:** real job types (BOQ parsing/import, analytics/recalc, report jobs), queue depth, job duration, peak RSS/CPU/tmp usage, retry/failure bursts.
- **Frontend workload:** SSR navigation bursts, image optimizer requests (`/_next/image`) under real asset sizes/concurrency, cache/tmp usage.
- **Mongo workload:** representative queries/index builds/aggregations, concurrent connections, WiredTiger cache stats (`serverStatus().wiredTiger.cache`), eviction/dirty bytes, peak RSS during checkpoints.
- **Prometheus/Grafana/Alertmanager:** series cardinality growth, dashboard query load, alert storm behavior, TSDB disk growth rate.
- **Logging/disk:** actual log bytes/day per service, Docker disk usage (`docker system df`), Docker Desktop/WSL disk image growth, volume growth for `mongo_data` and `uploads_data`.
- **Runtime compatibility:** cAdvisor metrics availability on target Docker Desktop/Windows/Linux engine (especially OOM/process metrics).

## 13. Validation evidence (this audit correction)

- `docker compose --env-file .env.docker config --format json` (effective config inspected): no `deploy.resources`, no `logging`, no `pids_limit`/`ulimits`/`mem_limit`/`cpus`.
- `docker info --format "{{.LoggingDriver}}"` => `local` (Docker Server 29.10.1 observed).
- `docker inspect --format "{{.HostConfig.LogConfig.Type}} {{json .HostConfig.LogConfig.Config}}" ...` => `local {}` for inspected running containers.
- Docker docs (local driver): defaults `max-size=20m`, `max-file=5`, `compress=true`; default cap described as ~100MB per container.
- cAdvisor metrics reference reviewed (`google/cadvisor` `docs/storage/prometheus.md`, reviewed 2026-12-19) for metric names/availability notes.
- Docs-vs-Compose check: services/mounts listed here match `docker-compose.yml`/effective config (9 services, 6 named volumes, `/tmp` tmpfs on hardened services, frontend `/app/.next/cache` tmpfs).



