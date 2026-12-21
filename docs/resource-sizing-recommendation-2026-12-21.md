# Resource Sizing Recommendation (Phase 5.3.2) — Provisional

**Status:** Provisional resource controls **applied in `docker-compose.yml`** (2026-12-21) and smoke-verified stable. **Not final production sizing.**  
**Date:** 2026-12-21  
**Basis:** Observed local Docker/Compose evidence only (idle baseline + limited sequential workload runs).

## Evidence basis (measured)

| Evidence | What it covers | What it does NOT cover |
|---|---|---|
| Idle baseline (2026-12-19, 15 min, 30s interval, 36 samples) | All CPMIS services at idle | Any workload/concurrency |
| F1 frontend public pages (2026-12-21, 3 runs, sequential) | Public/login page HTTP load, frontend+api+prometheus sampled | Authenticated UI, concurrency, asset-heavy flows |
| A1 API health/readiness (2026-12-21, 3 runs, sequential) | `/api/v1/health` + `/api/v1/health/ready` | Authenticated business endpoints, writes, DB-heavy queries |
| J1 internal job lifecycle (2026-12-21, 3 runs, 5 jobs/run) | Internal job create/poll, worker claim/execute/fail path, Mongo job-store activity | Successful job handlers, BOQ parse, report generation, analytics, large payloads, retries to success |
| M1 MongoDB read pressure (2026-12-21, 3 runs, read-only) | `mongosh` read queries against `vertexa_internal.internal_jobs` + `db.stats()`/serverStatus snapshots | Real app query patterns, writes under business load, index builds, concurrency |
| MON1 monitoring snapshots (2026-12-21, 3 snapshots) | Prometheus/Grafana/Alertmanager health/targets | Sustained scrape/storage pressure |

**Blocked / not executed (no evidence):** C1 controlled concurrency (no existing load-testing tool); A2/A3/D1/D2/F2/M2 authenticated/business/upload/report/browser/Mongo write workloads. **No peak-concurrency claim.**

## Combined observed peaks (measured)

Peaks are the maximum observed across the idle baseline summary and the sequential workload collector samples. CPU% is Docker's reported percentage (can exceed 100% on multi-core). Memory is container working-set usage reported by Docker.

| Service | Observed CPU avg (idle/workload) | Observed CPU max | Observed Mem avg | Observed Mem max | Observed PIDs max | Samples (workload collectors) | Notes |
|---|---:|---:|---:|---:|---:|---:|---|
| frontend | 6.65% / 28.92% | 120.95% | 79.96-101.93 MiB | 106.9 MiB | 26 | 3 | Workload samples sparse (short F1 runs). Idle showed higher CPU spike. |
| api | 2.27% / 2.97% | 50.27% | 92.43-101.26 MiB | 111.0 MiB | 41 | 34 | No authenticated/business load measured. |
| internal | 13.35% / 12.84% | 97.72% | 75.39-78.92 MiB | 87.7 MiB | 20 | 6 | J1 exercised job API; no heavy processing measured. |
| worker | 6.11% / 3.55% | 69.21% | 34.69-43.28 MiB | 50.5 MiB | 48 | 6 | J1 jobs failed (`unsupported-job-type`); successful BOQ/report/analytics handlers not measured. |
| mongo | 25.08% / 90.70% | 188.41% | 240.20-268.98 MiB | 376.8 MiB | 129 | 31 | Highest observed usage. M1 included mongosh exec overhead; real app concurrency unknown. |
| prometheus | 1.26% / 1.04% | 18.19% | 30.62-35.44 MiB | 38.6 MiB | 14 | 34 | 15d retention configured; TSDB growth over time not measured. |
| grafana | 1.67% / n/a | 20.66% | 48.38 MiB | 48.5 MiB | 14 | 0 (idle only) | No workload-period collector sample. |
| alertmanager | 1.43% / n/a | 16.72% | 17.62 MiB | 18.2 MiB | 11 | 0 (idle only) | No workload-period collector sample. |
| mongo-init | n/a | n/a | n/a | n/a | n/a | n/a | One-shot init container; exits after init. |

## Provisional sizing envelope (recommendation, not applied)

Headroom policy (provisional, due to limited evidence): **memory limit >= 1.5x observed max** (rounded up to a sensible floor); **CPU limit >= 1.5x observed max burst** (rounded up); **CPU request** near observed normal/average; **PID limit >= 2x observed max** with a minimum floor. These are starting envelopes for validation, not final production limits.

