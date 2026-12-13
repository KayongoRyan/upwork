import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File, verifyBackupDir } from "../../backend/scripts/lib/backup-verification.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const restoreScript = path.join(repoRoot, "backend/scripts/restore-mongo.mjs");
const verifyScript = path.join(repoRoot, "backend/scripts/verify-backup.mjs");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FixtureOptions {
  databases?: string[];
  withCompletionMarker?: boolean;
  uploadsCopied?: boolean;
}

function writeBackupFixture(options: FixtureOptions = {}) {
  const databases = options.databases ?? ["vertexa_admin"];
  const withCompletionMarker = options.withCompletionMarker ?? true;
  const uploadsCopied = options.uploadsCopied ?? false;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cpmis-backup-"));
  tempDirs.push(root);

  const checksumTargets: string[] = [];
  for (const db of databases) {
    const dbDir = path.join(root, db);
    fs.mkdirSync(dbDir, { recursive: true });
    const dumpFile = path.join(dbDir, "records.bson");
    fs.writeFileSync(dumpFile, `dump-${db}`);
    checksumTargets.push(`${db}/records.bson`);
  }

  if (uploadsCopied) {
    fs.mkdirSync(path.join(root, "uploads"), { recursive: true });
    fs.writeFileSync(path.join(root, "uploads", "document.txt"), "upload-bytes");
    checksumTargets.push("uploads/document.txt");
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    uri: "mongodb://[REDACTED]@mongo:27017",
    databases,
    outDir: root,
    uploadsIncluded: uploadsCopied,
    uploadsCopied,
    schema: "cpmis-backup-v2",
  };
  fs.writeFileSync(path.join(root, "backup-manifest.json"), JSON.stringify(manifest, null, 2));
  checksumTargets.push("backup-manifest.json");

  const checksumLines = checksumTargets
    .sort()
    .map((rel) => `${sha256File(path.join(root, rel))}  ${rel}`);
  fs.writeFileSync(path.join(root, "checksums.sha256"), checksumLines.join("\n") + "\n");

  if (withCompletionMarker) {
    fs.writeFileSync(
      path.join(root, "BACKUP_COMPLETE.json"),
      JSON.stringify(
        {
          ok: true,
          completedAt: new Date().toISOString(),
          outDir: root,
          databases,
          uploadsIncluded: uploadsCopied,
          uploadsCopied,
          checksumsFile: "checksums.sha256",
          manifestFile: "backup-manifest.json",
        },
        null,
        2,
      ),
    );
  }

  return { root, manifest };
}

function rewriteChecksums(root: string) {
  const targets: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (rel === "checksums.sha256" || rel === "BACKUP_COMPLETE.json") continue;
      targets.push(rel);
    }
  }
  const lines = targets.sort().map((rel) => `${sha256File(path.join(root, rel))}  ${rel}`);
  fs.writeFileSync(path.join(root, "checksums.sha256"), lines.join("\n") + "\n");
}

function updateManifest(root: string, updates: Record<string, unknown>) {
  const manifestPath = path.join(root, "backup-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, ...updates }, null, 2));
  rewriteChecksums(root);
}

function updateCompletion(root: string, updates: Record<string, unknown>) {
  const completionPath = path.join(root, "BACKUP_COMPLETE.json");
  const complete = JSON.parse(fs.readFileSync(completionPath, "utf8"));
  fs.writeFileSync(completionPath, JSON.stringify({ ...complete, ...updates }, null, 2));
}

function runRestore(backupDir: string, extraArgs: string[] = []) {
  return spawnSync(process.execPath, [restoreScript, "--from", backupDir, "--dry-run", ...extraArgs], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30000,
  });
}

function runVerify(backupDir: string) {
  return spawnSync(process.execPath, [verifyScript, "--from", backupDir], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30000,
  });
}

