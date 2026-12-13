import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_BACKUP_DATABASES = [
  "vertexa_admin",
  "vertexa_pm",
  "vertexa_se",
  "vertexa_qs",
  "vertexa_cpmis",
  "vertexa_internal",
];

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function readJsonFile(backupDir, name) {
  const file = path.join(backupDir, name);
  if (!fs.existsSync(file)) return { exists: false, value: null, error: null };
  try {
    return { exists: true, value: JSON.parse(fs.readFileSync(file, "utf8")), error: null };
  } catch (error) {
    return { exists: true, value: null, error };
  }
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Verify that a backup directory is complete and untampered.
 *
 * A backup is trusted only when the completion marker, manifest, database dumps,
 * uploads (when recorded) and all SHA-256 checksums are present and valid.
 *
 * @param {string} backupDir
 * @param {{ defaultDatabases?: string[] }} [options]
 * @returns {{
 *   ok: boolean,
 *   problems: string[],
 *   backupDir: string,
 *   manifest: any,
 *   complete: any,
 *   databases: string[],
 *   checksums: { present: boolean, entries: number, verified: number },
 *   uploadsIncluded: boolean,
 *   uploadsCopied: boolean,
 * }}
 */
export function verifyBackupDir(backupDir, options = {}) {
  const defaultDatabases = Array.isArray(options.defaultDatabases) && options.defaultDatabases.length
    ? options.defaultDatabases.map(String)
    : DEFAULT_BACKUP_DATABASES;
  const root = path.resolve(backupDir);
  const problems = [];

  const manifestRead = readJsonFile(root, "backup-manifest.json");
  const completeRead = readJsonFile(root, "BACKUP_COMPLETE.json");

  if (!manifestRead.exists) problems.push("missing backup-manifest.json");
  else if (manifestRead.error) problems.push(`invalid backup-manifest.json: ${manifestRead.error.message}`);

  if (!completeRead.exists) problems.push("missing BACKUP_COMPLETE.json (backup may be incomplete)");
  else if (completeRead.error) problems.push(`invalid BACKUP_COMPLETE.json: ${completeRead.error.message}`);
  else if (completeRead.value?.ok !== true) problems.push("BACKUP_COMPLETE.json does not record ok=true");

  const manifest = manifestRead.value;
  const complete = completeRead.value;

  if (manifest && complete) {
    const manifestOut = manifest.outDir == null ? "" : String(manifest.outDir);
    const completeOut = complete.outDir == null ? "" : String(complete.outDir);
    if (manifestOut && completeOut && path.resolve(manifestOut) !== path.resolve(completeOut)) {
      problems.push("manifest.outDir does not match completion marker outDir");
    }
    if (Array.isArray(manifest.databases) && Array.isArray(complete.databases)) {
      const manifestDbs = manifest.databases.map(String).sort().join("\n");
      const completeDbs = complete.databases.map(String).sort().join("\n");
      if (manifestDbs !== completeDbs) {
        problems.push("manifest.databases does not match completion marker databases");
      }
    }
  }

  if (!Array.isArray(manifest?.databases) || manifest.databases.length === 0) {
    problems.push("backup-manifest.json does not list any databases");
  }
  const databases = Array.isArray(manifest?.databases) && manifest.databases.length
    ? manifest.databases.map(String)
    : defaultDatabases;

  for (const db of databases) {
    if (!isDirectory(path.join(root, db))) {
      problems.push(`missing database dump directory: ${db}`);
    }
  }

  const uploadsIncluded = Boolean(manifest?.uploadsIncluded);
  const uploadsCopied = Boolean(manifest?.uploadsCopied);
  if (uploadsIncluded && uploadsCopied && !isDirectory(path.join(root, "uploads"))) {
    problems.push("manifest indicates uploads were copied but uploads/ directory is missing");
  }

  let entries = 0;
  let verified = 0;
  let checksumsPresent = false;
  const checksumsPath = path.join(root, "checksums.sha256");
  if (!fs.existsSync(checksumsPath)) {
    problems.push("missing checksums.sha256");
  } else {
    checksumsPresent = true;
    const lines = fs.readFileSync(checksumsPath, "utf8").split(/\r?\n/).filter(Boolean);
    entries = lines.length;
    for (const line of lines) {
      const match = line.match(/^([a-f0-9]{64})\s\s(.+)$/i);
      if (!match) {
        problems.push(`invalid checksum line: ${line}`);
        continue;
      }
      const [, expected, rel] = match;
      const file = path.resolve(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) {
        problems.push(`checksum target escapes backup directory: ${rel}`);
        continue;
      }
      if (!fs.existsSync(file)) {
        problems.push(`checksum target missing: ${rel}`);
        continue;
      }
      const actual = sha256File(file);
      if (actual.toLowerCase() !== expected.toLowerCase()) {
        problems.push(`checksum mismatch: ${rel}`);
        continue;
      }
      verified += 1;
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    backupDir: root,
    manifest,
    complete,
    databases,
    checksums: { present: checksumsPresent, entries, verified },
    uploadsIncluded,
    uploadsCopied,
  };
}
