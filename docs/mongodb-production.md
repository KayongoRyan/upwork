# MongoDB Production Hardening (Self-Hosted)

This document describes the hardened MongoDB deployment for CPMIS/Vertexa self-hosting:
`docker-compose.mongo-prod.yml` applied on top of `docker-compose.yml`.

The base Compose stack remains a **local development** stack (`mongo` bound to `127.0.0.1:27017`,
no auth/TLS). Never use the base stack as a production database.

## Security and topology goals

| Goal | Implementation |
| --- | --- |
| Private database network | `mongo` attaches only to `backend-net`; `ports: !reset []` removes the host port. Never publish 27017 to the host or public internet. |
| Access control | `--auth`; SCRAM credentials required. `mongosh ping` is allowed unauthenticated by design; all data commands require authorization. |
| Least-privilege application users | `cpmis_app` (`readWrite` on the 6 CPMIS DBs only), `cpmis_backup` (`backup`/`restore`), `cpmis_monitor` (`clusterMonitor`), `cpmis_root` (bootstrap admin only). |
| TLS | `--tlsMode requireTLS` with CA + server certificate/key PEM. Plaintext TCP connections are rejected. `--tlsAllowConnectionsWithoutCertificates` is set because `--keyFile` otherwise requires client certificates; SCRAM credentials are still mandatory. |
| Replica-set member authentication | `--keyFile` shared identically by all members (staged as `0400` in a `mongodb`-owned tmpfs path by `docker/mongo/mongod-secure.sh`, then privileges dropped to uid 999). |
| Automated backups + tested restore | `backend/scripts/mongo-prod-backup.mjs` (`npm run backup:mongo:prod` / `restore:mongo:prod`), `verify-backup.mjs`, and offsite/encrypted storage. |

## Production topology (required for HA)

**Production HA target:** a **3-member replica set on separate machines / failure domains** with
auth, TLS, keyFile, private networking, automated backups, and monitoring.

This repo provides two hardened overlays:

| Overlay | Use | HA? |
| --- | --- | --- |
| `docker-compose.mongo-replica.yml` | 3-member `cpmis-rs` (`mongo1`,`mongo2`,`mongo3`) with auth/TLS/keyFile, no public ports. **Use for production topology.** | Yes **only when members run on separate machines/failure domains**. If all 3 run on one Docker host it protects against process/container failure but **not host failure**. |
| `docker-compose.mongo-prod.yml` | Single-node `mongo` hardened baseline. | **No.** Temporary controlled deployment only with explicit risk acceptance. |

The single-node overlay is **not fully production-ready for availability**: host/volume/process loss
causes outage until recovery/restore, no automatic failover, and RPO/RTO depend on backups and
host replacement. Use it only for an initial controlled deployment with documented owner sign-off,
verified backups, and tested recovery. Migrate to the 3-member topology for real production.

## Secrets, certificates, and application URIs

Generate local/test secrets inside the `mongo:8.0` image (provides `openssl`):

```powershell
docker run --rm -v "$PWD/secrets:/secrets" `
  -v "$PWD/docker/mongo/generate-secrets.sh:/generate-secrets.sh:ro" `
  mongo:8.0 sh /generate-secrets.sh
node docker/mongo/prod-env.mjs
```

This creates gitignored files in `secrets/`:

- `mongo_keyfile` — shared replica-set internal auth key (756 base64 bytes, `0400`).
- `mongo_ca_pem`, `mongo_server_pem`, `ca.key` — local CA + server cert/key. Default SANs:
  `DNS:mongo,DNS:mongo1,DNS:mongo2,DNS:mongo3,DNS:localhost,IP:127.0.0.1` (override with
  `MONGO_CERT_SANS` for real hostnames).
- `mongo_admin_password`, `mongo_app_password`, `mongo_backup_password`,
  `mongo_monitor_password` — random SCRAM passwords.

`prod-env.mjs` writes `.env.docker.mongo-prod` (gitignored, `0600`) containing:

```text
PROD_MONGODB_URI=mongodb://cpmis_app:<url-encoded-password>@mongo:27017/?replicaSet=cpmis-rs&tls=true&tlsCAFile=/run/secrets/mongo_ca_pem
PROD_INTERNAL_SERVICE_MONGODB_URI=<same>
```

For a real deployment, replace generated files with secrets from your secret manager/KMS and
CA-issued certificates with SANs covering every replica-set hostname. Never commit `secrets/`,
`.env.docker`, `.env.docker.mongo-prod`, or any password/PEM. The overlay intentionally fails
fast if `PROD_MONGODB_URI` is missing so application containers cannot fall back to an
unauthenticated connection string.

