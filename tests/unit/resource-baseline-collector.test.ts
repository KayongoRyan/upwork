import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const script = fs.readFileSync(path.join(root, "scripts/collect-docker-baseline.ps1"), "utf8");

describe("resource baseline collector script (Phase 5.3.2)", () => {
  it("exposes required parameters and read-only behavior", () => {
    for (const token of [
      "[int]$IntervalSeconds",
      "[int]$DurationMinutes",
      "[string]$OutputPath",
      "[string[]]$Services",
      "[switch]$Once",
      "[switch]$SkipDockerSystemDf",
      "[string]$StopFile",
      "\"stats\", \"--no-stream\", \"--format\", \"{{json .}}\"",
      "\"inspect\"",
      "\"system\", \"df\"",
    ]) {
      expect(script).toContain(token);
    }

    // No destructive operations.
    expect(script).not.toMatch(/\bdocker\s+(compose\s+down|system\s+prune|volume\s+rm|rm\b|rmi\b|builder\s+prune)\b/i);
    expect(script).not.toMatch(/\bRemove-Item\b/i);
  });

  it("defines expected CSV columns and metadata outputs", () => {
    const expectedColumns = [
      "timestamp",
      "sample_index",
      "container_name",
      "compose_service",
      "status",
      "running",
      "restarting",
      "oom_killed",
      "restart_count",
      "cpu_percent",
      "mem_usage",
      "mem_percent",
      "net_io",
      "block_io",
      "pids",
    ];
    for (const col of expectedColumns) {
      expect(script).toContain(col);
    }
    expect(script).toContain(".system-df.csv");
    expect(script).toContain(".meta.json");
  });

  it("does not export secrets or container env", () => {
    expect(script).not.toMatch(/Config\.Env/);
    expect(script).not.toMatch(/--show-secrets|password/i);
    expect(script).not.toMatch(/INTERNAL_SERVICE_KEY|MONGODB_URI|SUPABASE|GRAFANA_ADMIN_PASSWORD/);
  });

  it("does not write machine-identifying fields into metadata", () => {
    expect(script).not.toContain("hostname");
    expect(script).not.toContain("COMPUTERNAME");
    expect(script).toContain("GetFileName($OutputPath)");
    expect(script).toContain("GetFileName($dfOutputPath)");
  });

  it("ships a local execution harness for the reported issue areas", () => {
    const validator = fs.readFileSync(path.join(root, "scripts/validate-docker-baseline-runtime.ps1"), "utf8");
    for (const token of [
      "docker inspect",
      "docker stats",
      "multiple samples",
      "docker system df --format json fallback",
      "metadata JSON was written after interruption",
      "EXECUTION_HARNESS_PASS",
      "-StopFile",
      'exec "`$REAL_DOCKER" "`$@"',
    ]) {
      expect(validator).toContain(token);
    }
    expect(validator).not.toMatch(/\bdocker\s+(compose\s+down|system\s+prune|volume\s+rm|rm\b|rmi\b)\b/i);
  });

  it("defines CI that executes PowerShell and real Docker output", () => {
    const workflow = fs.readFileSync(
      path.join(root, ".github/workflows/resource-baseline-validation.yml"),
      "utf8"
    );
    expect(workflow).toContain("npm ci --legacy-peer-deps --ignore-scripts");
    expect(workflow).toContain("runs-on: windows-latest");
    expect(workflow).toContain("runs-on: ubuntu-latest");
    expect(workflow).toContain("docker info");
    expect(workflow).toContain("docker run -d --name cpmis-ci-running");
    expect(workflow).toContain("docker run --name cpmis-ci-stopped");
    expect(workflow).toContain("./scripts/validate-docker-baseline-runtime.ps1");
  });
});
