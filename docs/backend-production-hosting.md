# Phase D2 — Backend Production Hosting (Linux/VPS)

Target: run Express (public HTTPS), FastAPI internal service (private), and worker (private) on a Linux server.

## Topology

- Public: reverse proxy (HTTPS) -> Express API (`127.0.0.1:4000` or Docker `api:4000` on private network)
- Private only: FastAPI/internal (`internal:4010`), worker (`worker:4020` metrics internal), MongoDB (private network / no public 27017)
- Vercel frontend calls Express over HTTPS (BFF server-side). Browser never calls internal services or MongoDB.

## 1) Prepare Linux server

- Ubuntu/Debian LTS (or equivalent), firewall enabled.
- Install Docker Engine + Compose plugin.
- Create deploy user with docker access; disable password SSH, use keys.
- Open only `80/443` (and SSH from admin IP). Do **not** open `27017`, `4010`, `4020`, `9090`, `9093`, `3005`.
- Clone repo to `/srv/cpmis` (or chosen path).

## 2) Configure env/secrets

```bash
cp .env.docker.example .env.docker
# Edit .env.docker: NODE_ENV=production, real CORS_ORIGINS (https://your-vercel-domain), real keys/passwords.
```

Required (production): `MONGODB_URI` (explicit, non-localhost), `VERTEXA_API_KEY`, `CORS_ORIGINS` (HTTPS, no localhost), `INTERNAL_SERVICE_KEY`, and a real OTP provider (SMTP or Supabase) with `OTP_DEMO_FALLBACK=false`.

Create Docker secrets (do not commit):
```bash
mkdir -p secrets
printf '%s' '<strong-internal-key>' > secrets/internal_service_key
printf '%s' '<strong-grafana-password>' > secrets/grafana_admin_password
printf '%s' '<smtp-password-or-placeholder>' > secrets/alertmanager_smtp_password
chmod 0400 secrets/*
```

MongoDB hardened production (recommended): generate `secrets/mongo_*` and `.env.docker.mongo-prod` per `docs/mongodb-production.md`.

## 3) Deploy services

Local-dev stack (not production-hardened Mongo):
```bash
docker compose --env-file .env.docker up -d --build
```

Hardened single-node Mongo (risk-accepted only):
```bash
docker compose -f docker-compose.yml -f docker-compose.mongo-prod.yml \
  --env-file .env.docker --env-file .env.docker.mongo-prod up -d --build
```

HA Mongo topology (production target): use `docker-compose.mongo-replica.yml` for single-host functional validation, or `docker-compose.mongo-member.yml` per machine (see `docs/mongodb-production-runbook.md`).

## 4) HTTPS reverse proxy (public Express only)

Use Caddy or Nginx with a real certificate. Proxy only to Express API.

Example Caddyfile (`docker/caddy/Caddyfile.example`):
- terminates HTTPS
- forwards to `127.0.0.1:4000`
- sets forwarded headers

Keep FastAPI/worker private (no proxy, no public port bindings). Compose already binds API to `127.0.0.1:4000` for host access; internal/worker have no host ports.

## 5) Service-to-service authentication

- Next.js BFF -> Express: `VERTEXA_API_KEY` sent server-side as `x-api-key`/Bearer by BFF (`lib/server/cpmis-api.ts`). Set same key on Vercel and backend.
- Express -> FastAPI: `INTERNAL_SERVICE_KEY` (`Authorization: Bearer ...`) used by internal client; FastAPI requires it for protected internal endpoints.
- Prometheus -> internal metrics: uses `secrets/internal_service_key` (same value).
- Worker -> Mongo/internal coordination: internal key + Mongo creds/env; worker is not public.

## 6) Restart policies / health checks

Compose services use `restart: unless-stopped` and health checks where defined:
- `mongo`: `mongosh`/healthcheck script
- `api`: `GET /api/v1/health/ready`
- `internal`: Python healthcheck (`/ready`)
- `worker`: heartbeat/healthcheck mode
- `frontend`: `/api/auth/session` probe

Verify:
```bash
docker compose --env-file .env.docker ps
curl -fsS http://127.0.0.1:4000/api/v1/health
curl -fsS http://127.0.0.1:4000/api/v1/health/ready
```

## 7) Smoke tests (acceptance)

- Express health/ready return OK.
- Express can reach internal FastAPI (internal job/action endpoints succeed; check logs).
- Worker processes a job reliably (submit a safe job type, observe `queued/running/succeeded` and worker logs/metrics).
- Vercel BFF -> HTTPS Express -> Mongo path works (sign-in, session, document upload/download).

## Notes

- Do not expose MongoDB, FastAPI, worker, Prometheus, Grafana, or Alertmanager publicly.
- Use off-server encrypted backups and restore drills (`docs/backup-recovery.md`, `docs/mongodb-production.md`).
- Large uploads through Vercel BFF are limited by Vercel request body caps; prefer direct backend HTTPS upload or object storage for large files.
