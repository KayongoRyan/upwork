import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const root = process.cwd();
const image = "prom/alertmanager:v0.27.0";
const config = path.join(root, "docker/alertmanager/alertmanager.yml");

function ensureSecret(name) {
  const real = path.join(root, "secrets", name);
  if (fs.existsSync(real)) return { file: real, cleanup: null };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpmis-amtool-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, "placeholder-validation-secret", { encoding: "utf8" });
  return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const secret = ensureSecret("alertmanager_smtp_password");
try {
  const r = spawnSync("docker", [
    "run", "--rm",
    "-v", `${config}:/etc/alertmanager/alertmanager.yml:ro`,
    "-v", `${secret.file}:/run/secrets/alertmanager_smtp_password:ro`,
    "--entrypoint", "amtool",
    image,
    "check-config", "/etc/alertmanager/alertmanager.yml",
  ], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) process.exit(r.status ?? 1);
} finally {
  if (secret.cleanup) secret.cleanup();
}
