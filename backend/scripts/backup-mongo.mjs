#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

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
const outBase = path.resolve(repoRoot, arg("out", "backups/cpmis"));
const ts = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.resolve(outBase, ts);
const includeUploads = !has("no-uploads");
const uploadsSrc = path.resolve(repoRoot, arg("uploads-dir", process.env.STORAGE_LOCAL_DIR?.trim() || "data/uploads"));
const retainDays = Number(arg("retain-days", "0"));
const retainCount = Number(arg("retain-count", "0"));
const reportWebhook = arg("report-webhook", process.env.BACKUP_REPORT_WEBHOOK_URL || "");

const dbs = [
  process.env.MONGODB_DB_ADMIN?.trim() || "vertexa_admin",
  process.env.MONGODB_DB_PM?.trim() || "vertexa_pm",
  process.env.MONGODB_DB_SE?.trim() || "vertexa_se",
  process.env.MONGODB_DB_QS?.trim() || "vertexa_qs",
  process.env.MONGODB_DB?.trim() || "vertexa_cpmis",
  process.env.INTERNAL_SERVICE_MONGODB_DB?.trim() || "vertexa_internal",
];
const uri = process.env.MONGODB_URI?.trim() || "mongodb://127.0.0.1:27017";

function redactMongoUri(value) {
  try {
    const u = new URL(value);
    if (u.username) u.username = "[REDACTED]";
    if (u.password) u.password = "[REDACTED]";
    return u.toString().replace(/\/\/\[REDACTED\]:\[REDACTED\]@/, "//[REDACTED]@");
  } catch { return "<redacted-mongo-uri>"; }
}

function log(msg) { console.log(msg); }
function fail(msg) { console.error(`ERROR: ${msg}`); }

