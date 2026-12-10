/**
 * Starts a temporary MongoDB replica set, runs integration tests against it, then stops it.
 * This provides a transaction-capable MongoDB environment for integration tests.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), "cpmis-mongo-rs-"));
const port = Number(process.env.MONGO_RS_PORT ?? 27019);
const replSetName = process.env.MONGO_RS_NAME ?? "testrs";

const replset = await MongoMemoryReplSet.create({
  replSet: { count: 1, name: replSetName, storageEngine: "wiredTiger" },
  instanceOpts: [{ port, ip: "127.0.0.1", dbPath, storageEngine: "wiredTiger" }],
});

const uri = replset.getUri();
console.log(`[mongo-rs] replica set ready: ${uri}`);

const args = ["vitest", "run", "tests/integration", ...process.argv.slice(2)];
const child = spawn(process.platform === "win32" ? "npx.cmd" : "npx", args, {
  cwd: repoRoot,
  stdio: "inherit",
  env: {
    ...process.env,
    MONGODB_URI: uri,
    MONGODB_RS: "1",
  },
});

const code = await new Promise((resolve) => child.on("close", resolve));
await replset.stop().catch(() => {});
try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch {}
process.exit(code ?? 1);
