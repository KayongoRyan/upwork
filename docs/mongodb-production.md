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

## Risk acceptance: single-node is a temporary availability compromise

The default hardened overlay runs **one `mongod`** in a single-member `cpmis-rs` replica set.
This satisfies transactions and the security controls above, but it is **not highly available**:

- Loss of the host, Docker volume, or `mongod` process causes a full database outage until the
  host/volume is recovered or a tested restore is performed.
- There is no automatic failover and no redundant copy of data.
- RPO is limited to the last verified backup (plus oplog/PITR if separately configured); RTO
  depends on restore time and host replacement.
- Accept this only for an initial controlled deployment with documented owner sign-off, verified
  backups, and a tested recovery procedure. Upgrade to a 3-member replica set on separate
  machines when availability requirements justify it (see below).

MongoDB's production guidance is a **three-member replica set on separate physical/virtual
machines** with access control, TLS, and network restrictions. This overlay provides the
configuration hooks (`MONGO_REPLICA_HOSTS`) but does not provision multiple machines.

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
- `mongo_ca_pem`, `mongo_server_pem`, `ca.key` — local CA + server cert/key with SAN
  `DNS:mongo,DNS:localhost,IP:127.0.0.1`.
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

## Upgrading to a 3-member replica set

1. Provision three separate machines on a private network; allow MongoDB traffic only between
   them and the application network (firewall/security groups). Never expose 27017 publicly.
2. Issue server certificates from your CA with SANs for all three replica-set hostnames and
   distribute the same `mongo_keyfile`, `mongo_ca_pem`, and password secrets to all members
   (secret manager preferred over shared files).
3. Set `MONGO_REPLICA_HOSTS=host1:27017,host2:27017,host3:27017` (as seen by clients) and
   configure each member to initiate/join `cpmis-rs` with those exact hostnames. Update
   `prod-env.mjs` with the same host list so `PROD_MONGODB_URI` includes all three hosts.
4. Confirm `rs.status()` shows three voting members (1 PRIMARY, 2 SECONDARY) and test
   failover by stopping the primary member; verify the application reconnects.
5. Use majority read/write concerns (`majority`) for production data and configure backups
   against a secondary or oplog/PITR pipeline.

## Production readiness checklist

- [ ] Private network only; no public/host 27017 binding.
- [ ] Secrets from KMS/secret manager; CA-issued TLS certs with correct SANs; rotation plan.
- [ ] `--auth`, `--keyFile`, `--tlsMode requireTLS` active; least-privilege users verified.
- [ ] Risk acceptance signed off for single-node availability (or 3-member HA deployed).
- [ ] Scheduled automated backups, offsite encrypted copy, and periodic tested restore drills.
- [ ] Monitoring/alerting on replica-set health, backup failures, and disk usage.
- [ ] Application URI uses `cpmis_app` + TLS + CA; no MongoDB credentials in client bundles.
- [ ] Workload/concurrency evidence collected before declaring final CPU/memory/PID limits.