## Deploy

```powershell
docker compose -f docker-compose.yml -f docker-compose.mongo-prod.yml `
  --env-file .env.docker --env-file .env.docker.mongo-prod config --quiet
docker compose -f docker-compose.yml -f docker-compose.mongo-prod.yml `
  --env-file .env.docker --env-file .env.docker.mongo-prod up -d mongo mongo-init
```

`mongo-init` runs once in `mongo`'s network namespace (localhost exception) to create the
first admin user, then authenticates to create the least-privilege users and initiate the
replica set. It is idempotent: re-running it authenticates as `cpmis_root` and skips existing
users. Because non-Swarm Compose mounts secrets `0400` root-owned, `mongo-init` runs as
`user: "0:0"` with `read_only: true`, `cap_drop: ["ALL"]`, and `no-new-privileges:true`.

Start the rest of the stack with the same `-f` and `--env-file` flags:

```powershell
docker compose -f docker-compose.yml -f docker-compose.mongo-prod.yml `
  --env-file .env.docker --env-file .env.docker.mongo-prod up -d
```

Application containers receive `mongo_ca_pem` at `/run/secrets/mongo_ca_pem` and connect via
the URIs above with `cpmis_app`. The overlay inherits the base stack's candidate CPU/memory/PID
limits; per Phase 5.3.2 these are **not final production limits** until workload/concurrency
evidence is collected.

## Users and roles

| User | Roles | Purpose |
| --- | --- | --- |
| `cpmis_root` | `root@admin` | Bootstrap/admin only; not used by application containers |
| `cpmis_app` | `readWrite` on `vertexa_admin`, `vertexa_pm`, `vertexa_se`, `vertexa_qs`, `vertexa_cpmis`, `vertexa_internal` | Express API, Next.js BFF, internal service, worker |
| `cpmis_backup` | `backup@admin`, `restore@admin` | `mongodump` / `mongorestore` only |
| `cpmis_monitor` | `clusterMonitor@admin` | Read-only replica-set healthcheck (`docker/mongo/healthcheck.sh`) |

Rotate passwords by updating the corresponding `secrets/mongo_*_password` files, running
`db.updateUser` with `cpmis_root`, and re-running `node docker/mongo/prod-env.mjs` followed
by a restart of app containers.

## Verification

```powershell
# Container status (no 0.0.0.0:27017 / 127.0.0.1:27017 host port)
docker compose -f docker-compose.yml -f docker-compose.mongo-prod.yml `
  --env-file .env.docker --env-file .env.docker.mongo-prod ps
docker compose ... exec -T mongo sh /docker/mongo/healthcheck.sh; echo "exit=$LASTEXITCODE"
```

Expected security checks (verified on the ephemeral `cpmis-mongo-sec-check` stack):

| Check | Result |
| --- | --- |
| Host port published | none (container shows `27017/tcp` only, no host binding) |
| Plaintext TCP connection | rejected (TLS handshake failure) |
| Unauthenticated TLS data read | `Unauthorized` |
| `cpmis_app` readWrite on app DB | succeeds |
| `cpmis_app` `createUser` | `Unauthorized` |
| `cpmis_monitor` `rs.status()` / write | `ok: 1` / `Unauthorized` |
| `cpmis_backup` `mongodump` | succeeds |
| `mongod` runtime user | `mongodb` (uid 999) |

## Backup and restore (hardened overlay)

Because port 27017 is not published, `backend/scripts/mongo-prod-backup.mjs` runs
`mongodump`/`mongorestore` in a short-lived `mongo:8.0` container on `backend-net` with
`secrets/` mounted read-only, using `cpmis_backup` and `--ssl --sslCAFile`. Artifacts use
the `cpmis-backup-v2` layout and are checked by `verify-backup.mjs` before restore.

```powershell
# Backup (MongoDB + uploads)
node backend/scripts/mongo-prod-backup.mjs --out backups/cpmis --retain-days 30
# Verify
node backend/scripts/verify-backup.mjs --from backups/cpmis/<timestamp>
# Dry-run restore
node backend/scripts/mongo-prod-backup.mjs --restore --from backups/cpmis/<timestamp> --dry-run
# Destructive restore (verification is mandatory; confirmation required)
node backend/scripts/mongo-prod-backup.mjs --restore --from backups/cpmis/<timestamp> --drop --confirm RESTORE
```

