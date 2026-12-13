import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportBackupResult } from "../../backend/scripts/lib/backup-report.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeBase() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cpmis-backup-report-"));
  tempDirs.push(base);
  return base;
}

const result = {
  ok: false,
  type: "cpmis-backup",
  uri: "mongodb://[REDACTED]@mongo:27017",
  databases: ["vertexa_admin"],
  error: { message: "mongodump exited with status 1" },
};

describe("backup result reporting", () => {
  it("persists the last result without a webhook", async () => {
    const base = makeBase();
    const fetchImpl = vi.fn();

    const outcome = await reportBackupResult(result, { outBase: base, fetchImpl });

    const file = path.join(base, "backup-last-result.json");
    expect(outcome).toEqual({ written: true, webhook: "skipped" });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(result);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not write a result file during a dry run", async () => {
    const base = makeBase();

    const outcome = await reportBackupResult(result, { outBase: base, dryRun: true });

    expect(outcome).toEqual({ written: false, webhook: "skipped" });
    expect(fs.existsSync(path.join(base, "backup-last-result.json"))).toBe(false);
  });

  it("posts the result to the configured webhook", async () => {
    const base = makeBase();
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 204 });

    const outcome = await reportBackupResult(result, {
      outBase: base,
      reportWebhook: "https://hooks.example.com/backup",
      fetchImpl,
    });

    expect(outcome).toEqual({ written: true, webhook: "delivered" });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://hooks.example.com/backup",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(result),
      }),
    );
  });

  it("logs but does not throw when the webhook returns an error status", async () => {
    const base = makeBase();
    const log = { error: vi.fn() };
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503 });

    const outcome = await reportBackupResult(result, {
      outBase: base,
      reportWebhook: "https://hooks.example.com/backup",
      fetchImpl,
      log,
    });

    expect(outcome).toEqual({ written: true, webhook: "failed" });
    expect(log.error).toHaveBeenCalledWith("Backup report webhook failed: HTTP 503");
    expect(fs.existsSync(path.join(base, "backup-last-result.json"))).toBe(true);
  });

  it("logs but does not throw when the webhook request fails", async () => {
    const base = makeBase();
    const log = { error: vi.fn() };
    const fetchImpl = vi.fn().mockRejectedValue(new Error("network down"));

    const outcome = await reportBackupResult(result, {
      outBase: base,
      reportWebhook: "https://hooks.example.com/backup",
      fetchImpl,
      log,
    });

    expect(outcome).toEqual({ written: true, webhook: "failed" });
    expect(log.error).toHaveBeenCalledWith("Backup report webhook failed: network down");
  });
});
