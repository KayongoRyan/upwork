# CPMIS Idle Resource Baseline Summary (sanitized)

**Date (UTC):** 2026-12-19  
**Type:** Idle baseline only (no representative workload scenarios executed)  
**Collection:** 15-second interval, 15-minute window, 36 samples  
**Scope:** CPMIS Compose services only. Raw machine-specific artifacts (hostname, local paths, unrelated Docker projects) are **not committed**.

## Evidence boundary

- **Completed:** idle baseline collection.
- **Not executed:** BOQ processing, report generation, concurrent frontend/API requests, exports, Mongo query/index/WiredTiger workload scenarios.
- **Conclusion:** this summary shows idle/system behavior only. It is not load-test or workload-behavior evidence.

## CPMIS container summary (36 samples)

| Container | Service | Image | State | CPU avg % | CPU max % | Mem avg MiB | Mem max MiB | Mem max % | PIDs max | Restart max | OOM killed |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cpmis-alertmanager | alertmanager | prom/alertmanager:v0.27.0 | running | 1.43 | 16.72 | 17.62 | 18.23 | 0.23 | 11 | 0 | no |
| cpmis-api | api | cpmis-api:phase2 | running | 2.27 | 50.27 | 92.43 | 106.80 | 1.36 | 41 | 0 | no |
| cpmis-frontend | frontend | cpmis-web:phase2 | running | 6.65 | 120.95 | 79.96 | 89.39 | 1.14 | 26 | 0 | no |
| cpmis-grafana | grafana | grafana/grafana:11.2.2 | running | 1.67 | 20.66 | 48.38 | 48.49 | 0.62 | 14 | 0 | no |
| cpmis-internal | internal | cpmis-internal:phase3 | running | 13.35 | 97.72 | 75.39 | 87.50 | 1.11 | 12 | 0 | no |
| cpmis-mongo | mongo | mongo:8.0 | running | 25.08 | 124.05 | 240.20 | 376.80 | 4.79 | 110 | 0 | no |
| cpmis-mongo-init | mongo-init | mongo:8.0 | exited | n/a | n/a | n/a | n/a | n/a | n/a | 0 | no |
| cpmis-prometheus | prometheus | prom/prometheus:v2.54.1 | running | 1.26 | 18.19 | 30.62 | 32.09 | 0.41 | 13 | 0 | no |
| cpmis-worker | worker | cpmis-internal:phase3 | running | 6.11 | 69.21 | 34.69 | 45.45 | 0.58 | 35 | 0 | no |

## Notes

- Values are derived from local Docker stats/inspect samples for CPMIS-named containers only.
- `cpmis-mongo-init` exited (expected one-shot init behavior); no runtime stats sample.
- A `cpmis-web` container existed locally in a `created` state (orphan/not running) and is excluded from this CPMIS summary as not part of the active Compose service set.
- No CPU/memory/PID limits were applied or recommended from this idle baseline alone.
