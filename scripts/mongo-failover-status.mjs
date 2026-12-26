#!/usr/bin/env node
/**
 * Read-only replica-set status helper for failover drills (run on a DB host).
 * Requires docker access to the local mongo container and secrets.
 *
 * Usage:
 *   node scripts/mongo-failover-status.mjs --container cpmis-mongo
 */
import { spawnSync } from "node:child_process";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) return "true";
  return v;
}

const container = arg("container", "cpmis-mongo");
const cmd = [
  "exec", container, "sh", "-c",
  `mongosh --host 127.0.0.1 --port 27017 --tls --tlsCAFile /tmp/mongo-ca.pem ` +
  `--authenticationDatabase admin --username cpmis_monitor --password "$(cat /tmp/mongo-monitor-password)" ` +
  `--quiet --eval 'const s=rs.status(); printjson({ok:s.ok,set:s.set,myState:s.myState,` +
  `members:s.members.map(m=>({name:m.name,stateStr:m.stateStr,health:m.health,syncSourceHost:m.syncSourceHost||null,optime:m.optime?.ts||null}))})'`
];
const res = spawnSync("docker", cmd, { stdio: "inherit" });
process.exit(res.status ?? 1);
