# cAdvisor Compatibility Assessment (Phase 5.3.2 Step 1)

**Status:** Assessment only — **no cAdvisor service added to Compose**. No privileged deployment.

## Goal

Evaluate whether cAdvisor can be used safely/usefully on the target runtime (Docker Desktop on Windows, Linux containers) to provide container CPU/memory/OOM/process/filesystem metrics into the existing Prometheus/Grafana stack.

## Candidate (for later implementation)

- Image: `ghcr.io/google/cadvisor:<pinned-version>` (pin exact version before use; do not use `latest`).
- Metrics reference reviewed: `google/cadvisor` `docs/storage/prometheus.md` (reviewed 2026-12-19).
- Scrape target: Prometheus job `cadvisor` on internal Docker network only.

## Docker Desktop (Windows, Linux containers) compatibility

| Area | Assessment |
|---|---|
| Basic container CPU/memory stats | **Likely available** in many Docker Desktop setups, but must be validated on the actual engine/cgroup mode (cgroup v2 vs v1) and cAdvisor version. |
| Container filesystem metrics | **Partially available**. Paths inside Docker Desktop map to the Linux VM, not Windows host paths; interpretation differs from native Linux. |
| OOM/process/thread metrics | **Runtime dependent**. `container_oom_events_total`, `container_processes`, `container_threads` may be missing or incomplete depending on kernel/cgroup/runtime exposure. Must be validated before alerting. |
| Host machine metrics | **VM-scoped**, not Windows host. `machine_*` reflects the Docker Desktop Linux VM, not the Windows host. |
| Docker named-volume / Docker Desktop disk image usage | **Not complete via cAdvisor**. Docker Desktop disk growth (WSL2 VHDX, image store, build cache) is not fully observable through cAdvisor container fs metrics alone. |
| Privileged requirement | cAdvisor commonly needs broad read-only host mounts; some environments require `privileged` or extra caps for full visibility. This is a security trade-off and is **not approved for this project now**. |

## Required mounts / privileges (typical Linux)

Typical cAdvisor run requires mounts such as:

- `/:/rootfs:ro`
- `/var/run:/var/run:ro` (or docker socket access depending on setup)
- `/sys:/sys:ro`
- `/var/lib/docker/:/var/lib/docker:ro`
- `/dev/disk/:/dev/disk:ro` (sometimes)

On Docker Desktop Windows these are Linux VM paths, not Windows paths. Mounting Docker socket (`/var/run/docker.sock`) increases security exposure.

## Security trade-offs

**Risks / costs:**
- Broad visibility into container/runtime metadata and host mounts.
- Docker socket mount (if used) is high-sensitivity (daemon control surface); must be avoided unless strictly required and risk-accepted.
- `privileged: true` or extra capabilities weaken container isolation.
- Exposed metrics endpoint can leak operational metadata if published.

**Controls required if ever implemented:**
- No public port exposure; bind localhost only if host access needed, or internal network only for Prometheus.
- No `privileged: true` by default; test minimal read-only mounts/caps first.
- No Docker socket mount unless unavoidable and explicitly approved.
- Read-only rootfs/tmpfs/cap_drop/no-new-privileges where compatible.
- Pin image version; review release notes.
- Validate actual metrics on target runtime before dashboards/alerts depend on them.

## Recommendation (Step 1)

**Do not add cAdvisor to the Compose stack yet.** Current step is baseline collection only.

Recommended path:
1. Use `scripts/collect-docker-baseline.ps1` + `docker stats`/`docker inspect`/`docker system df` for initial baseline (works now, no new privileged service).
2. If container metrics are needed in Prometheus/Grafana, run a **local-only, non-privileged cAdvisor spike** in an isolated branch/environment (not committed as production default) to confirm which metrics are actually available on Docker Desktop.
3. Only after spike validation: add cAdvisor with minimal mounts, internal-only network, no published port (or localhost), pinned version, and documented security exception if any elevated access is required.

## Alternatives if cAdvisor is unsuitable

- **Docker CLI baseline (current):** `docker stats`, `docker inspect`, `docker system df` (no extra service; limited time-series unless collected).
- **Windows/host monitoring:** Windows Performance Counters / Task Manager / Docker Desktop diagnostics for host CPU/RAM/disk/WSL2 VHDX growth.
- **Prometheus + node-exporter (Linux VM/host context only where applicable):** useful for host metrics but not a drop-in for Docker Desktop Windows host disk/VHDX visibility.
- **App/DB metrics already present:** Prometheus app metrics + Mongo `serverStatus`/`db.stats()` for service-level signals.
- **Managed platform metrics** (if deployed outside Docker Desktop later): cloud/container platform metrics.

## Validation checklist (before any future deployment)

- Confirm image version and metric names (`/metrics`).
- Confirm no `privileged: true` and no docker socket mount.
- Confirm Prometheus can scrape over internal network only.
- Confirm CPU/memory/working set metrics present for CPMIS containers.
- Confirm whether OOM/process/thread metrics are present on Docker Desktop.
- Confirm dashboards/alerts label by compose service/container name consistently.
- Confirm no host port exposure beyond localhost (if any).
