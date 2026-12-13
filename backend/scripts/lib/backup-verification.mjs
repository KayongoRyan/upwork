import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SUPPORTED_BACKUP_SCHEMA = "cpmis-backup-v2";

// These files are generated after checksums are written, so they cannot cover themselves.
const GENERATED_FILES = new Set(["checksums.sha256", "BACKUP_COMPLETE.json"]);
// Top-level names the backup layout already uses; a database must not collide with them.
const RESERVED_BACKUP_ENTRIES = new Set(["uploads", "backup-manifest.json", ...GENERATED_FILES]);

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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidTimestamp(value) {
  return typeof value === "string" && ISO_TIMESTAMP_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function isSafeDatabaseName(value) {
  return (
    isNonEmptyString(value) &&
    value !== "." &&
    value !== ".." &&
    !RESERVED_BACKUP_ENTRIES.has(value) &&
    !value.includes("\0") &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

function isValidDatabaseList(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  const seen = new Set();
  for (const db of value) {
    if (!isSafeDatabaseName(db) || seen.has(db)) return false;
    seen.add(db);
  }
  return true;
}

function hasUriCredentials(value) {
  // The manifest stores a redacted URI; a username:password pair is never acceptable.
  return typeof value === "string" && /\/\/[^/@\s]*:[^/@\s]+@/.test(value);
}

function validateManifest(manifest, problems) {
  if (!isPlainObject(manifest)) {
    problems.push("backup-manifest.json must be a JSON object");
    return;
  }
  if (manifest.schema !== SUPPORTED_BACKUP_SCHEMA) {
    problems.push(`unsupported backup manifest schema: ${JSON.stringify(manifest.schema)}`);
  }
  if (!isValidTimestamp(manifest.createdAt)) {
    problems.push("backup-manifest.json createdAt must be a valid timestamp");
  }
  if (!isValidDatabaseList(manifest.databases)) {
    problems.push("backup-manifest.json databases must be a non-empty array of unique safe database names");
  }
  if (!isNonEmptyString(manifest.outDir)) {
    problems.push("backup-manifest.json outDir must be a non-empty string");
  }
  if (typeof manifest.uploadsIncluded !== "boolean") {
    problems.push("backup-manifest.json uploadsIncluded must be a boolean");
  }
  if (typeof manifest.uploadsCopied !== "boolean") {
    problems.push("backup-manifest.json uploadsCopied must be a boolean");
  }
  if (manifest.uploadsCopied === true && manifest.uploadsIncluded !== true) {
    problems.push("backup-manifest.json uploadsCopied requires uploadsIncluded=true");
  }
  if (manifest.dryRun === true) {
    problems.push("backup-manifest.json dryRun must be false for a restorable backup");
  }
  if (!isNonEmptyString(manifest.uri)) {
    problems.push("backup-manifest.json uri must be a non-empty string");
  } else if (hasUriCredentials(manifest.uri)) {
    problems.push("backup-manifest.json uri must not contain credentials");
  }
  if (manifest.uploadsSource != null && typeof manifest.uploadsSource !== "string") {
    problems.push("backup-manifest.json uploadsSource must be a string or null");
  }
}

function validateCompletion(complete, manifest, problems) {
  if (!isPlainObject(complete)) {
    problems.push("BACKUP_COMPLETE.json must be a JSON object");
    return;
  }
  if (complete.ok !== true) {
    problems.push("BACKUP_COMPLETE.json does not record ok=true");
  }
  if (!isValidTimestamp(complete.completedAt)) {
    problems.push("BACKUP_COMPLETE.json completedAt must be a valid timestamp");
  } else if (isPlainObject(manifest) && isValidTimestamp(manifest.createdAt) && Date.parse(complete.completedAt) < Date.parse(manifest.createdAt)) {
    problems.push("BACKUP_COMPLETE.json completedAt is before manifest createdAt");
  }
  if (!isNonEmptyString(complete.outDir)) {
    problems.push("BACKUP_COMPLETE.json outDir must be a non-empty string");
  }
  if (!isValidDatabaseList(complete.databases)) {
    problems.push("BACKUP_COMPLETE.json databases must be a non-empty array of unique safe database names");
  }
  if (typeof complete.uploadsIncluded !== "boolean") {
    problems.push("BACKUP_COMPLETE.json uploadsIncluded must be a boolean");
  }
  if (typeof complete.uploadsCopied !== "boolean") {
    problems.push("BACKUP_COMPLETE.json uploadsCopied must be a boolean");
  }
  if (complete.uploadsCopied === true && complete.uploadsIncluded !== true) {
    problems.push("BACKUP_COMPLETE.json uploadsCopied requires uploadsIncluded=true");
  }
  if (complete.checksumsFile !== "checksums.sha256") {
    problems.push('BACKUP_COMPLETE.json checksumsFile must be "checksums.sha256"');
  }
  if (complete.manifestFile !== "backup-manifest.json") {
    problems.push('BACKUP_COMPLETE.json manifestFile must be "backup-manifest.json"');
  }
}

function walkBackupEntries(root) {
  const files = [];
  const unsupported = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
      else unsupported.push(full);
    }
  }
  return { files, unsupported };
}

function relativePosix(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

/**
 * Verify that a backup directory is complete and untampered.
 *
 * A backup is trusted only when the completion marker and manifest are valid and
 * consistent, database dumps and uploads are present, every SHA-256 checksum matches,
 * and every file in the backup is covered by the checksum manifest.
 *
 * @param {string} backupDir
 * @returns {{
 *   ok: boolean,
 *   problems: string[],
 *   backupDir: string,
 *   manifest: any,
 *   complete: any,
 *   databases: string[],
 *   checksums: { present: boolean, entries: number, verified: number, files: number, covered: number },
 *   uploadsIncluded: boolean,
 *   uploadsCopied: boolean,
 * }}
 */
export function verifyBackupDir(backupDir) {
  const root = path.resolve(backupDir);
  const problems = [];

  const manifestRead = readJsonFile(root, "backup-manifest.json");
  const completeRead = readJsonFile(root, "BACKUP_COMPLETE.json");

  if (!manifestRead.exists) problems.push("missing backup-manifest.json");
  else if (manifestRead.error) problems.push(`invalid backup-manifest.json: ${manifestRead.error.message}`);

  if (!completeRead.exists) problems.push("missing BACKUP_COMPLETE.json (backup may be incomplete)");
  else if (completeRead.error) problems.push(`invalid BACKUP_COMPLETE.json: ${completeRead.error.message}`);

  const manifest = manifestRead.value;
  const complete = completeRead.value;

  if (manifestRead.exists && !manifestRead.error) validateManifest(manifest, problems);
  if (completeRead.exists && !completeRead.error) validateCompletion(complete, manifest, problems);

  if (isPlainObject(manifest) && isPlainObject(complete)) {
    if (isNonEmptyString(manifest.outDir) && isNonEmptyString(complete.outDir)) {
      if (path.resolve(manifest.outDir) !== path.resolve(complete.outDir)) {
        problems.push("manifest.outDir does not match completion marker outDir");
      }
    }
    if (isValidDatabaseList(manifest.databases) && isValidDatabaseList(complete.databases)) {
      const manifestDbs = manifest.databases.slice().sort().join("\n");
      const completeDbs = complete.databases.slice().sort().join("\n");
      if (manifestDbs !== completeDbs) {
        problems.push("manifest.databases does not match completion marker databases");
      }
    }
    if (typeof manifest.uploadsIncluded === "boolean" && typeof complete.uploadsIncluded === "boolean" && manifest.uploadsIncluded !== complete.uploadsIncluded) {
      problems.push("manifest.uploadsIncluded does not match completion marker");
    }
    if (typeof manifest.uploadsCopied === "boolean" && typeof complete.uploadsCopied === "boolean" && manifest.uploadsCopied !== complete.uploadsCopied) {
      problems.push("manifest.uploadsCopied does not match completion marker");
    }
  }

  const databases = isValidDatabaseList(manifest?.databases) ? manifest.databases : [];

  for (const db of databases) {
    if (!isDirectory(path.join(root, db))) {
      problems.push(`missing database dump directory: ${db}`);
    }
  }

  const uploadsIncluded = manifest?.uploadsIncluded === true;
  const uploadsCopied = manifest?.uploadsCopied === true;
  const hasUploadsDirectory = isDirectory(path.join(root, "uploads"));
  if (uploadsIncluded && uploadsCopied && !hasUploadsDirectory) {
    problems.push("manifest indicates uploads were copied but uploads/ directory is missing");
  }
  if (!uploadsCopied && hasUploadsDirectory) {
    problems.push("uploads/ directory exists but manifest does not record copied uploads");
  }

  let entries = 0;
  let verified = 0;
  let files = 0;
  let covered = 0;
  let checksumsPresent = false;
  const listed = new Set();
  const checksumsPath = path.join(root, "checksums.sha256");
  if (!fs.existsSync(checksumsPath)) {
    problems.push("missing checksums.sha256");
  } else {
    checksumsPresent = true;
    let lines = null;
    try {
      lines = fs.readFileSync(checksumsPath, "utf8").split(/\r?\n/).filter(Boolean);
    } catch (error) {
      problems.push(`failed to read checksums.sha256: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (lines !== null) {
      entries = lines.length;
      for (const line of lines) {
        const match = line.match(/^([a-f0-9]{64})\s\s(.+)$/i);
        if (!match) {
          problems.push(`invalid checksum line: ${line}`);
          continue;
        }
        const [, expected, rawRel] = match;
        if (rawRel.includes("\0")) {
          problems.push("checksum target contains a null byte");
          continue;
        }
        const rel = path.posix.normalize(rawRel.replace(/\\/g, "/"));
        if (rel.split("/").includes("..")) {
          problems.push(`checksum target contains parent directory traversal: ${rawRel}`);
          continue;
        }
        const file = path.resolve(root, rel);
        if (file !== root && !file.startsWith(root + path.sep)) {
          problems.push(`checksum target escapes backup directory: ${rawRel}`);
          continue;
        }
        let stat = null;
        try {
          stat = fs.lstatSync(file);
        } catch {
          problems.push(`checksum target missing: ${rel}`);
          continue;
        }
        if (!stat.isFile()) {
          problems.push(`checksum target is not a regular file: ${rel}`);
          continue;
        }
        if (listed.has(rel)) {
          problems.push(`duplicate checksum entry: ${rel}`);
          continue;
        }
        listed.add(rel);
        let actual;
        try {
          actual = sha256File(file);
        } catch (error) {
          problems.push(`failed to read checksum target ${rel}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (actual.toLowerCase() !== expected.toLowerCase()) {
          problems.push(`checksum mismatch: ${rel}`);
          continue;
        }
        verified += 1;
      }

      try {
        const { files: backupFiles, unsupported } = walkBackupEntries(root);
        for (const full of unsupported) {
          problems.push(`unsupported file type in backup: ${relativePosix(root, full)}`);
        }
        for (const file of backupFiles) {
          const rel = relativePosix(root, file);
          if (GENERATED_FILES.has(rel)) continue;
          files += 1;
          if (listed.has(rel)) covered += 1;
          else problems.push(`file is not covered by checksums: ${rel}`);
        }
      } catch (error) {
        problems.push(`failed to enumerate backup files: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    backupDir: root,
    manifest,
    complete,
    databases,
    checksums: { present: checksumsPresent, entries, verified, files, covered },
    uploadsIncluded,
    uploadsCopied,
  };
}
