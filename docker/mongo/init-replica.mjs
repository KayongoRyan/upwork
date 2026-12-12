/**
 * Idempotent MongoDB replica-set init for Docker Compose.
 * Usage: mongosh --host mongo:27017 --file /docker/mongo/init-replica.mjs
 */
const replicaSetName = process.env.MONGO_REPLICA_SET || "rs0";
const host = process.env.MONGO_REPLICA_HOST || "mongo:27017";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForMongo() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = db.adminCommand({ ping: 1 });
      if (res && res.ok === 1) return;
    } catch (_e) {
      // retry
    }
    await sleep(2000);
  }
  throw new Error("MongoDB did not become reachable in time");
}

await waitForMongo();

try {
  const status = rs.status();
  if (status.ok === 1) {
    print(`Replica set already initialized: ${replicaSetName}`);
    quit(0);
  }
} catch (_e) {
  // not initialized yet
}

const result = rs.initiate({
  _id: replicaSetName,
  members: [{ _id: 0, host }],
});

printjson(result);

for (let i = 0; i < 60; i++) {
  try {
    const hello = db.hello ? db.hello() : db.isMaster();
    if (hello.isWritablePrimary || hello.ismaster) {
      print(`Replica set primary is ready: ${replicaSetName}`);
      quit(0);
    }
  } catch (_e) {
    // retry
  }
  await sleep(2000);
}

throw new Error("Replica set did not elect a primary in time");
