#!/usr/bin/env node
/**
 * Generate the authenticated TLS MongoDB URI env file for docker-compose.mongo-prod.yml.
 * Reads secrets/mongo_app_password and writes .env.docker.mongo-prod (gitignored, 0600):
 *   PROD_MONGODB_URI=mongodb://cpmis_app:<url-encoded-secret>@mongo:27017/?replicaSet=cpmis-rs&tls=true&tlsCAFile=/run/secrets/mongo_ca_pem
 *   PROD_INTERNAL_SERVICE_MONGODB_URI=<same>
 *
 * Usage:
 *   node docker/mongo/prod-env.mjs
 *   docker compose -f docker-compose.yml -f docker-compose.mongo-prod.yml \
 *     --env-file .env.docker --env-file .env.docker.mongo-prod config --quiet
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) return "true";
  return v;
}

const secretsDir = path.resolve(repoRoot, arg("secrets-dir", "secrets"));
const outFile = path.resolve(repoRoot, arg("out", ".env.docker.mongo-prod"));
const passwordFile = path.join(secretsDir, "mongo_app_password");
const password = fs.readFileSync(passwordFile, "utf8").trim();
if (!password) throw new Error(`Empty secret: ${passwordFile}`);

const replicaSet = process.env.MONGO_REPLICA_SET?.trim() || "cpmis-rs";
const hosts = (process.env.MONGO_REPLICA_HOSTS?.trim() || "mongo")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean)
  .map((h) => (h.includes(":") ? h : `${h}:27017`))
  .join(",");
const uri = `mongodb://cpmis_app:${encodeURIComponent(password)}@${hosts}/?replicaSet=${replicaSet}&tls=true&tlsCAFile=/run/secrets/mongo_ca_pem`;
const content = `PROD_MONGODB_URI=${uri}\nPROD_INTERNAL_SERVICE_MONGODB_URI=${uri}\n`;
fs.writeFileSync(outFile, content, { mode: 0o600, encoding: "utf8" });
if (process.platform !== "win32") fs.chmodSync(outFile, 0o600);
console.log(`Wrote ${outFile} with authenticated TLS URI for ${hosts} (gitignored; never commit).`);
