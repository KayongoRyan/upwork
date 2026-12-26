#!/bin/sh
# Generate local/test secrets for docker-compose.mongo-prod.yml.
# Run inside the mongo:8.0 image (provides openssl), with ./secrets mounted at /secrets:
#   docker run --rm -v "$PWD/secrets:/secrets" -v "$PWD/docker/mongo/generate-secrets.sh:/generate-secrets.sh:ro" mongo:8.0 sh /generate-secrets.sh
# Never commit generated secrets. For real deployments, use a secret manager / KMS and
# certificates issued by your internal CA with SANs for every replica-set hostname.

set -eu
SECRETS=${SECRETS:-/secrets}
mkdir -p "$SECRETS"
cd "$SECRETS"

# Replica-set internal authentication key (identical on all members, owner-read only).
openssl rand -base64 756 > mongo_keyfile

# Private CA + server certificate/key PEM for mongod.
# SANs must include every replica-set hostname clients connect to.
# Override MONGO_CERT_SANS for real deployments (comma-separated DNS/IP values,
# e.g. "DNS:mongo1,DNS:mongo2,DNS:mongo3,DNS:db.internal,IP:10.0.0.5").
MONGO_CERT_SANS=${MONGO_CERT_SANS:-DNS:mongo,DNS:mongo1,DNS:mongo2,DNS:mongo3,DNS:localhost,IP:127.0.0.1}

openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout ca.key -out mongo_ca_pem -subj "/CN=CPMIS MongoDB CA"

cat > mongo-san.cnf <<EOF
[req]
distinguished_name = dn
[dn]
[ext]
subjectAltName = ${MONGO_CERT_SANS}
EOF

openssl req -newkey rsa:2048 -nodes -keyout mongo.key -out mongo.csr -subj "/CN=mongo"
openssl x509 -req -in mongo.csr -CA mongo_ca_pem -CAkey ca.key -CAcreateserial \
  -out mongo.crt -days 3650 -extfile mongo-san.cnf -extensions ext
cat mongo.crt mongo.key > mongo_server_pem

for name in mongo_admin_password mongo_app_password mongo_backup_password mongo_monitor_password; do
  openssl rand -base64 32 > "$name"
done

chmod 400 mongo_keyfile mongo_server_pem mongo_ca_pem ca.key \
  mongo_admin_password mongo_app_password mongo_backup_password mongo_monitor_password
rm -f mongo.csr mongo.crt mongo.key mongo-san.cnf ca.srl

echo "Generated MongoDB secrets in $SECRETS (gitignored; never commit)."
