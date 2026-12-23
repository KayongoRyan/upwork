import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();

function read(rel: string) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

describe("resource management audit doc (Phase 5.3.2)", () => {
  const doc = read("docs/resource-management.md");
  const compose = read("docker-compose.yml");

  it("covers all compose services and key mounts/volumes", () => {
    const services = [
      "frontend",
      "api",
      "internal",
      "worker",
      "mongo",
      "prometheus",
      "grafana",
      "alertmanager",
      "mongo-init",
      "docker-stats-exporter",
    ];
    for (const svc of services) {
      expect(compose).toMatch(new RegExp(`^\\s{2}${svc}:`, "m"));
      expect(doc).toContain(`\`${svc}\``);
    }

    const volumes = [
      "mongo_data",
      "mongo_config",
      "prometheus_data",
      "grafana_data",
      "alertmanager_data",
      "uploads_data",
    ];
    for (const v of volumes) {
      expect(compose).toContain(`${v}:`);
      expect(doc).toContain(`\`${v}\``);
    }

    // Key mounts/tmpfs present in compose must be documented
    expect(compose).toContain("/app/.next/cache:size=64m");
    expect(doc).toContain("/app/.next/cache");
    expect(doc).toContain("/tmp:size=64m");
  });

  it("documents docker local logging defaults accurately and does not claim unbounded default rotation", () => {
    expect(doc).toContain("max-size=20m");
    expect(doc).toContain("max-file=5");
    expect(doc).toContain("100MiB");
    expect(doc).toMatch(/automatic rotation/i);
    expect(doc).not.toMatch(/no Docker log rotation/i);
    expect(doc).not.toMatch(/can grow unbounded and are not capped by compose/i);
    expect(doc).toMatch(/not unbounded by default/i);
  });

  it("keeps resource proposals provisional and separates observed vs estimate", () => {
    expect(doc).toMatch(/provisional/i);
    expect(doc).toMatch(/observed/i);
    expect(doc).toMatch(/estimate/i);
    expect(doc).toMatch(/No production load testing has been performed/i);
    expect(doc).toMatch(/WiredTiger cache/i);
  });

  it("does not claim cAdvisor alone provides complete host volume monitoring", () => {
    expect(doc).toMatch(/Not complete host volume monitoring/i);
    expect(doc).toMatch(/docker system df/i);
    expect(doc).toMatch(/WSL2|VHDX/i);
  });

  it("documents applied storage/retention bounds and read-only growth check", () => {
    expect(compose).toContain("--wiredTigerCacheSizeGB");
    expect(compose).toContain("--storage.tsdb.retention.size=2GB");
    expect(compose).toContain("--data.retention=120h");
    expect(compose).toContain("max-size: \"10m\"");
    expect(compose).toContain("max-file: \"5\"");
    expect(compose).toContain("compress: \"true\"");

    expect(fs.existsSync(path.join(root, "scripts/check-docker-storage.ps1"))).toBe(true);
    expect(doc).toContain("scripts/check-docker-storage.ps1");
    expect(doc).toMatch(/Remaining operational gaps/i);

    const policy = read("docs/storage-retention-operational-policy.md");
    expect(doc).toContain("docs/storage-retention-operational-policy.md");
    expect(policy).toMatch(/read-only/i);
    expect(policy).toMatch(/No destructive Docker cleanup/i);
  });

  it("separates local execution evidence from CI evidence", () => {
    const runbook = read("docs/resource-baseline-runbook.md");
    const workflow = read(".github/workflows/resource-baseline-validation.yml");
    expect(doc).toContain("scripts/validate-docker-baseline-runtime.ps1");
    expect(doc).toContain(".github/workflows/resource-baseline-validation.yml");
    expect(runbook).toContain("scripts/validate-docker-baseline-runtime.ps1");
    expect(runbook).toContain("-StopFile");
    expect(runbook).toMatch(/Local execution record/i);
    expect(runbook).toMatch(/A new Actions run is required/i);
    expect(workflow).toContain("collector-execution");
  });

  it("documents the actual worker job database and collection", () => {
    const runbook = read("docs/resource-baseline-runbook.md");
    const jobsSource = read("backend/internal_service/jobs.py");

    expect(compose).toContain("INTERNAL_SERVICE_MONGODB_DB: vertexa_internal");
    expect(jobsSource).toContain('self._jobs = db["internal_jobs"]');

    expect(runbook).toMatch(/getSiblingDB\(['"]vertexa_internal['"]\)/);
    expect(runbook).toContain("db.internal_jobs.aggregate");
    expect(runbook).toContain("db.internal_jobs.find");
    expect(runbook).toContain("getCollectionNames");
    expect(runbook).toContain("attemptsMade");
    expect(runbook).toContain("completedAt");

    expect(runbook).not.toContain("process.env.MONGODB_DB || 'cpmis'");
    expect(runbook).not.toContain("db.background_jobs");
    expect(runbook).not.toMatch(/status: \{ \$in: \["pending"/);
    expect(runbook).not.toContain("finishedAt:1");
  });

  it("explicitly targets the internal database in Mongo measurement commands", () => {
    const runbook = read("docs/resource-baseline-runbook.md");

    expect(runbook).toContain(
      "db = db.getSiblingDB('vertexa_internal'); JSON.stringify(db.stats())"
    );
    expect(runbook).not.toContain(
      'mongosh --quiet --eval "JSON.stringify(db.stats())"'
    );
  });

  it("uses runnable PowerShell syntax-check commands in the runbook", () => {
    const runbook = read("docs/resource-baseline-runbook.md");

    expect(runbook).not.toMatch(/exit 1\}; "SYNTAX_OK"/);
    expect(runbook).toContain('Write-Output "SYNTAX_OK"');
  });

  it("does not present the idle baseline as workload evidence", () => {
    const runbook = read("docs/resource-baseline-runbook.md");

    expect(doc).toMatch(/workload scenarios have \*\*not\*\* been executed/i);
    expect(runbook).toMatch(/idle baseline only/i);
    expect(runbook).toMatch(/Not executed:\*\* representative BOQ processing/i);
    expect(runbook).toContain("no workload-behavior or load-test evidence yet");
  });

  it("keeps raw baseline artifacts out of git and points to a sanitized summary", () => {
    const runbook = read("docs/resource-baseline-runbook.md");
    const summary = read("docs/resource-baseline-idle-summary-2026-12-19.md");
    const gitignore = read(".gitignore");

    expect(gitignore).toContain("artifacts/resource-baseline/");
    expect(doc).toContain("docs/resource-baseline-idle-summary-2026-12-19.md");
    expect(runbook).toContain("docs/resource-baseline-idle-summary-2026-12-19.md");
    expect(runbook).toMatch(/gitignored/i);
    expect(summary).toMatch(/sanitized/i);
    expect(summary).toMatch(/idle baseline only/i);
    expect(summary).not.toContain("PLUTO");
    expect(summary).not.toContain("C:\\\\dev\\\\upwork");
    expect(summary).not.toContain("cloudlane");
    expect(summary).not.toContain("norf");
  });

  it("keeps workload characterization runbook grounded and safe", () => {
    const workload = read("docs/workload-characterization-runbook.md");

    expect(workload).toContain("/api/v1/health");
    expect(workload).toContain("/api/v1/health/ready");
    expect(workload).not.toContain("/api/v1/health/live");
    expect(workload).toMatch(/liveness/i);
    expect(workload).toMatch(/readiness/i);

    expect(workload).toContain("ConvertTo-Json -Compress");
    expect(workload).toContain("--data-binary \"$body\"");
    expect(workload).not.toContain('{\\"portal\\":\\"$portal\\"');

    expect(workload).toMatch(/sequential request sample/i);
    expect(workload).toMatch(/not a concurrency benchmark/i);
    expect(workload).toMatch(/successful_requests` is 0/i);

    expect(workload).toContain("vertexa_internal.internal_jobs");
    expect(workload).toContain("attemptsMade");
    expect(workload).toContain("$runStartUtc");
    expect(workload).not.toContain("2026-01-01T00:00:00Z");

    expect(workload).toMatch(/at least three independent runs/i);
    expect(workload).toMatch(/C1 — Controlled concurrency/i);
    expect(workload).toMatch(/BLOCKED by default/i);
  });
});
