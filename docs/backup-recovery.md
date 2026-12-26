# Backup and Recovery Procedures

This document defines operational backup and recovery procedures for CPMIS/Vertexa.

## Scope

Back up and restore all persistent system state together (same backup window/timestamp):

| Component | Location | Notes |
| --- | --- | --- |
| Admin portal DB | `MONGODB_DB_ADMIN` (default `vertexa_admin`) | Projects, users, employees, documents, activity logs, work comments, settings, monthly activity, credentials, sessions, OTP challenges, login rate limits, file metadata (`files`), schema `meta` |
| PM portal DB | `MONGODB_DB_PM` (default `vertexa_pm`) | Tasks, calendar events, progress marks, cost reports, notifications, sessions |
| SE portal DB | `MONGODB_DB_SE` (default `vertexa_se`) | Engineer reports, notifications, sessions |
| QS portal DB | `MONGODB_DB_QS` (default `vertexa_qs`) | BOQ, notifications, sessions |
| Legacy Express DB | `MONGODB_DB` (default `vertexa_cpmis`) | Legacy Express `inquiries` and `notifications` collections used by `backend/src/db.js` |
| Internal service DB | `INTERNAL_SERVICE_MONGODB_DB` (default `vertexa_internal`) | Internal jobs/worker coordination state |
| Document/object storage | `STORAGE_LOCAL_DIR` (default `data/uploads`) when `STORAGE_DRIVER=local` | **Required**. MongoDB stores metadata/keys; file bytes live here. Back up together with MongoDB |
| Environment/config secrets | `.env` / secret manager | Do **not** commit secrets. Back up via secure secret management |

**MongoDB backup alone is not sufficient.** Document metadata and file contents must be recovered together.

## Recovery Objectives

Set and review with operations/product owners:

- **RPO (Recovery Point Objective)**: max acceptable data loss. Recommended: <= 15 min for production (replica set + PITR/oplog) or <= 24h for daily backups.
- **RTO (Recovery Time Objective)**: max acceptable downtime. Recommended: <= 1 hour in a prepared environment (depends on size).

Document actual agreed RPO/RTO in the deployment runbook and verify during drills.

## Prerequisites

- MongoDB Database Tools installed: `mongodump`, `mongorestore`.
- Access to `MONGODB_URI` and target DB names.
- Access to uploads storage (`STORAGE_LOCAL_DIR` / `uploads_data` volume).
- Secure backup destination (encrypted at rest/in transit, restricted access, offsite copy).
- Maintenance window or write-quiesce plan for consistent standalone backups.

## Environment Variables

```env
MONGODB_URI=mongodb://127.0.0.1:27017
MONGODB_DB_ADMIN=vertexa_admin
MONGODB_DB_PM=vertexa_pm
MONGODB_DB_SE=vertexa_se
MONGODB_DB_QS=vertexa_qs
MONGODB_DB=vertexa_cpmis
INTERNAL_SERVICE_MONGODB_DB=vertexa_internal
STORAGE_DRIVER=local
STORAGE_LOCAL_DIR=data/uploads
# Optional backup automation
# BACKUP_REPORT_WEBHOOK_URL=https://... (failure/success JSON POST)
```

## Backup Procedure (MongoDB + uploads)

The backup script creates a timestamped backup directory containing:
- MongoDB dumps for all configured DBs (including `vertexa_internal`)
- `uploads/` copy (when present)
- `backup-manifest.json` (schema `cpmis-backup-v2`, redacted URI, DB list, uploads info)
- `checksums.sha256` (SHA-256 for every backup file; complete coverage is required)
- `BACKUP_COMPLETE.json` **written only after all dumps/copies/checksums succeed**

### Manual / automated command

```powershell
# Dry run (no changes)
node backend/scripts/backup-mongo.mjs --dry-run

# Real backup (MongoDB + uploads)
node backend/scripts/backup-mongo.mjs --out backups/cpmis

# Optional retention (safe deletion of old backup sets with completion markers)
node backend/scripts/backup-mongo.mjs --out backups/cpmis --retain-days 30 --retain-count 30

# Skip uploads only if you intentionally back them up separately (not recommended)
node backend/scripts/backup-mongo.mjs --out backups/cpmis --no-uploads
```

### Hardened MongoDB overlay (`docker-compose.mongo-prod.yml`)

When MongoDB runs with the production overlay (auth + TLS, no published host port), use
`backend/scripts/mongo-prod-backup.mjs` instead of `backup-mongo.mjs`. It runs
`mongodump`/`mongorestore` in a short-lived `mongo:8.0` container on `backend-net`, using the
`cpmis_backup` account, `--ssl --sslCAFile /run/secrets/mongo_ca_pem`, and `secrets/` mounted
read-only. Artifacts use the same `cpmis-backup-v2` layout and are verified with
`backend/scripts/verify-backup.mjs`.

