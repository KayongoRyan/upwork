#!/usr/bin/env node
/**
 * Local preflight checks for hardened MongoDB self-hosting config.
 * This validates repo/config prerequisites only; it cannot prove external HA/ops.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();
const args = new Set(process.argv.slice(2));
const strict = args.has("--strict");

function ok(msg) { console.log(`OK   ${msg}`); }
function warn(msg) { console.warn(`WARN ${msg}`); warnings++; }
function bad(msg) { console.error(`FAIL ${msg}`); failures++; }

let failures = 0;
let warnings = 0;

function exists(p) { return fs.existsSync(path.join(root, p)); }
function read(p) { return fs.readFileSync(path.join(root, p), "utf8"); }

const requiredFiles = [
  "docker-compose.mongo-prod.yml",
  "docker-compose.mongo-replica.yml",
  "docker-compose.mongo-member.yml",
  "docker-compose.mongo-rs-init.yml",
  "docker-compose.mongo-monitoring.yml",
  "docker/mongo/mongod-secure.sh",
  "docker/mongo/init-secure-replica.sh",
  "docker/mongo/init-secure-replica.mjs",
  "docker/mongo/healthcheck.sh",
  "docker/mongo/generate-secrets.sh",
  "docker/mongo/prod-env.mjs",
  "docker/mongo/mongo-backup.service",
  "docker/mongo/mongo-backup.timer",
  "backend/scripts/mongo-prod-backup.mjs",
  "scripts/mongo-failover-status.mjs",
  "docs/mongodb-production.md",
  "docs/mongodb-production-runbook.md",
  "docs/backup-recovery.md",
];
for (const f of requiredFiles) exists(f) ? ok(`present: ${f}`) : bad(`missing: ${f}`);

const secretNames = [
  "mongo_keyfile","mongo_server_pem","mongo_ca_pem",
  "mongo_admin_password","mongo_app_password","mongo_backup_password","mongo_monitor_password",
];
for (const name of secretNames) {
  const p = path.join(root, "secrets", name);
  if (!fs.existsSync(p)) { (strict ? bad : warn)(`secret missing: secrets/${name}`); continue; }
  const v = fs.readFileSync(p, "utf8").trim();
  if (!v) { bad(`secret empty: secrets/${name}`); continue; }
  ok(`secret present/non-empty: secrets/${name}`);
}

const prodEnv = path.join(root, ".env.docker.mongo-prod");
if (!fs.existsSync(prodEnv)) {
  (strict ? bad : warn)("missing .env.docker.mongo-prod (run: node docker/mongo/prod-env.mjs)");
} else {
  const env = fs.readFileSync(prodEnv, "utf8");
  const uriLine = env.match(/^PROD_MONGODB_URI=(.+)$/m)?.[1] || "";
  const hasUser = uriLine.includes("cpmis_app:");
  const hasTls = uriLine.includes("tls=true");
  const hasCa = uriLine.includes("tlsCAFile=");
  const hasRs = uriLine.includes("replicaSet=");
  if (hasUser && hasTls && hasCa && hasRs) ok("PROD_MONGODB_URI includes cpmis_app + tls + tlsCAFile + replicaSet");
  else bad("PROD_MONGODB_URI missing required auth/TLS/replicaSet params");
  if (/mongodb:\/\/[^@]*:(?:[^%@]|%[0-9A-Fa-f]{2})+@/.test(uriLine)) ok("PROD_MONGODB_URI contains credentials (ensure file is gitignored)");
}

try {
  const out = execFileSync("docker", ["compose", "-f", "docker-compose.yml", "-f", "docker-compose.mongo-prod.yml", "--env-file", ".env.docker.example", "config", "--format", "json"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PROD_MONGODB_URI: "mongodb://cpmis_app:x@mongo:27017/?replicaSet=cpmis-rs&tls=true&tlsCAFile=/run/secrets/mongo_ca_pem", PROD_INTERNAL_SERVICE_MONGODB_URI: "mongodb://cpmis_app:x@mongo:27017/?replicaSet=cpmis-rs&tls=true&tlsCAFile=/run/secrets/mongo_ca_pem" },
  });
  const cfg = JSON.parse(out);
  const mongoPorts = cfg.services?.mongo?.ports ?? [];
  if (mongoPorts.length === 0) ok("hardened overlay publishes no MongoDB host port");
  else bad(`hardened overlay publishes mongo ports: ${JSON.stringify(mongoPorts)}`);
} catch (e) {
  warn(`could not validate compose config (docker required): ${e.message?.split("\n")[0] || e}`);
}

console.log("");
console.log("External/operator checks still required (cannot be validated locally):");
console.log("- 3 members on separate machines/failure domains (or explicit single-node risk acceptance)");
console.log("- CA-issued certs with SANs for all member hostnames; secret manager/KMS; rotation");
console.log("- Scheduled offsite encrypted backups + alerting + restore drill cadence");
console.log("- Private firewall rules (no public 27017) and failover drill on real hosts");

console.log(`\nResult: ${failures} failure(s), ${warnings} warning(s).`);
if (failures > 0) process.exit(1);
