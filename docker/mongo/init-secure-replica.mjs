/**
 * Secure MongoDB bootstrap for docker-compose.mongo-prod.yml.
 * Runs over TLS in the mongod network namespace, using the localhost exception
 * only to create the first admin user. Creates least-privilege application users
 * and initiates the replica set (single member by default, or 3 hosts when
 * MONGO_REPLICA_HOSTS is set for a multi-machine deployment).
 */
const replicaSetName = process.env.MONGO_REPLICA_SET || "cpmis-rs";
const hosts = (process.env.MONGO_REPLICA_HOSTS || "mongo:27017")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);
const databases = [
  "vertexa_admin",
  "vertexa_pm",
  "vertexa_se",
  "vertexa_qs",
  "vertexa_cpmis",
  "vertexa_internal",
];

function readSecret(name) {
  const value = require("fs").readFileSync(`/run/secrets/${name}`, "utf8").trim();
  if (!value) throw new Error(`Empty secret: ${name}`);
  return value;
}

function waitForPrimary() {
  for (let i = 0; i < 60; i++) {
    try {
      const hello = db.hello ? db.hello() : db.isMaster();
      if (hello.isWritablePrimary || hello.ismaster) return;
    } catch (_e) {
      // retry while electing
    }
    sleep(2000);
  }
  throw new Error("Replica set did not elect a primary in time");
}

function ensureUser(admin, name, pwd, roles) {
  if (admin.getUser(name)) {
    print(`User already exists: ${name}`);
    return;
  }
  admin.createUser({ user: name, pwd, roles });
  print(`Created user: ${name} (${roles.map((r) => `${r.role}@${r.db}`).join(", ")})`);
}

const admin = db.getSiblingDB("admin");
const rootPwd = readSecret("mongo_admin_password");

// On an existing deployment authenticate as cpmis_root first; on a fresh boot
// the localhost exception allows creating that first user before authentication.
let authenticated = false;
try {
  authenticated = admin.auth("cpmis_root", rootPwd);
} catch (_e) {
  // root user not created yet (or wrong password on an existing deployment)
}

let initialized = false;
let rsErrorName = "";
try {
  initialized = rs.status().ok === 1;
} catch (e) {
  rsErrorName = e.codeName || "";
}

if (!authenticated && !initialized && rsErrorName === "Unauthorized") {
  throw new Error("Existing MongoDB requires cpmis_root authentication; check mongo_admin_password");
}

if (!initialized) {
  const members = hosts.map((host, index) => ({ _id: index, host }));
  printjson(rs.initiate({ _id: replicaSetName, members }));
  waitForPrimary();
} else {
  print(`Replica set already initialized: ${replicaSetName}`);
}

if (!authenticated) {
  // First user must be created while the localhost exception is still active.
  try {
    admin.createUser({ user: "cpmis_root", pwd: rootPwd, roles: [{ role: "root", db: "admin" }] });
    print("Created user: cpmis_root (root@admin)");
  } catch (e) {
    if (e.codeName !== "DuplicateUser") throw e;
  }
  if (!admin.auth("cpmis_root", rootPwd)) throw new Error("Could not authenticate bootstrap admin");
}
waitForPrimary();

ensureUser(admin, "cpmis_app", readSecret("mongo_app_password"),
  databases.map((database) => ({ role: "readWrite", db: database })));
ensureUser(admin, "cpmis_backup", readSecret("mongo_backup_password"), [
  { role: "backup", db: "admin" },
  { role: "restore", db: "admin" },
]);
ensureUser(admin, "cpmis_monitor", readSecret("mongo_monitor_password"), [
  { role: "clusterMonitor", db: "admin" },
]);

print(`Secure replica set ready: ${replicaSetName} (${hosts.join(", ")})`);