```powershell
# Backup (MongoDB + uploads)
node backend/scripts/mongo-prod-backup.mjs --out backups/cpmis --retain-days 30
# Verify
node backend/scripts/verify-backup.mjs --from backups/cpmis/<timestamp>
# Dry-run restore
node backend/scripts/mongo-prod-backup.mjs --restore --from backups/cpmis/<timestamp> --dry-run
# Destructive restore (verification mandatory; explicit confirmation required)
node backend/scripts/mongo-prod-backup.mjs --restore --from backups/cpmis/<timestamp> --drop --confirm RESTORE
```

Pass `--project <name>` or `--network <name>` when the Compose project/network differs from
`cpmis` / `cpmis_backend-net`. See `docs/mongodb-production.md` for secret setup, single-node
risk acceptance, and the 3-member replica-set upgrade path.

### Recommended schedule

| Environment | Frequency | Retention | Notes |
| --- | --- | --- | --- |
| Production | Daily full + optional hourly/PITR | 30 daily, 12 monthly (or compliance) | Prefer managed backup/replica-set PITR; still keep app-level restore drill |
| Staging | Daily | 7-14 days | Before deployments/migrations |
| Development | As needed | Short | Before risky schema/data work |

### Automated execution and failure reporting

- Schedule with OS scheduler (Windows Task Scheduler / cron) using the same command.
- Exit code is non-zero on failure.
- The script writes `backup-last-result.json` in the backup base directory (redacted, no secrets).
- Optional webhook reporting: set `BACKUP_REPORT_WEBHOOK_URL` (or pass `--report-webhook <url>`). The script POSTs a JSON status payload (ok/error, timestamp, redacted target, DB list).
- Monitor scheduler/job logs and alert on non-zero exit / missing recent `BACKUP_COMPLETE.json`.

Example (Windows Task Scheduler action):
- Program: `node`
- Args: `backend/scripts/backup-mongo.mjs --out backups/cpmis --retain-days 30`
- Start in: `C:\dev\upwork`

Example (cron):
```bash
cd /srv/cpmis && /usr/bin/node backend/scripts/backup-mongo.mjs --out /srv/cpmis/backups/cpmis --retain-days 30 >> /var/log/cpmis-backup.log 2>&1
```

## Backup Verification

Run verification after every backup (and in scheduled automation):

```powershell
node backend/scripts/verify-backup.mjs --from backups/cpmis/<timestamp>
```

Verification checks:
- `BACKUP_COMPLETE.json` exists, records `ok: true`, and has valid timestamps and file references.
- `backup-manifest.json` is valid for the supported schema (`cpmis-backup-v2`): timestamps, unique safe database names, `outDir`, and uploads flags.
- Manifest and completion marker agree on `outDir`, database list, and uploads flags.
- Expected DB dump directories exist.
- `uploads/` exists exactly when the manifest records copied uploads; an unrecorded `uploads/` directory fails verification.
- `checksums.sha256` entries are unique, stay inside the backup directory, target regular files, and match SHA-256.
- **Complete coverage:** every file in the backup except `checksums.sha256` and `BACKUP_COMPLETE.json` must be listed in `checksums.sha256`. Unlisted files fail verification.

A backup without a valid and consistent completion marker/manifest, complete checksum coverage, and passing SHA-256 verification is **not trusted** for restore. `restore-mongo.mjs` runs this same verification automatically and refuses to restore (including `--dry-run`) when it fails.

## Object Storage Backup

### Local driver (`STORAGE_DRIVER=local`)

Files are stored under `STORAGE_LOCAL_DIR` (default `data/uploads`). In Docker, this is the `uploads_data` volume mounted at `/app/data/uploads`.

The backup script copies uploads into the backup set (`uploads/`). For very large volumes, use a filesystem snapshot/`robocopy`/storage-native backup, but keep the same timestamp and record the artifact in the manifest.

### S3/cloud driver (future)

- Enable bucket versioning + encryption + lifecycle policies.
- Use cross-region replication or backup vault per RPO/RTO.
- Back up bucket configuration/IAM/policies as IaC.
- Ensure MongoDB metadata backup and object backup are point-in-time aligned.

## Restore Procedure (MongoDB + uploads)

### Before restore

1. Declare incident/maintenance window. Stop writes (stop API/frontend/worker or put in maintenance mode).
2. Identify target backup timestamp and **verify it first**.
3. Confirm target environment and DB names. **Never restore into the wrong environment.**
4. Take a safety backup/snapshot of current state before destructive restore.
5. Ensure schema/code compatibility.

### Verify backup before restore

```powershell
node backend/scripts/verify-backup.mjs --from backups/cpmis/<timestamp>
```

### Restore command

```powershell
# Dry run
node backend/scripts/restore-mongo.mjs --from backups/cpmis/<timestamp> --dry-run

# Destructive restore (requires explicit confirmation)
node backend/scripts/restore-mongo.mjs --from backups/cpmis/<timestamp> --drop --confirm RESTORE
```

