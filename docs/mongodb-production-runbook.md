# MongoDB Production Runbook (Self-Hosted HA)

This runbook is the operator checklist for completing the external steps required for real
production self-hosting. Repo config/scripts are prepared; these steps must be executed on real
infrastructure.

## 1) Provision 3 separate machines/failure domains

- 3 Linux hosts/VMs on a private network (different failure domains where possible).
- Firewall: allow TCP 27017 only between the 3 DB hosts and application hosts; deny public access.
- Install Docker + Compose plugin; clone repo on each host.

## 2) Secrets and CA-issued certificates (KMS/secret manager)

- Generate or load secrets into `secrets/` on each host (same keyfile and passwords; CA trusted by members).
- Use **CA-issued** server certs (not local test certs) with SANs for every member hostname/IP.
  - Generator for non-prod/testing only: `docker/mongo/generate-secrets.sh` (`MONGO_CERT_SANS=...`).
- Store secrets in a secret manager/KMS and document rotation.
- Generate app env: `node docker/mongo/prod-env.mjs` (set `MONGO_REPLICA_HOSTS=db1,db2,db3`).

## 3) Deploy 3 members (one per machine)

On each machine (private bind IP):
```powershell
# .env.docker / .env.docker.mongo-prod present, secrets present
$env:MONGO_BIND_IP="10.0.0.x"   # private interface only
docker compose -f docker-compose.mongo-member.yml --env-file .env.docker --env-file .env.docker.mongo-prod up -d
```

Run init ONCE (machine 1, after all members reachable):
```powershell
$env:MONGO_REPLICA_HOSTS="db1:27017,db2:27017,db3:27017"
docker compose -f docker-compose.mongo-member.yml -f docker-compose.mongo-rs-init.yml --env-file .env.docker --env-file .env.docker.mongo-prod up mongo-init
```

Verify:
```powershell
node scripts/mongo-failover-status.mjs --container cpmis-mongo
# expect 1 PRIMARY + 2 SECONDARY, health:1
```

## 4) Backups + offsite + alerts

- Install scheduler: `docker/mongo/mongo-backup.service` + `docker/mongo/mongo-backup.timer` (systemd) or Windows task example.
- Command: `node backend/scripts/mongo-prod-backup.mjs --out /srv/cpmis/backups/cpmis --retain-days 30 --retain-count 60`
- Verify each artifact: `node backend/scripts/verify-backup.mjs --from <backup>`.
- Copy encrypted backups offsite; alert on non-zero exit / missing recent `BACKUP_COMPLETE.json` / stale `backup-last-result.json`.
- Perform restore drill on isolated environment (see `docs/backup-recovery.md`).

## 5) Failover drill (real 3-host deployment)

- Confirm healthy RS (status shows PRIMARY + 2 SECONDARY).
- Stop primary container/process on its host: `docker stop cpmis-mongo`.
- Confirm election: remaining nodes report a new PRIMARY (`node scripts/mongo-failover-status.mjs`).
- Confirm app reconnect/read-write works.
- Restart stopped member; confirm it rejoins as SECONDARY.
- Record date, operator, RPO/RTO observations, and issues.

## 6) Readiness check (local preflight)

```powershell
npm run check:mongo:prod
```

Passing preflight does **not** replace steps 1-5. Production is complete only when HA is deployed on separate machines with real certs/KMS, scheduled offsite backups/alerts, and a passed failover drill.