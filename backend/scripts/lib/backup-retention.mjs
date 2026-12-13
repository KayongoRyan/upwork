import fs from "node:fs";
import path from "node:path";

/** List candidate backup directories with their manifest/completion state. */
export function listBackupDirs(base) {
  if (!fs.existsSync(base)) return [];
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const full = path.join(base, d.name);
      const manifest = path.join(full, "backup-manifest.json");
      const complete = path.join(full, "BACKUP_COMPLETE.json");
      let mtime = fs.statSync(full).mtimeMs;
      try {
        if (fs.existsSync(manifest)) mtime = fs.statSync(manifest).mtimeMs;
      } catch {}
      return {
        name: d.name,
        full,
        hasManifest: fs.existsSync(manifest),
        hasComplete: fs.existsSync(complete),
        mtime,
      };
    })
    .sort((a, b) => a.mtime - b.mtime);
}

/**
 * Apply retention without ever deleting non-backup directories or the backup
 * that is currently being written. A directory is only eligible when it has a
 * manifest or completion marker, and the current backup is always skipped.
 */
export function applyRetention(base, { outDir = "", retainDays = 0, retainCount = 0, dryRun = false } = {}) {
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
    if (!d.hasManifest && !d.hasComplete) {
      skipped.push({ path: d.full, reason: "missing-manifest-and-completion-marker" });
      continue;
    }
    if (outDir && path.resolve(d.full) === path.resolve(outDir)) {
      skipped.push({ path: d.full, reason: "current-backup" });
      continue;
    }
    fs.rmSync(d.full, { recursive: true, force: true });
    deleted.push(d.full);
  }
  return { deleted, skipped };
}
