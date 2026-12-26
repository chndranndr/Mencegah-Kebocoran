#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export STAGING_DB=mk STAGING_HOST=localhost STAGING_IP=127.0.0.1 STAGING_PORT=8443
export COMPOSE_PROJECT_NAME="mkcheck$RANDOM$$"
export POSTGRES_PASSWORD PG_ADMIN_PASSWORD JWT_SECRET BACKUP_DIR
POSTGRES_PASSWORD=$(openssl rand -hex 32)
PG_ADMIN_PASSWORD=$(openssl rand -hex 32)
JWT_SECRET=$(openssl rand -hex 32)
BACKUP_DIR=$(mktemp -d)
trap 'docker compose down -v; rm -rf "$BACKUP_DIR"' EXIT
docker compose up --build -d --wait --wait-timeout 180
docker compose exec -T edge cat /data/caddy/pki/authorities/local/root.crt > "$BACKUP_DIR/root.crt"
base=https://localhost:8443
get() { curl -4fsS --cacert "$BACKUP_DIR/root.crt" --retry 10 --retry-all-errors --retry-delay 2 "$base$1" >/dev/null; }
get /health
get /register
NODE_EXTRA_CA_CERTS="$BACKUP_DIR/root.crt" API_BASE_URL="$base" node --dns-result-order=ipv4first ../../tests/acceptance/ledger.mjs
NODE_EXTRA_CA_CERTS="$BACKUP_DIR/root.crt" API_BASE_URL="$base" node --dns-result-order=ipv4first ../../tests/acceptance/bca-preview.mjs 500 < ../../fixtures/anonymized/bca/synthetic-500-rows.csv
expected=$(docker compose exec -T postgres psql -XAt -U mk -d mk -c   'SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM transactions), (SELECT count(*) FROM user_exchange_rates)')
dump=$(bash ../backup/db.sh backup)
counts=$(bash ../backup/db.sh verify "$dump")
[[ "$counts" == "$expected" && "$counts" == *"|2" ]] || { echo "Unexpected restored counts: $counts"; exit 1; }
docker compose exec -T worker true
