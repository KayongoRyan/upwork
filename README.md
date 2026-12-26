# CPMIS

Frontend-only Construction Project Management Information System for Vertexa Group.

Each portal owns a MongoDB database, so its records survive a restart and are stored
alongside the work that portal does. The ports share one Node process; the data does
not live in that process. On first boot each database is seeded from the sample
workspace, and later changes persist.

The preview clock is 6 Nov 2026. Money is RWF. Each portal requires email + password sign-in. Sessions are per portal (signing into one portal does not sign into another). Each portal also has a sign-up flow: users scan the portal QR code from the admin dashboard, submit their name, phone, email, and password, verify their email with an OTP, and are signed into that portal after verification. Sign-in is email+password; OTP is used for signup verification and password reset. Portal menus include sign-out and delete-account actions.

### Demo credentials

Seeded accounts use a password based on role (override with `DEMO_PASSWORD_*` in `.env`):

| Role | Demo password | Example account |
| --- | --- | --- |
| Administrator | `AdminDemo2026!` | amina.uwase@cpmis.demo |
| Project manager | `PmDemo2026!` | sarah.mukamana@cpmis.demo |
| Site engineer | `SeDemo2026!` | lydia.mukeshimana@cpmis.demo |
| Quantity surveyor | `QsDemo2026!` | david.nshimiyimana@cpmis.demo |

All seeded users in `lib/mock-data/seed.ts` can sign in with their role password.

### Self-signup (QR + OTP)

The Administrator portal includes a **QR Code** page in the navigation bar with a QR for each portal (Administrator, Project Manager, Site Engineer, Quantity Surveyor). Scanning a QR opens that portal's sign-up page where the user enters first/last name, phone number, email, and password. A 6-digit OTP is emailed to the user; after verification the account is created as active for that portal role and the user is signed in.

Signup/login forms include a no-JS form-post fallback (for resilience when client hydration fails). The OTP screen shows an expiry countdown; **Resend code** is available after the countdown expires and issues a new OTP. Password reset uses the same OTP email flow and sends a confirmation email after the password changes.

Configure email delivery in `.env`. App-owned SMTP is preferred when configured; Supabase Auth email remains a supported fallback:

```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_USER=you@gmail.com
SMTP_PASS=your-google-app-password
SMTP_FROM=you@gmail.com
SMTP_FROM_NAME=Vertexa Group
# Optional: smtp | supabase | demo. Auto-detected when unset.
OTP_EMAIL_PROVIDER=
```

For Gmail, create a Google **App Password** (2-Step Verification required) and use it as `SMTP_PASS`; the normal account password will not work.

To use Supabase Auth email instead:

```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_ANON_KEY=...
# or, for newer projects:
# SUPABASE_PUBLISHABLE_KEY=...
SUPABASE_EMAIL_OTP_TIMEOUT_MS=10000
```

Then, in the Supabase dashboard, enable the **Email** auth provider and add `{{ .Token }}` to **both** the **Magic Link** and **Confirm signup** email templates. Without `{{ .Token }}`, Supabase sends only a confirmation link and the user has no code to enter. Set the email OTP expiry to **600 seconds** if you want Supabase and the app to use the same 10-minute window.

The app enforces its own 10-minute challenge expiry and 60-second resend throttle. `OTP_DEMO_FALLBACK=true` shows a demo code only in development when delivery fails or is not configured; it is forced off in production. Password reset uses the same email provider and sends a confirmation email after the password changes.

## Run with Docker (Compose)

This runs the full local stack as containers (no app redesign): `frontend` (standard Next.js server on one origin), `api` (Express), `internal` (FastAPI), `worker` (Python worker, same image as `internal`), `mongo` (single-node replica set), `prometheus` (metrics scraper, localhost UI only), `grafana` (provisioned dashboards, localhost UI only), and `alertmanager` (Prometheus alert routing/notifications, localhost UI only).

### Prerequisites
- Docker Desktop / Docker Engine with Docker Compose v2 (`docker compose`)
- A local `.env.docker` file (do not commit secrets)
- Local secret files under `secrets/` (do not commit secrets): Prometheus scrape key, Grafana admin password, and Alertmanager SMTP password placeholder/file

### Environment setup
Create your local Docker env file from the example:

```powershell
Copy-Item .env.docker.example .env.docker
```

