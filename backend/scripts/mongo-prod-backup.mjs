#!/usr/bin/env node
/**
 * Backup/restore for the hardened MongoDB Compose overlay (docker-compose.mongo-prod.yml).
 *
 * The overlay does not publish port 27017, so mongodump/mongorestore run in a short-lived
 * container on the private Compose network using the cpmis_backup account and TLS CA from
 * ./secrets. Artifacts follow the cpmis-backup-v2 layout and are verified by
 * backend/scripts/verify-backup.mjs and backend/scripts/restore-mongo.mjs as well.
 *
 * Examples:
 *   node backend/scripts/mongo-prod-backup.mjs --out backups/cpmis --retain-days 30
 *   node backend/scripts/mongo-prod-backup.mjs --restore --from backups/cpmis/<ts> --drop --confirm RESTORE
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyRetention } from "./lib/backup-retention.mjs";
import { reportBackupResult } from "./lib/backup-report.mjs";
import { verifyBackupDir } from "./lib/backup-verification.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) return "true";
  return v;
}
function has(name) { return process.argv.includes(`--${name}`); }

const dryRun = has("dry-run");
const restoreMode = has("restore");
const drop = has("drop");
const confirm = arg("confirm", "");
const project = arg("project", "cpmis");
const network = arg("network", `${project}_backend-net`);
const secretsDir = path.resolve(repoRoot, arg("secrets-dir", "secrets"));
const outBase = path.resolve(repoRoot, arg("out", "backups/cpmis"));
const from = arg("from", "");
const retainDays = Number(arg("retain-days", "0"));
const retainCount = Number(arg("retain-count", "0"));
const reportWebhook = arg("report-webhook", process.env.BACKUP_REPORT_WEBHOOK_URL || "");
const includeUploads = !has("no-uploads");
const uploadsSrc = path.resolve(repoRoot, arg("uploads-dir", process.env.STORAGE_LOCAL_DIR?.trim() || "data/uploads"));
const skipUploads = has("skip-uploads") || has("no-uploads");
const dbs = [
  process.env.MONGODB_DB_ADMIN?.trim() || "vertexa_admin",
  process.env.MONGODB_DB_PM?.trim() || "vertexa_pm",
  process.env.MONGODB_DB_SE?.trim() || "vertexa_se",
  process.env.MONGODB_DB_QS?.trim() || "vertexa_qs",
  process.env.MONGODB_DB?.trim() || "vertexa_cpmis",
  process.env.INTERNAL_SERVICE_MONGODB_DB?.trim() || "vertexa_internal",
];
const ts = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = restoreMode ? path.resolve(repoRoot, from) : path.resolve(outBase, ts);
const uriLabel = "mongodb://[REDACTED]@mongo:27017/?replicaSet=cpmis-rs&tls=true";

function log(msg) { console.log(msg); }
function fail(msg) { console.error(`ERROR: ${msg}`); }

function run(cmd, args) {
  log(`\n> ${cmd} ${args.join(" ")}`);
  if (dryRun) return { status: 0 };
  const res = spawnSync(cmd, args, { stdio: "inherit", shell: false });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} exited with status ${res.status}`);
  return res;
}

function dockerMongo(script) {
  return run("docker", [
    "run", "--rm", "--network", network,
    "-v", `${secretsDir}:/run/secrets:ro`,
    "-v", `${outDir}:/backup`,
    "mongo:8.0", "sh", "-c", script,
  ]);
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function* walkFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkFiles(full);
    else if (entry.isFile()) yield full;
  }
}

function writeChecksums(rootDir) {
  const files = Array.from(walkFiles(rootDir))
    .map((f) => path.relative(rootDir, f).replace(/\\/g, "/"))
    .filter((f) => f !== "checksums.sha256" && f !== "BACKUP_COMPLETE.json")
    .sort();
  fs.writeFileSync(path.join(rootDir, "checksums.sha256"),
    files.map((rel) => `${sha256File(path.join(rootDir, rel))}  ${rel}`).join("\n") + (files.length ? "\n" : ""), "utf8");
  return { files: files.length, path: path.join(rootDir, "checksums.sha256") };
}

function backup() {
  const result = {
    ok: false, type: "cpmis-backup", startedAt: new Date().toISOString(), finishedAt: null,
    durationMs: null, uri: uriLabel, databases: dbs, outDir,
    uploads: { included: includeUploads, source: uploadsSrc, copied: false },
    dryRun, error: null,
  };
  log("CPMIS hardened MongoDB backup (MongoDB + uploads)");
  log(`Network: ${network} | Secrets: ${secretsDir}`);
  log(`URI: ${uriLabel}`);
  log(`Databases: ${dbs.join(", ")}`);
  log(`Output: ${outDir}`);
  if (dryRun) log("Mode: dry-run (no changes)");

  try {
    if (!dryRun) fs.mkdirSync(outDir, { recursive: true });
    const dumpList = dbs.join(" ");
    dockerMongo(`
set -eu
for db in ${dumpList}; do
  mkdir -p "/backup/$db"
  mongodump --host mongo --port 27017 --ssl --sslCAFile /run/secrets/mongo_ca_pem \\
    --authenticationDatabase admin --username cpmis_backup \\
    --password "$(cat /run/secrets/mongo_backup_password)" --db "$db" --out /backup >/dev/null
done
echo "MongoDB dump complete"
`);
    if (includeUploads && fs.existsSync(uploadsSrc)) {
      if (!dryRun) fs.cpSync(uploadsSrc, path.join(outDir, "uploads"), { recursive: true, force: true });
      result.uploads.copied = true;
    }

    const manifest = {
      createdAt: new Date().toISOString(), uri: uriLabel, databases: dbs, outDir,
      uploadsIncluded: includeUploads, uploadsSource: includeUploads ? uploadsSrc : null,
      uploadsCopied: result.uploads.copied, dryRun, schema: "cpmis-backup-v2",
    };
    if (!dryRun) fs.writeFileSync(path.join(outDir, "backup-manifest.json"), JSON.stringify(manifest, null, 2));
    const checksums = dryRun ? null : writeChecksums(outDir);
    result.checksums = checksums;
    const complete = {
      ok: true, completedAt: new Date().toISOString(), outDir, databases: dbs,
      uploadsIncluded: includeUploads, uploadsCopied: result.uploads.copied,
      checksumsFile: "checksums.sha256", manifestFile: "backup-manifest.json",
    };
    if (!dryRun) fs.writeFileSync(path.join(outDir, "BACKUP_COMPLETE.json"), JSON.stringify(complete, null, 2));

    result.retention = applyRetention(outBase, { outDir, retainDays, retainCount, dryRun });
    result.ok = true;
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - Date.parse(result.startedAt);
    return reportBackupResult(result, { outBase, reportWebhook, dryRun }).then(() => {
      log(dryRun ? "Dry run complete." : "Backup complete. Run verify-backup.mjs before restoring.");
      return 0;
    });
  } catch (error) {
    result.error = { message: error instanceof Error ? error.message : String(error) };
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - Date.parse(result.startedAt);
    fail(result.error.message);
    return reportBackupResult(result, { outBase, reportWebhook, dryRun }).then(() => 1);
  }
}

function restore() {
  if (!from) { fail("Missing --from <backup-dir>"); return 2; }
  if (drop && confirm !== "RESTORE" && !dryRun) {
    fail("Refusing destructive restore. Re-run with --drop --confirm RESTORE (or --dry-run).");
    return 2;
  }
  const verification = verifyBackupDir(outDir);
  if (!verification.ok) {
    fail("Refusing restore: backup verification failed.");
    for (const problem of verification.problems) fail(`- ${problem}`);
    return 2;
  }
  const dbsToRestore = verification.databases;
  log(`CPMIS hardened MongoDB restore | URI: ${uriLabel} | From: ${outDir}`);
  log(`Verification: passed (${verification.checksums.covered}/${verification.checksums.files} files checksummed)`);
  log(`Drop: ${drop}`);
  for (const db of dbsToRestore) {
    dockerMongo(`
mongorestore --host mongo --port 27017 --ssl --sslCAFile /run/secrets/mongo_ca_pem \\
  --authenticationDatabase admin --username cpmis_backup \\
  --password "$(cat /run/secrets/mongo_backup_password)" \\
  ${drop ? "--drop " : ""}--nsInclude '${db}.*' --dir /backup
`);
  }
  const uploadsBackup = path.join(outDir, "uploads");
  if (!skipUploads && fs.existsSync(uploadsBackup)) {
    log(`\nRestoring uploads: ${uploadsBackup} -> ${uploadsSrc}`);
    if (!dryRun) fs.cpSync(uploadsBackup, uploadsSrc, { recursive: true, force: true });
  }
  log(dryRun ? "Dry run complete." : "Restore complete. Verify with health checks and the restore checklist.");
  return 0;
}

const code = restoreMode ? restore() : await backup();
process.exit(code);
