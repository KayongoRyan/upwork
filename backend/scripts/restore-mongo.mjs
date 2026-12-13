#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { verifyBackupDir } from "./lib/backup-verification.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
dotenv.config({ path: path.resolve(repoRoot, "backend/.env") });
dotenv.config({ path: path.resolve(repoRoot, ".env") });
dotenv.config();

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) return "true";
  return v;
}
function has(name) { return process.argv.includes(`--${name}`); }

const dryRun = has("dry-run");
const drop = has("drop");
const confirm = arg("confirm", "");
const from = arg("from", "");
const skipUploads = has("skip-uploads") || has("no-uploads");
const uploadsDest = path.resolve(repoRoot, arg("uploads-dir", process.env.STORAGE_LOCAL_DIR?.trim() || "data/uploads"));
if (!from) {
  console.error("Missing --from <backup-dir>. Example: node backend/scripts/restore-mongo.mjs --from backups/cpmis/<timestamp> --drop --confirm RESTORE");
  process.exit(2);
}
const backupDir = path.resolve(repoRoot, from);
if (!fs.existsSync(backupDir)) {
  console.error(`Backup directory not found: ${backupDir}`);
  process.exit(2);
}
if (drop && confirm !== "RESTORE" && !dryRun) {
  console.error("Refusing destructive restore. Re-run with --drop --confirm RESTORE (and --from ...). Use --dry-run to preview.");
  process.exit(2);
}

const uri = process.env.MONGODB_URI?.trim() || "mongodb://127.0.0.1:27017";
const defaultDbs = [
  process.env.MONGODB_DB_ADMIN?.trim() || "vertexa_admin",
  process.env.MONGODB_DB_PM?.trim() || "vertexa_pm",
  process.env.MONGODB_DB_SE?.trim() || "vertexa_se",
  process.env.MONGODB_DB_QS?.trim() || "vertexa_qs",
  process.env.MONGODB_DB?.trim() || "vertexa_cpmis",
  process.env.INTERNAL_SERVICE_MONGODB_DB?.trim() || "vertexa_internal",
];

// A restore must never trust an unverified artifact. Verify the completion marker,
// manifest, DB/upload directories and every SHA-256 checksum before any mongorestore
// or uploads copy. There is intentionally no bypass flag.
const verification = verifyBackupDir(backupDir, { defaultDatabases: defaultDbs });
if (!verification.ok) {
  console.error("Refusing restore: backup verification failed.");
  for (const problem of verification.problems) console.error(`- ${problem}`);
  console.error(`Run: node backend/scripts/verify-backup.mjs --from ${from}`);
  process.exit(2);
}
const manifest = verification.manifest;
const dbs = verification.databases;

function redactMongoUri(value) {
  try { const u = new URL(value); if (u.username) u.username = "[REDACTED]"; if (u.password) u.password = "[REDACTED]"; return u.toString().replace(/\/\/\[REDACTED\]:\[REDACTED\]@/, "//[REDACTED]@"); } catch { return "<redacted-mongo-uri>"; }
}

function run(cmd, args) {
  console.log(`\n> ${cmd} ${args.map((a) => (a === uri ? redactMongoUri(uri) : a)).join(" ")}`);
  if (dryRun) return { status: 0 };
  const res = spawnSync(cmd, args, { stdio: "inherit", shell: false });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} exited with status ${res.status}`);
  return res;
}

console.log("CPMIS restore (MongoDB + uploads)");
console.log(`URI: ${redactMongoUri(uri)}`);
console.log(`Databases: ${dbs.join(", ")}`);
console.log(`From: ${backupDir}`);
console.log(`Verification: passed (${verification.checksums.entries} checksum entries)`);
console.log(`Drop: ${drop}`);
console.log(`Uploads restore: ${skipUploads ? "skipped" : `-> ${uploadsDest}`}`);
if (dryRun) console.log("Mode: dry-run (no changes)");

for (const db of dbs) {
  const dbDir = path.join(backupDir, db);
  if (!fs.existsSync(dbDir)) {
    const msg = `Backup folder missing for ${db}: ${dbDir}`;
    if (dryRun) console.warn(`Warning: ${msg}`);
    else throw new Error(msg);
  }
  const args = ["--uri", uri];
  if (drop) args.push("--drop");
  // Restore only this DB from the dump root; mongodump creates <out>/<db>/...
  args.push("--nsInclude", `${db}.*`, "--dir", backupDir);
  run("mongorestore", args);
}

const uploadsSrc = path.join(backupDir, "uploads");
if (!skipUploads) {
  if (fs.existsSync(uploadsSrc)) {
    console.log(`\nRestoring uploads: ${uploadsSrc} -> ${uploadsDest}`);
    if (!dryRun) {
      fs.mkdirSync(uploadsDest, { recursive: true });
      fs.cpSync(uploadsSrc, uploadsDest, { recursive: true, force: true });
    }
  } else {
    const msg = `Uploads backup directory missing: ${uploadsSrc}`;
    if (manifest?.uploadsIncluded && manifest?.uploadsCopied) {
      if (dryRun) console.warn(`Warning: ${msg}`);
      else throw new Error(msg);
    } else {
      console.log(`Uploads not present in backup (uploadsIncluded=${Boolean(manifest?.uploadsIncluded)}). Skipping.`);
    }
  }
}

console.log(dryRun ? "Dry run complete." : "Restore complete. Verify with health checks and restore checklist.");