Edit `.env.docker` as needed. For local Docker, keep `NODE_ENV=development` (default in the example) so production-only startup validation is not accidentally activated. The example uses safe development placeholders (including shared `VERTEXA_API_KEY` / `INTERNAL_SERVICE_KEY`) and Docker service hostnames (`mongo`, `api`, `internal`).

Create the local Prometheus metrics-scrape secret (must match `INTERNAL_SERVICE_KEY` in `.env.docker`):

```powershell
New-Item -ItemType Directory -Force -Path secrets | Out-Null
Set-Content -Path secrets/internal_service_key `
  -Value 'dev-internal-service-key' `
  -Encoding ascii -NoNewline
```

The value must exactly match `INTERNAL_SERVICE_KEY` in `.env.docker`. Use `-Encoding ascii -NoNewline` on Windows PowerShell to avoid UTF-16/BOM/newline issues that can break scrape auth.

Create the local Grafana admin password secret:

```powershell
Set-Content -Path secrets/grafana_admin_password `
  -Value '<strong-local-password>' `
  -Encoding ascii -NoNewline
```

Create the local Alertmanager SMTP password secret (placeholder until real SMTP is configured; do not commit real credentials):

```powershell
Set-Content -Path secrets/alertmanager_smtp_password `
  -Value 'replace-with-smtp-password' `
  -Encoding ascii -NoNewline
```

`secrets/` is gitignored. Docker Compose/Prometheus/Grafana/Alertmanager will fail if required secret files are missing.

Note: Grafana reads the admin password secret when initializing its database. If Grafana already has a persistent `grafana_data` volume/database, changing `secrets/grafana_admin_password` alone will not reset the existing admin password. See [`docs/metrics.md`](docs/metrics.md) for the safe password-reset procedure (does not delete MongoDB/upload/Prometheus data).

### Build and start
```bash
docker compose --env-file .env.docker up --build -d
```

### Check status and logs
```bash
docker compose --env-file .env.docker ps
docker compose --env-file .env.docker logs -f
docker compose --env-file .env.docker logs -f api
```

### Stop (normal shutdown)
```bash
docker compose --env-file .env.docker down
```

**Warning:** do **not** use `docker compose down -v` as a normal shutdown command. `-v` deletes named volumes, including MongoDB data and uploaded files.

### Restart an individual service
```bash
docker compose --env-file .env.docker restart api
docker compose --env-file .env.docker restart worker
```

### Access the portals (local)
All portals share one Next.js origin and are routed by pathname:
- Administrator: http://localhost:3000/admin
- Project manager: http://localhost:3000/pm
- Site engineer: http://localhost:3000/se
- Quantity surveyor: http://localhost:3000/qs
- Vertexa Group: http://localhost:3000/vertexa

The frontend BFF reaches Express via `CPMIS_API_URL=http://api:4000` on the Docker network. The Express API is published to localhost only for debugging (`127.0.0.1:4000`), MongoDB is bound to localhost only (`127.0.0.1:27017`), and the Python FastAPI internal service is not published to the host.

Prometheus UI (localhost only): http://localhost:9090 (targets: http://localhost:9090/targets). Prometheus runs on the private `backend-net` and scrapes API/internal/worker metrics; it is not exposed publicly.

Alertmanager UI (localhost only): http://localhost:9093. Alertmanager receives Prometheus alerts on `backend-net` and uses `docker/alertmanager/alertmanager.yml` (SMTP placeholder until configured; password from `secrets/alertmanager_smtp_password`).

Grafana UI (localhost only): http://localhost:3005 (admin login required; password from `secrets/grafana_admin_password`). Dashboards are provisioned automatically from `docker/grafana/`.

### Persistent volumes
- `mongo_data` / `mongo_config`: MongoDB replica-set data/config (persists across container restarts/recreates).
- `uploads_data`: local document uploads mounted at `/app/data/uploads` (persists across API/frontend container recreation).
- `prometheus_data`: Prometheus TSDB data (persists across Prometheus container restarts/recreates).
- `grafana_data`: Grafana state (persists across Grafana container restarts/recreates; dashboards are also provisioned from repo files).
- `alertmanager_data`: Alertmanager state (silences/notification state; persists across container restarts/recreates).

### Reset local MongoDB data (destructive)
This deletes local Docker MongoDB data (all portal DBs and internal DB state) and uploaded-file volume data if you remove volumes.

