import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();

function read(p: string) {
  return fs.readFileSync(path.join(root, p), "utf8");
}

function exists(p: string) {
  return fs.existsSync(path.join(root, p));
}

function dockerComposeProdConfig(): any {
  const tempEnvPath = path.join(os.tmpdir(), `cpmis-compose-env-${process.pid}-${Date.now()}.env`);
  const tempProdEnvPath = path.join(os.tmpdir(), `cpmis-compose-mongo-prod-${process.pid}-${Date.now()}.env`);
  const envFileArg = fs.existsSync(path.join(root, ".env.docker")) ? [".env.docker"] : [tempEnvPath];
  if (!fs.existsSync(path.join(root, ".env.docker"))) {
    fs.writeFileSync(tempEnvPath, "NODE_ENV=development\nINTERNAL_SERVICE_KEY=ci-placeholder\n", "utf8");
  }
  fs.writeFileSync(
    tempProdEnvPath,
    "PROD_MONGODB_URI=mongodb://cpmis_app:ci-password@mongo:27017/?replicaSet=cpmis-rs&tls=true&tlsCAFile=/run/secrets/mongo_ca_pem\n" +
      "PROD_INTERNAL_SERVICE_MONGODB_URI=mongodb://cpmis_app:ci-password@mongo:27017/?replicaSet=cpmis-rs&tls=true&tlsCAFile=/run/secrets/mongo_ca_pem\n",
    "utf8",
  );

  const secretsDir = path.join(root, "secrets");
  const createdSecrets: string[] = [];
  const requiredSecrets = [
    "internal_service_key",
    "grafana_admin_password",
    "alertmanager_smtp_password",
    "mongo_keyfile",
    "mongo_server_pem",
    "mongo_ca_pem",
    "mongo_admin_password",
    "mongo_app_password",
    "mongo_backup_password",
    "mongo_monitor_password",
  ];
  if (!fs.existsSync(secretsDir)) fs.mkdirSync(secretsDir, { recursive: true });
  for (const name of requiredSecrets) {
    const p = path.join(secretsDir, name);
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, "ci-placeholder-secret\n", "utf8");
      createdSecrets.push(p);
    }
  }

  try {
    const out = execFileSync(
      "docker",
      [
        "compose",
        "-f",
        "docker-compose.yml",
        "-f",
        "docker-compose.mongo-prod.yml",
        "--env-file",
        envFileArg[0],
        "--env-file",
        tempProdEnvPath,
        "config",
        "--format",
        "json",
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return JSON.parse(out);
  } finally {
    for (const p of createdSecrets) {
      try {
        fs.unlinkSync(p);
      } catch {}
    }
    try {
      if (fs.existsSync(tempEnvPath)) fs.unlinkSync(tempEnvPath);
    } catch {}
    try {
      if (fs.existsSync(tempProdEnvPath)) fs.unlinkSync(tempProdEnvPath);
    } catch {}
  }
}

describe("MongoDB production hardening (Finding 3)", () => {
  it("defines hardened overlay with no public port and secure mongod launcher", () => {
    const overlay = read("docker-compose.mongo-prod.yml");
    expect(overlay).toMatch(/ports:\s*!reset\s*\[\]/);
    expect(overlay).toMatch(/mongod-secure\.sh/);
    expect(overlay).toMatch(/healthcheck\.sh/);
    expect(overlay).toMatch(/mongo_keyfile/);
    expect(overlay).toMatch(/mongo_server_pem/);
    expect(overlay).toMatch(/mongo_ca_pem/);
    expect(overlay).not.toMatch(/27017:27017/);
  });

  it("stages secrets with least privilege and drops mongod to mongodb user", () => {
    const script = read("docker/mongo/mongod-secure.sh");
    expect(script).toMatch(/cp \/run\/secrets\/mongo_keyfile \/tmp\/mongo-keyfile/);
    expect(script).toMatch(/chmod 400/);
    expect(script).toMatch(/chown mongodb:mongodb/);
    expect(script).toMatch(/exec gosu mongodb:mongodb/);
    expect(script).toMatch(/--auth/);
    expect(script).toMatch(/--tlsMode requireTLS/);
    expect(script).toMatch(/--keyFile \/tmp\/mongo-keyfile/);
  });

  it("creates least-privilege MongoDB users and supports 3-member topology config", () => {
    const init = read("docker/mongo/init-secure-replica.mjs");
    expect(init).toMatch(/cpmis_root/);
    expect(init).toMatch(/cpmis_app/);
    expect(init).toMatch(/cpmis_backup/);
    expect(init).toMatch(/cpmis_monitor/);
    expect(init).toMatch(/readWrite/);
    expect(init).toMatch(/role: "backup"/);
    expect(init).toMatch(/role: "restore"/);
    expect(init).toMatch(/clusterMonitor/);
    expect(init).toMatch(/MONGO_REPLICA_HOSTS/);
    expect(init).toMatch(/vertexa_internal/);
  });

  it("ships backup/restore tooling and production docs", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts["backup:mongo:prod"]).toMatch(/mongo-prod-backup\.mjs/);
    expect(pkg.scripts["restore:mongo:prod"]).toMatch(/--restore/);

    const backup = read("backend/scripts/mongo-prod-backup.mjs");
    expect(backup).toMatch(/cpmis-backup-v2/);
    expect(backup).toMatch(/verifyBackupDir/);
    expect(backup).toMatch(/--ssl/);
    expect(backup).toMatch(/sslCAFile \/run\/secrets\/mongo_ca_pem/);
    expect(backup).toMatch(/cpmis_backup/);

    const doc = read("docs/mongodb-production.md");
    expect(doc).toMatch(/not fully production-ready for availability/i);
    expect(doc).toMatch(/3-member replica set/i);
    expect(doc).toMatch(/Never publish 27017/i);
    expect(doc).toMatch(/least-privilege/i);
    expect(doc).toMatch(/backup:mongo:prod/);
    expect(doc).toMatch(/restore:mongo:prod/);
    expect(doc).toMatch(/docker-compose\.mongo-replica\.yml/);
    expect(doc).toMatch(/cpmis-mongo-alerts\.yml/);

    const recovery = read("docs/backup-recovery.md");
    expect(recovery).toMatch(/mongo-prod-backup\.mjs/);
    expect(recovery).toMatch(/docker-compose\.mongo-prod\.yml/);

    const envExample = read(".env.docker.example");
    expect(envExample).toMatch(/docker-compose\.mongo-prod\.yml/);
    expect(envExample).toMatch(/docker-compose\.mongo-replica\.yml/);
    expect(envExample).toMatch(/prod-env\.mjs/);

    expect(exists("docker-compose.mongo-member.yml")).toBe(true);
    expect(exists("docker-compose.mongo-rs-init.yml")).toBe(true);
    expect(read("scripts/check-mongo-production-readiness.mjs")).toMatch(/PROD_MONGODB_URI/);
  });

  it("effective prod overlay config removes mongo host port and injects TLS CA + app URI", () => {
    const cfg = dockerComposeProdConfig();
    const mongo = cfg.services?.mongo;
    const api = cfg.services?.api;
    const internal = cfg.services?.internal;
    const worker = cfg.services?.worker;
    const init = cfg.services?.["mongo-init"];

    expect(mongo.ports ?? []).toEqual([]);
    const mongoCommand = Array.isArray(mongo.command) ? mongo.command.join(" ") : String(mongo.command);
    expect(mongoCommand).toMatch(/mongod-secure\.sh/);
    expect(JSON.stringify(mongo.secrets)).toMatch(/mongo_keyfile/);
    expect(JSON.stringify(mongo.secrets)).toMatch(/mongo_server_pem/);
    expect(JSON.stringify(mongo.secrets)).toMatch(/mongo_ca_pem/);

    expect(init.network_mode).toBe("service:mongo");
    expect(init.user).toBe("0:0");
    expect(JSON.stringify(init.secrets)).toMatch(/mongo_admin_password/);
    expect(JSON.stringify(init.secrets)).toMatch(/mongo_app_password/);

    for (const svc of [api, internal, worker]) {
      expect(String(svc.environment?.MONGODB_URI || "")).toMatch(/^mongodb:\/\/cpmis_app:/);
      expect(String(svc.environment?.MONGODB_URI || "")).toMatch(/tls=true/);
      expect(String(svc.environment?.MONGODB_URI || "")).toMatch(/tlsCAFile=\/run\/secrets\/mongo_ca_pem/);
      expect(JSON.stringify(svc.secrets)).toMatch(/mongo_ca_pem/);
    }
    expect(String(internal.environment?.INTERNAL_SERVICE_MONGODB_URI || "")).toMatch(/^mongodb:\/\/cpmis_app:/);
    expect(String(worker.environment?.INTERNAL_SERVICE_MONGODB_URI || "")).toMatch(/^mongodb:\/\/cpmis_app:/);
  });
});