| Service | CPU request (provisional) | CPU limit (provisional) | Memory request (provisional) | Memory limit (provisional) | PID limit (provisional) | Process model / notes |
|---|---:|---:|---:|---:|---:|---|
| frontend | 0.25 CPU | 1.50 CPU | 128 MiB | 256 MiB | 128 | Single Node/Next custom server process (`server.js`) serving multiple ports; no cluster workers. Validate with authenticated UI/concurrency. |
| api | 0.25 CPU | 1.00 CPU | 128 MiB | 256 MiB | 128 | Single Node/TSX Express process; no cluster workers. Authenticated/business/report workloads not measured. |
| internal | 0.25 CPU | 1.00 CPU | 96 MiB | 192 MiB | 128 | Single uvicorn process (no `--workers`). Real processing jobs not measured. |
| worker | 0.25 CPU | 1.00 CPU | 96 MiB | 256 MiB | 128 | Single async Python worker loop (sequential claim/process). Successful BOQ/report/analytics handlers may need more memory/CPU; validate before capping. |
| mongo | 0.50 CPU | 2.00 CPU | 512 MiB | 1024 MiB | 256 | Single mongod (replica set, 1 member). WiredTiger cache defaults can exceed small limits; do not cap below validated need. Concurrency/index/write workloads not measured. |
| prometheus | 0.10 CPU | 0.50 CPU | 128 MiB | 256 MiB | 64 | Single Prometheus process; 15d retention, no size cap. Memory grows with series/churn; re-check after longer scrape history. |
| grafana | 0.10 CPU | 0.50 CPU | 128 MiB | 256 MiB | 64 | Single Grafana server process. Idle-only evidence. |
| alertmanager | 0.05 CPU | 0.25 CPU | 64 MiB | 128 MiB | 64 | Single Alertmanager process. Idle-only evidence. |
| mongo-init | n/a | n/a | n/a | n/a | n/a | One-shot init; no steady-state limit recommendation required. |

## Rationale

- **Frontend/API:** Observed peaks were modest (<=121% CPU frontend spike, <=111 MiB memory). Limits above give burst room but remain provisional because authenticated navigation, BFF/API business flows, and concurrency were not measured.
- **Internal/worker:** CPU/memory peaks were low in observed runs, but J1 only exercised a failing `internal.echo` path; no successful report/BOQ/analytics handler execution was measured. Memory limit for worker is set higher than 1.5x observed max to reduce OOM risk for unmeasured real jobs; this is a precautionary estimate, not measured sizing.
- **MongoDB:** Highest observed resource consumer (188% CPU max, 377 MiB max, 129 PIDs). 1 GiB provisional limit provides headroom over observed peak but is still risky without concurrency/write/index workload evidence; Mongo defaults may use more cache on larger hosts. Treat as validation target, not safe production cap.
- **Prometheus/Grafana/Alertmanager:** Low observed usage; small provisional caps are reasonable for validation but Prometheus should be revisited against TSDB cardinality/retention growth.
- **PIDs:** No PID exhaustion observed. Limits are conservative floors (2x+ observed max) to catch runaway process creation without constraining normal operation.

## Required before applying limits

1. Execute blocked/not-run scenarios with evidence: C1 concurrency (needs existing load tool), A2/A3 authenticated API, D1 BOQ import, D2 report/export, F2 authenticated frontend, M2 Mongo write pressure.
2. Re-run J1 with a successful handler path (fix/investigate worker image handler registration drift for `internal.echo`, or use an approved safe handler) to measure real job execution.
3. Collect at least 3 independent runs per executed scenario with collector + Prometheus + job/Mongo evidence.
4. Recompute peaks and adjust provisional limits (especially worker and mongo) from measured workload peaks.
5. Apply limits only in a separate, reviewed change; validate startup/health/readiness and watch OOMKilled/restarts.

## Applied controls (2026-12-21)

Applied to `docker-compose.yml` as provisional `cpus`, `mem_limit`, `mem_reservation`, and `pids_limit` values matching the table above (including `mongo-init` one-shot limits: 0.50 CPU / 256 MiB limit / 64 MiB reservation / 64 PIDs).

## Post-apply stability verification (smoke, 2026-12-21)

- `docker compose --env-file .env.docker config --quiet` passed.
- `docker compose --env-file .env.docker up -d` recreated changed services (no `down -v`, no volume deletion).
- All services returned healthy/running: `cpmis-mongo`, `cpmis-mongo-init` (exited, expected), `cpmis-internal`, `cpmis-api`, `cpmis-worker`, `cpmis-frontend`, `cpmis-prometheus`, `cpmis-alertmanager`, `cpmis-grafana`.
- Docker inspect confirmed configured limits and `OOMKilled=false`, `RestartCount=0` for all long-running services after restart.
- Functional smoke checks passed: `GET /api/v1/health` 200, `GET /api/v1/health/ready` 200 (Mongo connected), frontend `/` 200 (follow redirects), Grafana `/api/health` 200, Prometheus `/-/healthy` 200, Alertmanager `/-/healthy` 200.
- Sequential smoke: 10/10 API health 200, 10/10 frontend root 200.
- Internal job smoke: 1 `internal.echo` job accepted by internal service and processed by worker (`failed`, `unsupported-job-type`) — same known image-drift behavior as pre-limit evidence; not a limit-caused failure.
- Prometheus targets: `cpmis-api=up`, `cpmis-internal=up`, `cpmis-worker=up`.

**Not verified:** authenticated workloads, C1 concurrency, BOQ/report/analytics success-path jobs, sustained TSDB growth, or production-scale traffic.

## Decision

- Provisional limits are applied for controlled validation. **They are not final production values.**
- Revisit after blocked/not-executed workload scenarios are measured (especially mongo/worker under real load and C1 concurrency).
- No Kubernetes, no app-logic/security changes, and no destructive Docker actions were performed.