```bash
docker compose --env-file .env.docker down -v
```

Only use `-v` when you intentionally want a clean local reset.

## Observability (Phase 5.1)

### Structured logs

- Node (Express) and Python (FastAPI/worker) emit machine-readable JSON logs to stdout/stderr.
- Common fields: `ts` (UTC ISO-8601), `level`, `service`, `env`, `event`.
- Request logs include `requestId`, method/path (sanitized), status, and `durationMs`.
- Job logs include `jobId`, `jobType`, `workerId`, `attempt`, `fencingToken`, status/failure reason, and retry decision where applicable.
- Sensitive values are redacted (passwords/OTP codes/tokens/cookies/Authorization/API keys/DB credentials). MongoDB URIs are credential-scrubbed and query params like `token`/`secret` are redacted.

### Request tracing

- Every Express request gets a request ID (`X-Request-Id`). A valid incoming `X-Request-Id` is accepted; invalid/too-long values are ignored and a UUID is generated.
- The same request ID is returned in the response header and included in API logs.
- Express propagates `X-Request-Id` to the internal FastAPI service for job/control calls.

### Job tracing

- Inspect job lifecycle in logs by `jobId` (creation/claim/start/heartbeat issues/completion/failure/retry).
- Worker logs include `jobId`, `jobType`, `workerId`, `attempt`, `fencingToken`, `durationMs`, final status, error code/message (safe), and `retryDecision`.
- Job payloads/results are not logged raw; only safe metadata is emitted.

### Health and readiness

- Express: `GET /api/v1/health` (process liveness only), `GET /api/v1/health/ready` (readiness; checks MongoDB, returns 503 when unavailable).
- FastAPI: `GET /health` (process liveness only), `GET /ready` (readiness; checks MongoDB + internal job/coordination readiness, returns 503 when not ready).
- Worker: Docker healthcheck uses a heartbeat file (`INTERNAL_WORKER_HEALTH_FILE`) and marks the container unhealthy when heartbeats become stale. The worker refreshes this file during active processing (on successful job heartbeats), so long-running jobs stay healthy; a stuck/unresponsive worker that stops heartbeating becomes unhealthy.
- Health responses do not expose secrets or raw infrastructure credentials.

### Investigating failures

```bash
# service logs
docker compose --env-file .env.docker logs -f api
docker compose --env-file .env.docker logs -f internal
docker compose --env-file .env.docker logs -f worker

# find a request across services (replace ID)
docker compose --env-file .env.docker logs api internal worker | grep "req-or-uuid-here"

# find a job lifecycle
docker compose --env-file .env.docker logs api internal worker | grep "job_<id>"
```

For failed jobs, check the API create/dispatch log, the internal service job state/logs, then the worker `job.started`/`job.failed`/`job.completed` entries for the same `jobId`.

## Metrics (Phase 5.2)

Prometheus-format application metrics are implemented (bounded labels only; no user IDs/request IDs/job IDs/emails/raw paths/secrets in labels).

- **Express API**: `GET /metrics` (private, not under `/api/v1`, not exposed via frontend). Requires `X-Internal-Service-Key` or `Authorization: Bearer <INTERNAL_SERVICE_KEY>`; returns `503` when `INTERNAL_SERVICE_KEY` is not explicitly configured, `401` when missing/invalid.
- **FastAPI internal service**: `GET /metrics` (private). Same auth behavior (fails closed when key not configured).
- **Worker**: private Prometheus listener on `INTERNAL_WORKER_METRICS_PORT` (default `4020`), backend-network only in Docker (no business API).
- **Prometheus (Docker Compose)**: scrapes `api:4000/metrics`, `internal:4010/metrics`, `worker:4020/metrics` every 15s (`docker/prometheus/prometheus.yml`). UI is localhost-only (`127.0.0.1:9090`).

See [`docs/metrics.md`](docs/metrics.md) for the metric catalog, auth/secret setup, PromQL examples, and troubleshooting.
See [`docs/container-security.md`](docs/container-security.md) for Docker container hardening (non-root users, read-only roots, caps, writable mounts, and verification).

## Run (local Node.js dev)

Start MongoDB first (the repository ships a local database that keeps its files in
`.mongo-data/`):

```bash
npm install
npm run mongo:local
```

Then, in another terminal:

```bash
npm run dev
```