The restore script verifies the backup before any restore operation, including `--dry-run`: it requires a valid `BACKUP_COMPLETE.json` and `backup-manifest.json`, all DB dump directories, `uploads/` when the manifest records it, matching `checksums.sha256` entries, and complete checksum coverage of every backup file. If verification fails it exits non-zero and performs no restore; there is no bypass flag. It then restores all DBs from the manifest and restores `uploads/` to `STORAGE_LOCAL_DIR` (unless `--skip-uploads`).

### Docker/volume notes

- For Docker deployments, restore MongoDB against the Mongo service (use the correct `MONGODB_URI` / compose network context).
- Restore uploads into the `uploads_data` volume mount (`/app/data/uploads`) or restore the volume from a filesystem snapshot taken at the same time.
- Restart services after restore: `docker compose --env-file .env.docker restart api internal worker frontend`.

## Restore Drill (required)

Perform at least quarterly in staging and before production go-live.

### Isolated test-environment drill

1. **Prepare isolated environment** (never production): a separate MongoDB instance/replica set and a separate uploads directory/volume.
2. **Seed/identify source backup**: take a fresh backup from staging (or sanitized prod copy) using `backup-mongo.mjs` (or `mongo-prod-backup.mjs` for the hardened overlay).
3. **Verify backup**: `node backend/scripts/verify-backup.mjs --from <backup>`.
4. **Restore into isolated target**:
   - Point `MONGODB_URI` to isolated MongoDB.
   - Point `STORAGE_LOCAL_DIR` to an empty isolated uploads directory.
   - Run `node backend/scripts/restore-mongo.mjs --from <backup> --drop --confirm RESTORE` (or `node backend/scripts/mongo-prod-backup.mjs --restore --from <backup> --drop --confirm RESTORE --network <isolated-network>` for the hardened overlay).
5. **Start app against isolated target** (separate ports/env). Do not point to production.
6. **Run verification checklist** (below) and record results (timestamp, backup ID, operator, pass/fail, RPO/RTO observed).
7. **Clean up** isolated environment.

## Schema Migration / Version Compatibility

- CPMIS stores schema version in `vertexa_admin.meta` document `_id: "schema"`.
- Current schema version is defined by `CURRENT_SCHEMA_VERSION` in `lib/server/portal-store.ts`.
- On startup, `runMigrations()` applies pending migrations and updates schema version.
- Restore rules:
  - **Preferred**: restore DB backup to same app version it was taken from, then deploy newer app version and let migrations run.
  - **Supported**: restore older backup to newer app only if migrations are backward-compatible and tested.
  - **Avoid**: restoring newer-schema backup into older app version.

## Restore Verification Checklist

After restore, verify before reopening traffic:

- [ ] Backup verification command passed for the restored artifact.
- [ ] App starts cleanly; `/api/v1/health` returns liveness and `/api/v1/health/ready` returns ready (MongoDB connected).
- [ ] All expected DBs present (`vertexa_admin`, `vertexa_pm`, `vertexa_se`, `vertexa_qs`, `vertexa_cpmis`, `vertexa_internal`) with sanity checks.
- [ ] `vertexa_admin.meta` contains expected `schema` version.
- [ ] Admin/PM/SE/QS sign-in works for known accounts.
- [ ] Project/document/task/report records load in affected portals.
- [ ] Document download works for representative files (metadata + file bytes from uploads).
- [ ] Recent records around backup timestamp are present (within RPO).
- [ ] No unexpected validation/migration errors in logs.
- [ ] Write smoke test: create/update/delete a non-critical record in staging or controlled prod check.

## Incident Recovery Runbook

1. **Detect**: monitor health checks, DB connectivity, error logs (`persistence-failed`, Mongo errors), and user reports.
2. **Assess**: classify outage (app, DB, storage, network, corruption, accidental deletion, security incident).
3. **Contain**: stop writes, disable affected routes if needed, preserve evidence/logs/snapshots.
4. **Communicate**: notify stakeholders with impact, ETA, and next update time.
5. **Recover**: restore latest known good backup set (MongoDB + uploads + secrets/config as needed) into the correct environment.
6. **Verify**: run restore verification checklist.
7. **Reopen**: gradually restore traffic; monitor errors, latency, and data integrity.
8. **Postmortem**: document root cause, data loss window, RPO/RTO achieved, corrective actions.

## Operational Checks

- Test backup restore quarterly in staging (minimum) and record drill results.
- Monitor backup job success/failure (exit code, `backup-last-result.json`, webhook) and alert on failure.
- Verify backup artifact integrity/checksums (`verify-backup.mjs`).
- Review retention, encryption, and access controls.
- Update this document when DB names, storage drivers, schema strategy, or deployment topology change.
