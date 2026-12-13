import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyRetention, listBackupDirs } from "../../backend/scripts/lib/backup-retention.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeBase() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cpmis-retention-"));
  tempDirs.push(base);
  return base;
}

function makeBackupDir(
  base: string,
  name: string,
  { manifest = true, complete = true, ageDays = 0 } = {},
) {
  const full = path.join(base, name);
  fs.mkdirSync(full, { recursive: true });
  const touched = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  if (manifest) {
    const file = path.join(full, "backup-manifest.json");
    fs.writeFileSync(file, "{}");
    fs.utimesSync(file, touched, touched);
  }
  if (complete) {
    const file = path.join(full, "BACKUP_COMPLETE.json");
    fs.writeFileSync(file, "{}");
    fs.utimesSync(file, touched, touched);
  }
  fs.utimesSync(full, touched, touched);
  return full;
}

describe("backup retention safety", () => {
  it("does nothing when retention is not configured", () => {
    const base = makeBase();
    const keep = makeBackupDir(base, "2026-01-01", { complete: false });

    const result = applyRetention(base, { outDir: keep, retainDays: 0, retainCount: 0 });

    expect(result).toEqual({ deleted: [], skipped: [] });
    expect(fs.existsSync(keep)).toBe(true);
  });

  it("keeps only the newest N backups with retain-count", () => {
    const base = makeBase();
    const oldest = makeBackupDir(base, "2026-01-01", { ageDays: 40 });
    const older = makeBackupDir(base, "2026-01-02", { ageDays: 30 });
    const newer = makeBackupDir(base, "2026-01-03", { ageDays: 20 });
    const newest = makeBackupDir(base, "2026-01-04", { ageDays: 10 });

    const result = applyRetention(base, { retainCount: 2 });

    expect(result.deleted.sort()).toEqual([oldest, older].sort());
    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(older)).toBe(false);
    expect(fs.existsSync(newer)).toBe(true);
    expect(fs.existsSync(newest)).toBe(true);
  });

  it("deletes only backups older than retain-days", () => {
    const base = makeBase();
    const old = makeBackupDir(base, "2026-01-01", { ageDays: 40 });
    const recent = makeBackupDir(base, "2026-01-02", { ageDays: 5 });

    const result = applyRetention(base, { retainDays: 30 });

    expect(result.deleted).toEqual([old]);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
  });

  it("never deletes the backup currently being written", () => {
    const base = makeBase();
    const current = makeBackupDir(base, "2026-01-01-current", { ageDays: 90 });
    const other = makeBackupDir(base, "2026-01-02", { ageDays: 80 });
    makeBackupDir(base, "2026-01-03", { ageDays: 1 });

    const result = applyRetention(base, { outDir: current, retainCount: 1 });

    expect(fs.existsSync(current)).toBe(true);
    expect(result.skipped).toEqual([{ path: current, reason: "current-backup" }]);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("skips directories that do not look like backup sets", () => {
    const base = makeBase();
    const notBackup = makeBackupDir(base, "random-folder", { manifest: false, complete: false, ageDays: 100 });
    makeBackupDir(base, "2026-01-01", { ageDays: 1 });

    const result = applyRetention(base, { retainCount: 1 });

    expect(fs.existsSync(notBackup)).toBe(true);
    expect(result.deleted).toEqual([]);
    expect(result.skipped).toEqual([
      { path: notBackup, reason: "missing-manifest-and-completion-marker" },
    ]);
  });

  it("treats a directory with only a completion marker as a backup set", () => {
    const base = makeBase();
    const partial = makeBackupDir(base, "2026-01-01", { manifest: false, ageDays: 100 });
    makeBackupDir(base, "2026-01-02", { ageDays: 1 });

    const result = applyRetention(base, { retainCount: 1 });

    expect(result.deleted).toEqual([partial]);
    expect(fs.existsSync(partial)).toBe(false);
  });

  it("does not delete anything during a dry run", () => {
    const base = makeBase();
    const old = makeBackupDir(base, "2026-01-01", { ageDays: 100 });
    makeBackupDir(base, "2026-01-02", { ageDays: 1 });

    const result = applyRetention(base, { retainCount: 1, dryRun: true });

    expect(result).toEqual({ deleted: [], skipped: [] });
    expect(fs.existsSync(old)).toBe(true);
  });

  it("ignores files at the backup base and a missing base", () => {
    const base = makeBase();
    fs.writeFileSync(path.join(base, "backup-last-result.json"), "{}");
    const old = makeBackupDir(base, "2026-01-01", { ageDays: 100 });
    makeBackupDir(base, "2026-01-02", { ageDays: 1 });

    const result = applyRetention(base, { retainCount: 1 });

    expect(result.deleted).toEqual([old]);
    expect(fs.existsSync(path.join(base, "backup-last-result.json"))).toBe(true);
    expect(applyRetention(path.join(base, "missing"), { retainCount: 1 })).toEqual({
      deleted: [],
      skipped: [],
    });
  });

  it("orders candidates by manifest mtime", () => {
    const base = makeBase();
    makeBackupDir(base, "a", { ageDays: 10 });
    makeBackupDir(base, "b", { ageDays: 30 });

    expect(listBackupDirs(base).map((d) => d.name)).toEqual(["b", "a"]);
  });
});
