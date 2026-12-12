#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) return "true";
  return v;
}

const from = arg("from", "");
if (!from) {
  console.error("Missing --from <backup-dir>. Example: node backend/scripts/verify-backup.mjs --from backups/cpmis/<timestamp>");
  process.exit(2);
}
const backupDir = path.resolve(repoRoot, from);
if (!fs.existsSync(backupDir)) {
  console.error(`Backup directory not found: ${backupDir}`);
  process.exit(2);
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function readJson(name) {
  const p = path.join(backupDir, name);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

const problems = [];
const manifest = readJson("backup-manifest.json");
const complete = readJson("BACKUP_COMPLETE.json");

if (!manifest) problems.push("missing backup-manifest.json");
if (!complete) problems.push("missing BACKUP_COMPLETE.json (backup may be incomplete)");
if (manifest && complete) {
  if (String(manifest.outDir) && String(complete.outDir) && path.resolve(manifest.outDir) !== path.resolve(complete.outDir)) {
    problems.push("manifest.outDir does not match completion marker outDir");
  }
}

const dbs = Array.isArray(manifest?.databases) && manifest.databases.length
  ? manifest.databases
  : ["vertexa_admin", "vertexa_pm", "vertexa_se", "vertexa_qs", "vertexa_cpmis", "vertexa_internal"];

for (const db of dbs) {
  const dbDir = path.join(backupDir, db);
  if (!fs.existsSync(dbDir) || !fs.statSync(dbDir).isDirectory()) {
    problems.push(`missing database dump directory: ${db}`);
  }
}

if (manifest?.uploadsIncluded && manifest?.uploadsCopied) {
  const uploadsDir = path.join(backupDir, "uploads");
  if (!fs.existsSync(uploadsDir) || !fs.statSync(uploadsDir).isDirectory()) {
    problems.push("manifest indicates uploads were copied but uploads/ directory is missing");
  }
}

const checksumsPath = path.join(backupDir, "checksums.sha256");
if (!fs.existsSync(checksumsPath)) {
  problems.push("missing checksums.sha256");
} else {
  const lines = fs.readFileSync(checksumsPath, "utf8").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^([a-f0-9]{64})\s\s(.+)$/i);
    if (!m) { problems.push(`invalid checksum line: ${line}`); continue; }
    const [, expected, rel] = m;
    const file = path.join(backupDir, rel);
    if (!fs.existsSync(file)) { problems.push(`checksum target missing: ${rel}`); continue; }
    const actual = sha256File(file);
    if (actual.toLowerCase() !== expected.toLowerCase()) problems.push(`checksum mismatch: ${rel}`);
  }
  console.log(`Checksums verified: ${lines.length} files`);
}

if (problems.length) {
  console.error("BACKUP VERIFICATION FAILED");
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}

console.log("BACKUP VERIFICATION PASSED");
console.log(`Backup: ${backupDir}`);
console.log(`Databases: ${dbs.join(", ")}`);
console.log(`Uploads included: ${Boolean(manifest?.uploadsIncluded)} copied: ${Boolean(manifest?.uploadsCopied)}`);
