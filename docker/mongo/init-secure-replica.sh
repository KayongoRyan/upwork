#!/bin/sh
# Runs in mongo's network namespace (network_mode: service:mongo) so MongoDB's
# localhost exception applies to the initial bootstrap. TLS is required.
set -eu
until mongosh --host 127.0.0.1 --port 27017 --tls --tlsCAFile /run/secrets/mongo_ca_pem \
  --quiet --eval 'db.adminCommand({ ping: 1 }).ok' >/dev/null 2>&1; do
  sleep 2
done
exec mongosh --host 127.0.0.1 --port 27017 --tls --tlsCAFile /run/secrets/mongo_ca_pem \
  --file /docker/mongo/init-secure-replica.mjs