The portals use `MONGODB_URI` (default `mongodb://127.0.0.1:27017`). If the database
is not reachable the preview still runs from in-memory state and logs a warning; start
MongoDB and restart the app to persist again.

### Per-portal databases

| Portal | Database (default) | Owns |
| --- | --- | --- |
| Administrator | `vertexa_admin` | projects, users, employees, documents, activity logs, work comments, settings, monthly activity |
| Project manager | `vertexa_pm` | tasks, calendar events, progress marks, cost reports |
| Site engineer | `vertexa_se` | engineer reports |
| Quantity surveyor | `vertexa_qs` | bill of quantities |

Notifications are split by recipient and stored in the recipient portal's database.

### Workspace consistency

Workspace writes use a shared MongoDB revision (`admin.meta` doc `workspace_revision`) with atomic compare-and-set (CAS) to prevent stale writers from committing. Conflicting writes are rejected/retried once against freshly loaded state. Cross-database workspace writes run in MongoDB transactions; in production, transactions are required (use a replica-set/transaction-capable MongoDB deployment). In development, a standalone MongoDB may fall back to non-transactional writes when transactions are unsupported. Record sync writes only changed/new/moved records (unchanged records are skipped).

Override the names with `MONGODB_DB_ADMIN`, `MONGODB_DB_PM`, `MONGODB_DB_SE`, and
`MONGODB_DB_QS` (see `.env.example`). Each portal reads and writes through
`/api/portal/<portal>/state` and `/api/portal/<portal>/actions`; the action endpoint
only accepts actions owned by that portal. The databases are seeded once from
`lib/mock-data/seed.ts`, so deleting a database resets that portal's sample records.

### Backend API (Express + MongoDB)

The API lives in [`backend/`](backend/README.md). It is separate from the Next.js app and stores Vertexa inquiries in MongoDB.

```bash
npm install
copy backend\env.example backend\.env
npm run dev:backend
```

Backend packages (`express`, `mongodb`, etc.) are declared in the **root** `package.json` — do not run `npm install` inside `backend/` unless you have plenty of disk space.

The API runs at http://localhost:4000 and owns Vertexa inquiries: both form types post to this app's `/api/vertexa/inquiries` route, which validates the submission, forwards it as JSON to `POST /api/v1/inquiries`, and redirects back with `?saved=1` or `?error=<code>` (including `rate_limited`). Set `VERTEXA_API_URL` to use another host (see `.env.example`). Development defaults to `http://localhost:4000`; if nothing is listening there the inquiry is kept in memory so the site still works, and production never silently stores a second copy.

Admin API routes (inquiry ops and notifications) require a shared key: set `VERTEXA_API_KEY` in both `.env` (Next BFF → Express) and `backend/.env` (Express). Development defaults to `dev-vertexa-api-key` when unset. Express sets `X-Request-Id` on responses and logs each request with its id; public `POST /api/v1/inquiries` is rate-limited per IP.

The same API URL drives the CPMIS inbox read-through. `GET /api/vertexa/notifications` maps MongoDB notices to CPMIS `AppNotification` records and is loaded in the root layout, so the administrator and project-manager inboxes render public-site inquiries on the first response. The provider then polls that route every 10 seconds for new notices. `PATCH /api/vertexa/notifications` writes mark-read changes back to `PATCH /api/v1/notifications/:id/read`. Public inquiries are routed to an active project manager resolved from the live CPMIS roster (never a hardcoded preview id); if none exists, only the administrator notice is created and the lead is left for triage. Mongo notices are merged ahead of the demo notices and labelled **Vertexa site**; the administrator inbox has a matching portal filter. If the API is unavailable, the demo workspace still renders its own notices.

- Administrator: http://localhost:3000/admin
- Project manager: http://localhost:3000/pm
- Site engineer: http://localhost:3000/se
- Quantity surveyor: http://localhost:3000/qs
- Vertexa Group: http://localhost:3000/vertexa

All portals share one origin; `proxy.ts` resolves the active portal from the pathname.

### Hosting the frontend on Vercel (BFF)
The Next.js app is Vercel-compatible (no custom server). Host the Express API independently over HTTPS and set `CPMIS_API_URL` and `VERTEXA_API_URL` to that public HTTPS origin in Vercel's environment variables. Production startup fails if the API URL is missing or uses plain HTTP (the local Docker stack sets `CPMIS_ALLOW_INSECURE_API_URL=true` for its private `api:4000` network only).

