/**
 * Local MongoDB replica set for transaction-capable integration tests.
 * Uses mongodb-memory-server (downloads mongod once to cache).
 * Data dir: <repo>/.mongo-rs-data
 *
 * Usage:
 *   npm run mongo:rs
 *   # then in another shell:
 *   $env:MONGODB_URI="mongodb://127.0.0.1:27018/?replicaSet=testset&directConnection=true"
 *   npm run test:integration
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const dbPath = path.join(repoRoot, ".mongo-rs-data");
const port = Number(process.env.MONGO_RS_PORT ?? 27018);
const replSetName = process.env.MONGO_RS_NAME ?? "testset";

fs.mkdirSync(dbPath, { recursive: true });

const replset = await MongoMemoryReplSet.create({
  replSet: { count: 1, name: replSetName, storageEngine: "wiredTiger" },
  instanceOpts: [
    {
      port,
      ip: "127.0.0.1",
      dbPath,
      storageEngine: "wiredTiger",
    },
  ],
});

const uri = replset.getUri();
console.log(`MongoDB replica set listening on ${uri}`);
console.log(`Replica set: ${replSetName}`);
console.log(`Compass URI: ${uri}`);
console.log(`Data: ${dbPath}`);
console.log("Press Ctrl+C to stop.");

const shutdown = async () => {
  await replset.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await new Promise(() => {});