describe("backup verification", () => {
  it("accepts a complete backup with matching checksums", () => {
    const { root } = writeBackupFixture();
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.databases).toEqual(["vertexa_admin"]);
    expect(result.checksums.entries).toBe(2);
    expect(result.checksums.verified).toBe(2);
    expect(result.checksums.files).toBe(2);
    expect(result.checksums.covered).toBe(2);
  });

  it("rejects a backup whose dump no longer matches its checksum", () => {
    const { root } = writeBackupFixture();
    fs.writeFileSync(path.join(root, "vertexa_admin", "records.bson"), "tampered");
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("checksum mismatch: vertexa_admin/records.bson");
  });

  it("rejects a backup without a completion marker", () => {
    const { root } = writeBackupFixture({ withCompletionMarker: false });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.includes("missing BACKUP_COMPLETE.json"))).toBe(true);
  });

  it("rejects a backup that records uploads but has no uploads directory", () => {
    const { root } = writeBackupFixture({ uploadsCopied: true });
    fs.rmSync(path.join(root, "uploads"), { recursive: true, force: true });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("manifest indicates uploads were copied but uploads/ directory is missing");
  });

  it("rejects an uploads directory that the manifest does not record", () => {
    const { root } = writeBackupFixture();
    fs.mkdirSync(path.join(root, "uploads"), { recursive: true });
    fs.writeFileSync(path.join(root, "uploads", "extra.txt"), "extra");
    rewriteChecksums(root);
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("uploads/ directory exists but manifest does not record copied uploads");
  });

  it("rejects files that are not covered by the checksum manifest", () => {
    const { root } = writeBackupFixture();
    fs.writeFileSync(path.join(root, "unlisted.txt"), "unexpected");
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("file is not covered by checksums: unlisted.txt");
  });

  it("rejects duplicate checksum entries", () => {
    const { root } = writeBackupFixture();
    const checksumsPath = path.join(root, "checksums.sha256");
    fs.appendFileSync(checksumsPath, fs.readFileSync(checksumsPath, "utf8"));
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("duplicate checksum entry: backup-manifest.json");
  });

  it("rejects an unsupported manifest schema", () => {
    const { root } = writeBackupFixture();
    updateManifest(root, { schema: "cpmis-backup-v1" });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('unsupported backup manifest schema: "cpmis-backup-v1"');
  });

  it("rejects unsafe database names in a manifest", () => {
    const { root } = writeBackupFixture();
    updateManifest(root, { databases: ["../escape"] });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain(
      "backup-manifest.json databases must be a non-empty array of unique safe database names",
    );
  });

  it("rejects database names that collide with backup layout entries", () => {
    const { root } = writeBackupFixture();
    updateManifest(root, { databases: ["uploads"] });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain(
      "backup-manifest.json databases must be a non-empty array of unique safe database names",
    );
  });

  it("rejects checksum paths containing parent directory traversal", () => {
    const { root } = writeBackupFixture();
    fs.appendFileSync(
      path.join(root, "checksums.sha256"),
      `${"a".repeat(64)}  vertexa_admin/../../escape\n`,
    );
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.includes("parent directory traversal"))).toBe(true);
  });

  it("rejects a manifest that leaks MongoDB credentials", () => {
    const { root } = writeBackupFixture();
    updateManifest(root, { uri: "mongodb://user:secret@mongo:27017/db" });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("backup-manifest.json uri must not contain credentials");
  });

  it("rejects uploadsCopied without uploadsIncluded", () => {
    const { root } = writeBackupFixture();
    updateManifest(root, { uploadsIncluded: false, uploadsCopied: true });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("backup-manifest.json uploadsCopied requires uploadsIncluded=true");
  });

  it("rejects completion markers with invalid file references", () => {
    const { root } = writeBackupFixture();
    updateCompletion(root, { checksumsFile: "other.sha256", manifestFile: "other.json" });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('BACKUP_COMPLETE.json checksumsFile must be "checksums.sha256"');
    expect(result.problems).toContain('BACKUP_COMPLETE.json manifestFile must be "backup-manifest.json"');
  });

  it("rejects completion markers that predate the manifest", () => {
    const { root, manifest } = writeBackupFixture();
    updateCompletion(root, {
      completedAt: new Date(Date.parse(manifest.createdAt) - 1000).toISOString(),
    });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("BACKUP_COMPLETE.json completedAt is before manifest createdAt");
  });

  it("rejects manifest and completion marker uploads mismatches", () => {
    const { root } = writeBackupFixture();
    updateCompletion(root, { uploadsIncluded: true, uploadsCopied: true });
    const result = verifyBackupDir(root);
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("manifest.uploadsIncluded does not match completion marker");
    expect(result.problems).toContain("manifest.uploadsCopied does not match completion marker");
  });
});

describe("verify-backup CLI", () => {
  it("exits 0 for a verified backup", () => {
    const { root } = writeBackupFixture();

    const result = runVerify(root);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("BACKUP VERIFICATION PASSED");
  });

  it("exits non-zero and lists problems for a tampered backup", () => {
    const { root } = writeBackupFixture();
    fs.writeFileSync(path.join(root, "vertexa_admin", "records.bson"), "tampered");

    const result = runVerify(root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BACKUP VERIFICATION FAILED");
    expect(result.stderr).toContain("checksum mismatch");
  });
});

describe("restore backup verification enforcement", () => {
  it("refuses to restore an unverified backup", () => {
    const { root } = writeBackupFixture();
    fs.writeFileSync(path.join(root, "vertexa_admin", "records.bson"), "tampered");

    const result = runRestore(root);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Refusing restore: backup verification failed");
    expect(result.stderr).toContain("checksum mismatch");
  });

  it("refuses to restore a backup with files missing from the checksum manifest", () => {
    const { root } = writeBackupFixture();
    fs.writeFileSync(path.join(root, "unlisted.txt"), "unexpected");

    const result = runRestore(root);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("file is not covered by checksums: unlisted.txt");
  });

  it("refuses to restore a backup with an invalid manifest", () => {
    const { root } = writeBackupFixture();
    updateManifest(root, { schema: "unknown-schema" });

    const result = runRestore(root);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('unsupported backup manifest schema: "unknown-schema"');
  });

  it("refuses a destructive restore before mongorestore runs when verification fails", () => {
    const { root } = writeBackupFixture({ withCompletionMarker: false });

    const result = spawnSync(
      process.execPath,
      [restoreScript, "--from", root, "--drop", "--confirm", "RESTORE"],
      { cwd: repoRoot, encoding: "utf8", timeout: 30000 },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Refusing restore: backup verification failed");
    expect(result.stdout).not.toContain("mongorestore");
  });

  it("allows a dry-run only after verification passes", () => {
    const { root } = writeBackupFixture();

    const result = runRestore(root);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Verification: passed");
    expect(result.stdout).toContain("Dry run complete.");
  });
});
