#!/bin/sh
# Postgres 17 with TLS for tests/tls-pg.test.ts.
# A certificate for localhost, a certificate for another name, a SCRAM user,
# a cleartext user, and a cert user. Images already on the machine are used.
# The two host ports come from the environment. tests/helpers/tls-lab.ts holds
# the defaults and starts this script, so the test and the lab read one value.
set -eu
good_port="${OKM_TLS_GOOD_PORT:?start the lab through tests/helpers/tls-lab.ts, or set OKM_TLS_GOOD_PORT}"
wrong_port="${OKM_TLS_WRONG_PORT:?start the lab through tests/helpers/tls-lab.ts, or set OKM_TLS_WRONG_PORT}"
root="${1:-.cache/tls-lab}"
mkdir -p "$root"
root="$(cd "$root" && pwd)"
cd "$root"
if [ ! -f ca.crt ]; then
  openssl req -x509 -newkey rsa:2048 -keyout ca.key -out ca.crt -days 2 -nodes -subj /CN=okm-ca >/dev/null 2>&1
  openssl req -newkey rsa:2048 -keyout server.key -out server.csr -nodes -subj /CN=localhost >/dev/null 2>&1
  openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 2 \
    -extfile <(printf "subjectAltName=DNS:localhost,IP:127.0.0.1") >/dev/null 2>&1
  openssl req -newkey rsa:2048 -keyout wrong.key -out wrong.csr -nodes -subj /CN=wrong.example >/dev/null 2>&1
  openssl x509 -req -in wrong.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out wrong.crt -days 2 \
    -extfile <(printf "subjectAltName=DNS:wrong.example") >/dev/null 2>&1
  openssl req -newkey rsa:2048 -keyout client.key -out client.csr -nodes -subj /CN=okmcert >/dev/null 2>&1
  openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out client.crt -days 2 >/dev/null 2>&1
  openssl rsa -aes256 -in client.key -out client.enc.key -passout pass:secret >/dev/null 2>&1
fi
# Container status and the last log lines, for a lab that did not start.
diagnose() {
  echo "TLS lab: $1" >&2
  docker ps -a --filter name=okm-tls --format '{{.Names}}: {{.Status}} {{.Ports}}' >&2 || true
  for lab in okm-tls-good okm-tls-wrong; do
    echo "--- docker logs --tail 40 $lab" >&2
    docker logs --tail 40 "$lab" >&2 || true
  done
}
# A host port in the ephemeral range can be held for a moment by an outbound
# connection, and a pull can fail once. Three tries, two seconds apart.
start() {
  name="$1"
  port="$2"
  cert="$3"
  key="$4"
  try=1
  while :; do
    docker rm -f "$name" >/dev/null 2>&1 || true
    if docker run -d --name "$name" --entrypoint bash -p "${port}:5432" \
      -v "$root:/hostcerts:ro" \
      -e POSTGRES_PASSWORD=okm \
      -e POSTGRES_USER=okm \
      -e POSTGRES_DB=okm \
      postgres:17 \
      -c "mkdir -p /certs && cp /hostcerts/${cert} /certs/server.crt && cp /hostcerts/${key} /certs/server.key && cp /hostcerts/ca.crt /certs/ca.crt && chown postgres:postgres /certs/server.key /certs/server.crt /certs/ca.crt && chmod 600 /certs/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/certs/server.crt -c ssl_key_file=/certs/server.key -c ssl_ca_file=/certs/ca.crt -c listen_addresses='*'" >/dev/null; then
      return 0
    fi
    if [ "$try" -ge 3 ]; then
      diagnose "docker run $name on port $port failed $try times."
      exit 1
    fi
    try=$((try + 1))
    sleep 2
  done
}
start okm-tls-good "$good_port" server.crt server.key
start okm-tls-wrong "$wrong_port" wrong.crt wrong.key
for name in okm-tls-good okm-tls-wrong; do
  # The entrypoint first runs a setup server on the socket only and stops it.
  # TCP answers only from the final server, so the statements below cannot
  # land on the one that is shutting down.
  i=0
  until docker exec "$name" pg_isready -h 127.0.0.1 -U okm >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -ge 60 ]; then
      diagnose "$name did not accept TCP connections within 60 seconds."
      exit 1
    fi
    sleep 1
  done
  docker exec "$name" bash -c 'cat > /var/lib/postgresql/data/pg_hba.conf << EOF
local all all trust
hostssl okm okmcert all cert
hostssl all clear all password
hostssl all all all scram-sha-256
host all all all reject
EOF'
  docker exec "$name" psql -U okm -d okm -c "CREATE USER clear WITH PASSWORD 'clear';" >/dev/null 2>&1 || true
  docker exec "$name" psql -U okm -d okm -c "CREATE USER scram WITH PASSWORD 'scram';" >/dev/null 2>&1 || true
  docker exec "$name" psql -U okm -d okm -c "CREATE USER okmcert;" >/dev/null 2>&1 || true
  docker exec "$name" psql -U okm -d okm -c "SELECT pg_reload_conf();" >/dev/null
done
echo ready
