#!/bin/sh
# Read-only healthcheck using the least-privilege clusterMonitor user over TLS.
# mongod-secure.sh stages the CA and monitor password into /tmp with 0400 mongodb ownership.
# Uses localhost so the same script works for single-node (mongo) and HA (mongo1/2/3).
set -eu
PASSWORD=$(cat /tmp/mongo-monitor-password)
exec mongosh --host 127.0.0.1 --port 27017 --tls --tlsCAFile /tmp/mongo-ca.pem \
  --authenticationDatabase admin --username cpmis_monitor --password "$PASSWORD" \
  --quiet --eval 'try { const s = rs.status(); if (s.ok === 1 && s.members && s.members.some(m => m.stateStr === "PRIMARY")) quit(0); quit(1); } catch (e) { quit(1); }'
