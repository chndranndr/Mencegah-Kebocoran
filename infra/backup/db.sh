#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../staging"
pg() { docker compose exec -T postgres "$@"; }
case "${1:-}" in
  backup)
    : "${BACKUP_DIR:?set private backup directory outside checkout}"
    [[ "$BACKUP_DIR" == /* ]]
    mkdir -p "$BACKUP_DIR"
    tmp=$(mktemp "$BACKUP_DIR/.partial.XXXXXXXX")
    trap 'rm -f "$tmp"' EXIT
    pg pg_dump -U mk -Fc -d "${STAGING_DB:-mk}" > "$tmp"
    pg pg_restore --list < "$tmp" >/dev/null
    dest="$BACKUP_DIR/mk-$(date -u +%Y%m%dT%H%M%SZ)-${tmp##*.}.dump"
    mv "$tmp" "$dest"
    echo "$dest"
    ;;
  verify|restore)
    [[ -s "${2:?provide absolute dump path}" && "$2" == /* ]]
    db="mk_restore_$(date +%s)_$$"
    pg createdb -U postgres -O mk -T template0 "$db"
    trap 'pg dropdb -U postgres "$db"' EXIT
    pg pg_restore -U mk --no-owner --no-acl --single-transaction -d "$db" < "$2"
    pg psql -X -At -v ON_ERROR_STOP=1 -U mk -d "$db" -c 'SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM transactions) AS transactions, (SELECT count(*) FROM user_exchange_rates) AS overrides'
    if [[ "$1" == restore ]]; then
      trap - EXIT
      echo "Restored to $db"
    fi
    ;;
  *) echo 'Usage: bash db.sh backup | verify /path/file.dump | restore /path/file.dump' >&2; exit 2 ;;
esac
