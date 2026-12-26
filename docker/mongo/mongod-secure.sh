#!/bin/sh
# Hardened mongod launcher for docker-compose.mongo-prod.yml.
# Non-Swarm Compose secrets are mounted 0444/0400 root-owned, while mongod requires
# keyFile/PEM to be owner-only. Stage them into a mongodb-owned tmpfs path and drop
# from root to the mongodb user (the official entrypoint does not drop privileges
# when the command starts with "sh" instead of "mongod").
set -eu
if [ "$(id -u)" = "0" ]; then
  find -L /data/configdb /data/db \! -user mongodb -exec chown mongodb '{}' +
  cp /run/secrets/mongo_keyfile /tmp/mongo-keyfile
  cp /run/secrets/mongo_server_pem /tmp/mongo-server.pem
  cp /run/secrets/mongo_ca_pem /tmp/mongo-ca.pem
  cp /run/secrets/mongo_monitor_password /tmp/mongo-monitor-password
  chmod 400 /tmp/mongo-keyfile /tmp/mongo-server.pem /tmp/mongo-ca.pem /tmp/mongo-monitor-password
  chown mongodb:mongodb /tmp/mongo-keyfile /tmp/mongo-server.pem /tmp/mongo-ca.pem /tmp/mongo-monitor-password
  exec gosu mongodb:mongodb "$0" "$@"
fi
exec mongod \
  --replSet cpmis-rs \
  --bind_ip_all \
  --auth \
  --keyFile /tmp/mongo-keyfile \
  --tlsMode requireTLS \
  --tlsCertificateKeyFile /tmp/mongo-server.pem \
  --tlsCAFile /tmp/mongo-ca.pem \
  --tlsAllowConnectionsWithoutCertificates \
  --wiredTigerCacheSizeGB 0.5
