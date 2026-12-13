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
