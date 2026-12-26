# Container Security (Phase 5.3.1)

This document describes the Docker container hardening applied to the CPMIS stack. It is operational hardening only (no architecture/Kubernetes changes).

## Build-context protection

- `.dockerignore` excludes `secrets/`, `.env*` (while keeping `.env.example` / `.env.docker.example`), `*.pem`, `backups/`, local data dirs, and build artifacts.
- `.gitignore` also excludes secrets, but **Docker build context is controlled by `.dockerignore`** (different problem).
- Validation: `node scripts/validate-docker-build-context.mjs` confirms required `.dockerignore` patterns and verifies `secrets/` is not available in the Docker build context (`COPY secrets/` fails when excluded).

## Container users (runtime)

| Service | Image / Dockerfile | Runtime user | Notes |
|---|---|---|---|
| frontend | `Dockerfile` | `nextjs` (non-root, final `USER`) | Standard Next.js server (`npm run start`) on a single origin; `proxy.ts` routes portals by pathname. |
| api | `backend/Dockerfile` | `appuser` (non-root, final `USER`) | Express API + shared lib via `tsx`. |
| internal | `backend/internal_service/Dockerfile` | `app` (non-root, final `USER`) | FastAPI internal service. |
| worker | `backend/internal_service/Dockerfile` | `app` (non-root, final `USER`) | Same image as internal; worker command override. |
| mongo | `mongo:8.0` (official) | image default (entrypoint drops to mongodb user) | See exception below. |
| mongo-init | `mongo:8.0` (official) | `mongodb` (explicit non-root, Compose `user: mongodb`) | One-shot replica-set init; entrypoint override bypasses image gosu drop, so user is set explicitly. Read-only init script mount. |
| mongo (hardened overlay `docker-compose.mongo-prod.yml`) | `mongo:8.0` (official) | `mongodb` (uid 999) after `mongod-secure.sh` drops privileges via `gosu` | Runs as root only to stage keyFile/PEM/CA/password from root-owned non-Swarm secrets into a `0400` tmpfs, then `exec gosu mongodb`. No public host port; auth + TLS + keyFile enabled. |
| mongo-init (hardened overlay) | `mongo:8.0` (official) | `0:0` (explicit root, one-shot) | Needs root to read 0400 root-owned non-Swarm Compose secrets in the mongo network namespace; read-only rootfs, `cap_drop: ALL`, `no-new-privileges:true`, tmpfs `/tmp`. Exits after bootstrap. |
| prometheus | `prom/prometheus:v2.54.1` | image default (official) | Config/rules mounted read-only. |
| grafana | `grafana/grafana:11.2.2` | image default (official) | Provisioning/dashboards mounted read-only. |
| alertmanager | `prom/alertmanager:v0.27.0` | image default (official) | Config mounted read-only. |

Do not assume official images use the same UID/GID across versions; ownership is handled by image defaults and named volumes.

## Security options applied (Compose)

Applied to hardened services (`frontend`, `api`, `internal`, `worker`, `mongo-init`, `prometheus`, `grafana`, `alertmanager`):

- `security_opt: ["no-new-privileges:true"]`
- `cap_drop: ["ALL"]`
- `read_only: true`
- `tmpfs: ["/tmp:size=64m"]` (explicit writable temp path)

Not applied (documented exception):

- `mongo` (base `docker-compose.yml`): **exception**. Official `mongo:8.0` entrypoint performs initialization/chown then drops privileges. Forcing arbitrary user / `cap_drop` / `read_only` / `no-new-privileges` can break startup. Keep image defaults; validate image-specific hardening separately.
- `mongo` (hardened overlay `docker-compose.mongo-prod.yml`): still uses the official entrypoint for data-dir ownership but runs `docker/mongo/mongod-secure.sh` as the command. The script stages secrets, then drops to `mongodb` (uid 999) before execing `mongod`. It does **not** apply `cap_drop`/`read_only`/`no-new-privileges` because the entrypoint still manages data-dir ownership; the writable surface is limited to named volumes and `/tmp` tmpfs. Auth, TLS, keyFile, and no-public-port are enforced by the command and overlay config. See [`docs/mongodb-production.md`](docs/mongodb-production.md).

No service uses `privileged: true` and no unnecessary `cap_add` entries are configured.

## Writable paths (explicit)

