#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const result = verifyBackupDir(backupDir);
if (result.checksums.present) {
  console.log(
    `Checksums verified: ${result.checksums.verified}/${result.checksums.entries} entries, ` +
      `${result.checksums.covered}/${result.checksums.files} files covered`,
  );
}

if (!result.ok) {
  console.error("BACKUP VERIFICATION FAILED");
  for (const problem of result.problems) console.error(`- ${problem}`);
  process.exit(1);
}

console.log("BACKUP VERIFICATION PASSED");
console.log(`Backup: ${result.backupDir}`);
console.log(`Databases: ${result.databases.join(", ")}`);
console.log(`Uploads included: ${result.uploadsIncluded} copied: ${result.uploadsCopied}`);