Override `--project <name>` / `--network <name>` when using a non-default Compose project name
(e.g. an isolated drill stack). Do not use `--skip-uploads` in production unless document bytes
are backed up separately at the same timestamp.

**Tested restore drill (2026-12-26, isolated `cpmis-mongo-sec-check` stack):** backup of all 6
DBs (`cpmis-backup-v2`, 9/9 checksums verified), simulated loss (deleted 2 probe documents),
committed restore script with `--drop --confirm RESTORE`, verified `restoredCount=2`.

Automated backup scheduling on a production host is **not yet configured**: install a
cron / Windows Task Scheduler job that runs the backup command, verifies the artifact, rotates
retention, copies encrypted backups offsite, and alerts on non-zero exit or missing
`BACKUP_COMPLETE.json`. See `docs/backup-recovery.md`.

## 3-member replica set deployment (production)

Use `docker-compose.mongo-member.yml` + `docker-compose.mongo-rs-init.yml` for **one member per
machine** (real HA). Use `docker-compose.mongo-replica.yml` only for single-host functional
validation (not host-failure HA).

1. Provision **three separate machines/failure domains** on a private network; allow MongoDB
   traffic only between them and the application network (firewall/security groups). **Never
   expose 27017 publicly.** Bind MongoDB to a private interface only (`MONGO_BIND_IP`).
2. Issue CA-signed server certificates with SANs for every replica-set hostname (`mongo1/2/3` or
   real DNS names) and distribute the same `mongo_keyfile`, CA, and password secrets to all
   members (secret manager/KMS preferred).
3. Set `MONGO_REPLICA_HOSTS=host1:27017,host2:27017,host3:27017` (client-visible names) and
   generate the app URI:
   ```powershell
   $env:MONGO_REPLICA_HOSTS="host1,host2,host3"
   node docker/mongo/prod-env.mjs
   ```
4. Deploy with:
   ```powershell
   docker compose -f docker-compose.yml -f docker-compose.mongo-replica.yml \
     --env-file .env.docker --env-file .env.docker.mongo-prod up -d
   ```
   (For separate machines, deploy one member per machine using the same overlay/config and real
   DNS/host networking; keep the same RS name/keyfile/certs and member hostnames.)
5. Verify: `rs.status()` shows 3 healthy members (1 PRIMARY, 2 SECONDARY); run an application
   write/read smoke test; test failover by stopping the primary and confirming election +
   reconnect.
6. Use majority write/read concern for critical paths where appropriate and configure backups
   (prefer secondary/oplog/PITR-capable managed workflow).

## Monitoring and alerting

- Prometheus rules: `docker/prometheus/rules/cpmis-mongo-alerts.yml` (exporter down, `mongodb_up`, RS member health).
- Optional exporter overlay: `docker-compose.mongo-monitoring.yml` (Percona `mongodb_exporter`, TLS/auth via `PROD_MONGODB_URI`; bind localhost only). Validate exporter flags/image in your environment before relying on alerts.
- Also monitor host disk, Docker volume usage, backup job exit code / `backup-last-result.json` freshness, and `BACKUP_COMPLETE.json` presence.

## Automated backups (required)

Use `node backend/scripts/mongo-prod-backup.mjs --out <dir> --retain-days 30 --retain-count 60`.
Schedule with host cron/Task Scheduler (examples: `docker/mongo/backup-schedule.cron.example`,
`docker/mongo/backup-schedule.windows-task.example.ps1`). Copy encrypted backups offsite and
alert on failures/missing recent `BACKUP_COMPLETE.json`. Run restore drills regularly
(`docs/backup-recovery.md`).

## Production readiness checklist

- [ ] 3-member replica set deployed on separate machines/failure domains (`docker-compose.mongo-replica.yml` topology), or single-node risk acceptance explicitly signed.
- [ ] Private network only; no public/host 27017 binding.
- [ ] Secrets from KMS/secret manager; CA-issued TLS certs with correct SANs; rotation plan.
- [ ] `--auth`, `--keyFile`, `--tlsMode requireTLS` active; least-privilege users verified.
- [ ] Scheduled automated backups, offsite encrypted copy, and periodic tested restore drills.
- [ ] Monitoring/alerting on replica-set/exporter health, backup failures, and disk usage.
- [ ] Application URI uses `cpmis_app` + TLS + CA; no MongoDB credentials in client bundles.
- [ ] Failover drill passed (primary step-down/stop) for 3-member deployment.
- [ ] Workload/concurrency evidence collected before declaring final CPU/memory/PID limits.