| Service | Writable path | Why writable | Type |
|---|---|---|---|
| api | `/app/data/uploads` | Local object/file uploads (shared volume) | named volume |
| frontend | `/app/data/uploads` | Shared uploads volume (existing compose mount) | named volume |
| frontend | `/app/.next/cache` | Next.js image optimizer runtime cache (specific path; rootfs remains read-only) | tmpfs (uid/gid/mode set for `nextjs`) |
| api/internal/worker/frontend | `/tmp` | Runtime temp files / process scratch | tmpfs |
| worker | `/tmp/worker-heartbeat` (inside `/tmp`) | Worker liveness heartbeat file used by healthcheck | tmpfs |
| mongo | `/data/db`, `/data/configdb` | MongoDB data/config persistence | named volumes |
| prometheus | `/prometheus` | TSDB persistence | named volume |
| grafana | `/var/lib/grafana` | Grafana DB/plugins/state persistence | named volume |
| alertmanager | `/alertmanager` | Alertmanager state persistence | named volume |
| mongo-init | `/tmp` | shell/mongosh temp scratch | tmpfs |

Read-only config mounts (must remain read-only): `docker/mongo/init-replica.mjs`, Prometheus config/rules, Grafana provisioning/dashboards, Alertmanager config.

## Verification

Compose/config:
```powershell
docker compose --env-file .env.docker config --quiet
node scripts/validate-docker-build-context.mjs
npm run test:unit
```

Runtime (after `docker compose --env-file .env.docker up -d --build`):
```powershell
# effective runtime users
docker compose --env-file .env.docker exec -T frontend id
docker compose --env-file .env.docker exec -T api id
docker compose --env-file .env.docker exec -T internal id
docker compose --env-file .env.docker exec -T worker id

# read-only root filesystem check (should fail)
docker compose --env-file .env.docker exec -T api sh -lc "touch /__ro_test && echo writable || echo read-only"
docker compose --env-file .env.docker exec -T frontend sh -lc "touch /__ro_test && echo writable || echo read-only"
docker compose --env-file .env.docker exec -T internal sh -lc "touch /__ro_test && echo writable || echo read-only"
docker compose --env-file .env.docker exec -T worker sh -lc "touch /__ro_test && echo writable || echo read-only"

# writable upload path check (should succeed)
docker compose --env-file .env.docker exec -T api sh -lc "touch /app/data/uploads/.rwtest && rm -f /app/data/uploads/.rwtest && echo uploads-writable"

# worker heartbeat/liveness
docker compose --env-file .env.docker exec -T worker sh -lc "ls -l /tmp/worker-heartbeat && python -m internal_service.healthcheck; echo exit:$?"

# health
docker compose --env-file .env.docker ps
```

## Troubleshooting permission errors

- **`EROFS` / read-only filesystem**: the process is writing outside an allowed writable path. Add/confirm a named volume or `tmpfs` mount for that specific path (do not disable read-only broadly).
- **Upload failures in API/frontend**: verify `uploads_data` is mounted to `/app/data/uploads` and owned/writable by the container runtime user (`appuser` for API image). Rebuild image if Dockerfile ownership changed.
- **Worker unhealthy**: verify `INTERNAL_WORKER_HEALTH_FILE=/tmp/worker-heartbeat`, tmpfs `/tmp` is mounted, and worker process is running; check logs for `worker.heartbeat_file_write_failed`.
- **Mongo startup/replica init failures**: do not apply `cap_drop`/`read_only`/`no-new-privileges`/arbitrary `user` to base `mongo` unless validated against the official entrypoint. For the hardened overlay, check `docker logs cpmis-mongo-prod` and `docker logs cpmis-mongo-init-prod`; ensure `secrets/` files exist and `node docker/mongo/prod-env.mjs` was run to produce `.env.docker.mongo-prod`.
- **Grafana/Prometheus/Alertmanager startup issues after hardening**: confirm data volume mounts still exist (`/var/lib/grafana`, `/prometheus`, `/alertmanager`) and config mounts are read-only; inspect logs for permission denied on unexpected paths.
- **Next.js image optimizer errors (`ENOENT`/`EROFS` under `.next/cache/images`)**: keep `/app/.next/cache` tmpfs mounted (writable) while rootfs remains read-only; do not disable image optimization to bypass.
