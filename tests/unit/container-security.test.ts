import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();

function read(p: string) {
  return fs.readFileSync(path.join(root, p), "utf8");
}

function dockerComposeConfig(): any {
  // Reproducible in clean checkout: do not require real .env.docker or real secrets.
  // Create only missing temp placeholders and clean them up.
  const tempEnvPath = path.join(os.tmpdir(), `cpmis-compose-env-${process.pid}-${Date.now()}.env`);
  const envFileArg = fs.existsSync(path.join(root, ".env.docker"))
    ? [".env.docker"]
    : [tempEnvPath];
  if (!fs.existsSync(path.join(root, ".env.docker"))) {
    fs.writeFileSync(tempEnvPath, "NODE_ENV=development\nINTERNAL_SERVICE_KEY=ci-placeholder\n", "utf8");
  }

  const secretsDir = path.join(root, "secrets");
  const createdSecrets: string[] = [];
  const requiredSecrets = ["internal_service_key", "grafana_admin_password", "alertmanager_smtp_password"];
  if (!fs.existsSync(secretsDir)) fs.mkdirSync(secretsDir, { recursive: true });
  for (const name of requiredSecrets) {
    const p = path.join(secretsDir, name);
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, "ci-placeholder-secret\n", "utf8");
      createdSecrets.push(p);
    }
  }

  try {
    const out = execFileSync("docker", ["compose", "--env-file", envFileArg[0], "config", "--format", "json"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out);
  } finally {
    for (const p of createdSecrets) {
      try { fs.unlinkSync(p); } catch {}
    }
    try { if (fs.existsSync(tempEnvPath)) fs.unlinkSync(tempEnvPath); } catch {}
  }
}

describe("container security hardening (Phase 5.3.1)", () => {
  it("dockerignore excludes secrets and local sensitive files", () => {
    const lines = read(".dockerignore").split(/\r?\n/).map((s) => s.trim());
    for (const required of ["secrets/", ".env", ".env.*", "*.pem"]) {
      expect(lines).toContain(required);
    }
    expect(lines.some((l) => l === "backups" || l === "backups/")).toBe(true);
  });

  it("application Dockerfiles declare a non-root runtime USER", () => {
    const checks: Array<[string, RegExp]> = [
      ["Dockerfile", /^USER\s+nextjs\s*$/m],
      ["backend/Dockerfile", /^USER\s+appuser\s*$/m],
      ["backend/internal_service/Dockerfile", /^USER\s+app\s*$/m],
    ];
    for (const [file, re] of checks) {
      const content = read(file);
      expect(content).toMatch(re);
      const userLines = content.split(/\r?\n/).filter((l) => l.trim().toUpperCase().startsWith("USER "));
      expect(userLines[userLines.length - 1]).toMatch(re);
    }
  });

  it("compose services use expected security hardening (effective config)", () => {
    const cfg = dockerComposeConfig();
    const services = cfg.services || {};

    const hardened = ["frontend", "api", "internal", "worker", "mongo-init", "prometheus", "alertmanager", "grafana"];
    for (const name of hardened) {
      const svc = services[name];
      expect(svc, `missing service ${name}`).toBeTruthy();
      expect(svc.privileged).not.toBe(true);
      expect(svc.cap_add || []).toEqual([]);
      expect(svc.security_opt || []).toContain("no-new-privileges:true");
      expect(svc.cap_drop || []).toContain("ALL");
      expect(svc.read_only).toBe(true);
      const tmpfs = (svc.tmpfs || []).map(String);
      expect(tmpfs.some((t: string) => t === "/tmp" || t.startsWith("/tmp:"))).toBe(true);
    }

    // mongo-init overrides mongo image entrypoint (bypasses gosu drop) so it must run as explicit non-root user.
    expect(String(services["mongo-init"].user || "")).toBe("mongodb");

    // Mongo main service exception: official entrypoint needs to chown/drop privileges; do not force read_only/cap_drop/user.
    const mongo = services.mongo;
    expect(mongo).toBeTruthy();
    expect(mongo.privileged).not.toBe(true);
    expect(mongo.cap_add || []).toEqual([]);
    expect(mongo.read_only).not.toBe(true);
    expect(mongo.cap_drop || []).toEqual([]);
    expect(mongo.user).toBeUndefined();
  });

  it("writable/runtime mounts are explicitly configured", () => {
    const cfg = dockerComposeConfig();
    const services = cfg.services || {};
    const mount = (name: string) => (services[name].volumes || []).map((v: any) => ({ ...v }));

    const apiMounts = mount("api");
    expect(apiMounts.some((v: any) => v.target === "/app/data/uploads" && v.type === "volume")).toBe(true);
    const frontendMounts = mount("frontend");
    expect(frontendMounts.some((v: any) => v.target === "/app/data/uploads" && v.type === "volume")).toBe(true);

    // Next.js image optimizer cache (specific writable path; rootfs remains read-only)
    const frontendTmpfs = (services.frontend.tmpfs || []).map(String);
    expect(frontendTmpfs.some((t: string) => t === "/app/.next/cache" || t.startsWith("/app/.next/cache:") || t === "/app/.next/cache/images" || t.startsWith("/app/.next/cache/images:"))).toBe(true);

    const mongoMounts = mount("mongo");
    expect(mongoMounts.some((v: any) => v.target === "/data/db")).toBe(true);
    expect(mongoMounts.some((v: any) => v.target === "/data/configdb")).toBe(true);

    const promMounts = mount("prometheus");
    expect(promMounts.some((v: any) => v.target === "/prometheus" && v.type === "volume")).toBe(true);
    expect(promMounts.some((v: any) => v.target === "/etc/prometheus/prometheus.yml" && v.read_only === true)).toBe(true);
    expect(promMounts.some((v: any) => v.target === "/etc/prometheus/rules" && v.read_only === true)).toBe(true);

    const grafanaMounts = mount("grafana");
    expect(grafanaMounts.some((v: any) => v.target === "/var/lib/grafana" && v.type === "volume")).toBe(true);
    expect(grafanaMounts.some((v: any) => v.target === "/etc/grafana/provisioning" && v.read_only === true)).toBe(true);
    expect(grafanaMounts.some((v: any) => v.target === "/var/lib/grafana/dashboards" && v.read_only === true)).toBe(true);

    const amMounts = mount("alertmanager");
    expect(amMounts.some((v: any) => v.target === "/alertmanager" && v.type === "volume")).toBe(true);
    expect(amMounts.some((v: any) => v.target === "/etc/alertmanager/alertmanager.yml" && v.read_only === true)).toBe(true);

    const mongoInitMounts = mount("mongo-init");
    expect(mongoInitMounts.some((v: any) => v.target === "/docker/mongo/init-replica.mjs" && v.read_only === true)).toBe(true);
  });
});