All authentication and file upload requests stay on the Vercel origin (`/api/**`) and are forwarded server-side by `lib/server/cpmis-api.ts`, which preserves session cookies, `Set-Cookie`, CSRF headers, forwarded host/proto/IP, and multipart bodies. Keep `MONGODB_URI`, `INTERNAL_SERVICE_KEY`, and `VERTEXA_API_KEY` in server-side environment variables only — never `NEXT_PUBLIC_*`. Set `CORS_ORIGINS` on Express to the exact HTTPS Vercel origin. Vercel's serverless function body limit is 4.5 MB, so uploads above that size require a direct-to-object-storage flow (Express currently allows 25 MB).

## Administrator

Portfolio dashboard, projects, document register, users, employees, reports, tasks, activity logs, notifications, and organization settings. Creating a project, user, employee, or document writes to the administrator database, so the other portals see it on their next load.

## Project manager

Dashboard for Sarah’s projects. Today, Daily, Weekly, and Monthly filter the task board. Saved progress from the Progress page is drawn on the dashboard chart. Add event asks for a calendar date, then a name and whether it is a meeting or another event. Save marks that day.

Schedule opens the programme for the project picked in the dropdown. Month, Week, Daily, and Hourly change the scale. Daily and Hourly scroll to 6 Nov 2026.

Tasks can be assigned. Engineer reports can be opened, approved, or rejected. Cost reports can be edited, saved, submitted to the administrator, or saved as a PDF of the figures on the form. A statement the quantity surveyor sends shows up here first.

## Site engineer

Today’s site for Lydia on KGL-CGT-25. File today’s report opens the shift for 6 Nov 2026: progress, what happened, issues, and up to four photos. Filing it puts the report in history and notifies the project manager. Rejected reports can be resubmitted from history. Assigned tasks take a progress update.

## Quantity surveyor

Bill of quantities, measured expenditure, and the financial statement for KGL-CGT-25. Send that statement to the project manager. Notices on that project show here. The project manager submits the cost report to the administrator.

## Backup and recovery

Operational backup/restore procedures are documented in [`docs/backup-recovery.md`](docs/backup-recovery.md).

- MongoDB: back up all CPMIS databases (`MONGODB_DB_ADMIN`, `MONGODB_DB_PM`, `MONGODB_DB_SE`, `MONGODB_DB_QS`), the legacy Express DB (`MONGODB_DB`), and the internal service DB (`INTERNAL_SERVICE_MONGODB_DB`).
- Object storage (Finding 4, deployment decision): **Option 1 (current controlled deployment)** — keep uploads on the backend VPS using a persistent Docker volume (`uploads_data` / `STORAGE_LOCAL_DIR`), proxied through the BFF. Do **not** treat Vercel serverless filesystem as durable document storage. Back up `STORAGE_LOCAL_DIR` together with MongoDB backups and keep off-server encrypted copies. Move to S3-compatible object storage before horizontal scaling / multi-instance upload writes.
- Scripts (local/dev stack with published MongoDB port):

```bash
# Dry-run backup
npm run backup:mongo -- --dry-run

# Backup
npm run backup:mongo -- --out backups/mongo

# Verify backup artifact (restore also runs this automatically)
node backend/scripts/verify-backup.mjs --from backups/mongo/<timestamp>

# Dry-run restore
npm run restore:mongo -- --from backups/mongo/<timestamp> --dry-run

# Destructive restore (requires explicit confirmation)
npm run restore:mongo -- --from backups/mongo/<timestamp> --drop --confirm RESTORE
```

For hardened MongoDB deployments (`docker-compose.mongo-prod.yml` single-node risk-accepted, or `docker-compose.mongo-replica.yml` 3-member HA topology), use the network-scoped scripts: `npm run backup:mongo:prod -- --out backups/cpmis` and `npm run restore:mongo:prod -- --from backups/cpmis/<timestamp> --drop --confirm RESTORE`. See [`docs/mongodb-production.md`](docs/mongodb-production.md).

Restore refuses to run (including `--dry-run`) unless the backup passes verification: a valid and consistent manifest/completion marker, all dump directories, recorded uploads, matching SHA-256 checksums, and complete checksum coverage of every backup file. Always verify restores with `/api/v1/health`, auth smoke tests, and document download checks before reopening traffic.
