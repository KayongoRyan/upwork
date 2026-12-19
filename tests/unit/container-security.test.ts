import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const root = process.cwd();

function read(p: string) {
  return fs.readFileSync(path.join(root, p), "utf8");
}

function dockerComposeConfig(): any {
  const out = execSync("docker compose --env-file .env.docker config --format json", {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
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
      // USER must appear after copy/run setup and be the final runtime user (last USER wins).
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

    // Mongo exception: official entrypoint needs to chown/drop privileges; do not force read_only/cap_drop.
    const mongo = services.mongo;
    expect(mongo).toBeTruthy();
    expect(mongo.privileged).not.toBe(true);
    expect(mongo.cap_add || []).toEqual([]);
    expect(mongo.read_only).not.toBe(true);
    expect(mongo.cap_drop || []).toEqual([]);
  });

  it("writable/runtime mounts are explicitly configured", () => {
    const cfg = dockerComposeConfig();
    const services = cfg.services || {};
    const mount = (name: string) => (services[name].volumes || []).map((v: any) => ({ ...v }));

    const apiMounts = mount("api");
    expect(apiMounts.some((v: any) => v.target === "/app/data/uploads" && v.type === "volume")).toBe(true);
    const frontendMounts = mount("frontend");
    expect(frontendMounts.some((v: any) => v.target === "/app/data/uploads" && v.type === "volume")).toBe(true);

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