function run(cmd, args) {
  log(`\n> ${cmd} ${args.map((a) => (a === uri ? redactMongoUri(uri) : a)).join(" ")}`);
  if (dryRun) return { status: 0 };
  const res = spawnSync(cmd, args, { stdio: "inherit", shell: false });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} exited with status ${res.status}`);
  return res;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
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
  const lines = files.map((rel) => `${sha256File(path.join(rootDir, rel))}  ${rel}`);
  const out = lines.join("\n") + (lines.length ? "\n" : "");
  fs.writeFileSync(path.join(rootDir, "checksums.sha256"), out, "utf8");
  return { files: files.length, path: path.join(rootDir, "checksums.sha256") };
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  // Node 16+ has fs.cpSync
  fs.cpSync(src, dest, { recursive: true, force: true });
}

function listBackupDirs(base) {
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const full = path.join(base, d.name);
      const manifest = path.join(full, "backup-manifest.json");
      const complete = path.join(full, "BACKUP_COMPLETE.json");
      let mtime = fs.statSync(full).mtimeMs;
      try { if (fs.existsSync(manifest)) mtime = fs.statSync(manifest).mtimeMs; } catch {}
      return { name: d.name, full, hasManifest: fs.existsSync(manifest), hasComplete: fs.existsSync(complete), mtime };
    })
    .sort((a, b) => a.mtime - b.mtime);
}

function applyRetention(base) {
  if (dryRun) return { deleted: [], skipped: [] };
  if (!(retainDays > 0) && !(retainCount > 0)) return { deleted: [], skipped: [] };
  const dirs = listBackupDirs(base);
  const now = Date.now();
  const deleted = [];
  const skipped = [];
  const keep = new Set(dirs.map((d) => d.full));

  if (retainDays > 0) {
    for (const d of dirs) {
      const ageDays = (now - d.mtime) / (24 * 60 * 60 * 1000);
      if (ageDays > retainDays) keep.delete(d.full);
    }
  }
  if (retainCount > 0) {
    const ordered = dirs.slice().sort((a, b) => b.mtime - a.mtime); // newest first
    ordered.slice(retainCount).forEach((d) => keep.delete(d.full));
  }

  for (const d of dirs) {
    if (keep.has(d.full)) continue;
    // Safety: only delete dirs that look like backup sets.
    if (!d.hasManifest && !d.hasComplete) { skipped.push({ path: d.full, reason: "missing-manifest-and-completion-marker" }); continue; }
    if (path.resolve(d.full) === path.resolve(outDir)) { skipped.push({ path: d.full, reason: "current-backup" }); continue; }
    fs.rmSync(d.full, { recursive: true, force: true });
    deleted.push(d.full);
  }
  return { deleted, skipped };
}

async function report(result) {
  const payload = JSON.stringify(result);
  const reportFile = path.resolve(outBase, "backup-last-result.json");
  try { if (!dryRun) { fs.mkdirSync(outBase, { recursive: true }); fs.writeFileSync(reportFile, payload + "\n", "utf8"); } } catch {}
  if (!reportWebhook) return;
  try {
    const res = await fetch(reportWebhook, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
    if (!res.ok) console.error(`Backup report webhook failed: HTTP ${res.status}`);
  } catch (e) {
    console.error(`Backup report webhook failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function main() {
  const started = Date.now();
  const result = {
    ok: false,
    type: "cpmis-backup",
    startedAt: new Date(started).toISOString(),
    finishedAt: null,
    durationMs: null,
    uri: redactMongoUri(uri),
    databases: dbs,
    outDir,
    uploads: { included: includeUploads, source: uploadsSrc, copied: false },
    dryRun,
    error: null,
  };

  log("CPMIS backup (MongoDB + uploads)");
  log(`URI: ${redactMongoUri(uri)}`);
  log(`Databases: ${dbs.join(", ")}`);
  log(`Output: ${outDir}`);
  log(`Uploads: ${includeUploads ? uploadsSrc : "(skipped)"}`);
  if (dryRun) log("Mode: dry-run (no changes)");

  try {
    if (!dryRun) fs.mkdirSync(outDir, { recursive: true });

    for (const db of dbs) {
      run("mongodump", ["--uri", uri, "--db", db, "--out", outDir]);
      const dbDir = path.join(outDir, db);
      if (!dryRun && !fs.existsSync(dbDir)) {
        throw new Error(`mongodump completed but expected database directory is missing: ${dbDir}`);
      }
    }

    if (includeUploads) {
      if (fs.existsSync(uploadsSrc)) {
        const uploadsDest = path.join(outDir, "uploads");
        log(`\nCopying uploads: ${uploadsSrc} -> ${uploadsDest}`);
        if (!dryRun) copyDir(uploadsSrc, uploadsDest);
        result.uploads.copied = true;
      } else {
        log(`\nUploads directory not found, recording as empty/missing: ${uploadsSrc}`);
        result.uploads.copied = false;
        result.uploads.missing = true;
      }
    }

    const manifest = {
      createdAt: new Date().toISOString(),
      uri: redactMongoUri(uri),
      databases: dbs,
      outDir,
      uploadsIncluded: includeUploads,
      uploadsSource: includeUploads ? uploadsSrc : null,
      uploadsCopied: result.uploads.copied,
      dryRun,
      schema: "cpmis-backup-v2",
    };
    const manifestPath = path.join(outDir, "backup-manifest.json");
    log(`\nManifest: ${manifestPath}`);
    if (!dryRun) fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    let checksums = null;
    if (!dryRun) {
      checksums = writeChecksums(outDir);
      log(`Checksums: ${checksums.path} (${checksums.files} files)`);
    }
    result.checksums = checksums;

    // Completion marker is written LAST.
    const complete = {
      ok: true,
      completedAt: new Date().toISOString(),
      outDir,
      databases: dbs,
      uploadsIncluded: includeUploads,
      uploadsCopied: result.uploads.copied,
      checksumsFile: checksums ? "checksums.sha256" : null,
      manifestFile: "backup-manifest.json",
    };
    const completePath = path.join(outDir, "BACKUP_COMPLETE.json");
    log(`Completion marker: ${completePath}`);
    if (!dryRun) fs.writeFileSync(completePath, JSON.stringify(complete, null, 2));

    const retention = applyRetention(outBase);
    if (retention.deleted.length || retention.skipped.length) {
      log(`Retention: deleted=${retention.deleted.length} skipped=${retention.skipped.length}`);
    }
    result.retention = retention;
    result.ok = true;
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - started;
    await report(result);
    log(dryRun ? "Dry run complete." : "Backup complete.");
  } catch (error) {
    result.ok = false;
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - started;
    result.error = { message: error instanceof Error ? error.message : String(error) };
    fail(result.error.message);
    await report(result);
    process.exit(1);
  }
}

main();
