import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const root = process.cwd();
const promImage = "prom/prometheus:v2.54.1";
const rulesDir = path.join(root, "docker/prometheus/rules");
const testsDir = path.join(root, "docker/prometheus/rule-tests");
const promCfg = path.join(root, "docker/prometheus/prometheus.yml");

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function ensureSecret(name) {
  const real = path.join(root, "secrets", name);
  if (fs.existsSync(real)) return { file: real, cleanup: null };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpmis-promtool-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, "placeholder-validation-secret", { encoding: "utf8" });
  return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const mode = process.argv[2] || "all";
const key = ensureSecret("internal_service_key");

try {
  if (mode === "config" || mode === "all") {
    run("docker", [
      "run", "--rm",
      "-v", `${promCfg}:/etc/prometheus/prometheus.yml:ro`,
      "-v", `${rulesDir}:/etc/prometheus/rules:ro`,
      "-v", `${key.file}:/run/secrets/internal_service_key:ro`,
      "--entrypoint", "promtool",
      promImage,
      "check", "config", "/etc/prometheus/prometheus.yml",
    ]);
  }
  if (mode === "rules" || mode === "all") {
    run("docker", [
      "run", "--rm",
      "-v", `${rulesDir}:/etc/prometheus/rules:ro`,
      "--entrypoint", "promtool",
      promImage,
      "check", "rules", "/etc/prometheus/rules/cpmis-alerts.yml",
    ]);
  }
  if (mode === "test" || mode === "all") {
    run("docker", [
      "run", "--rm",
      "-v", `${rulesDir}:/etc/prometheus/rules:ro`,
      "-v", `${testsDir}:/etc/prometheus/rule-tests:ro`,
      "--entrypoint", "promtool",
      promImage,
      "test", "rules", "/etc/prometheus/rule-tests/cpmis-alerts.test.yml",
    ]);
  }
} finally {
  if (key.cleanup) key.cleanup();
}
