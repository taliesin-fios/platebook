#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook
#
# Restores a Platebook backup made by backup.sh into a NEW, empty database and
# prints row counts for the main tables (see docs/BACKUPS.md). It never writes
# to an existing database: it creates the target itself and stops if a
# database of that name already exists.
#
#   tools/backup/restore.sh <file.dump.age | latest>
#
# Settings (environment):
#   TARGET_DATABASE_URL   the database to CREATE, e.g. postgres://…/platebook_restore_20261128
#                         (required; its name must start with "platebook_restore")
#   BACKUP_AGE_IDENTITY   path to the age private-key file (required)
#   BACKUP_REMOTE         rclone remote (only for "latest"), as for backup.sh
#   SOURCE_DATABASE_URL   optional: a database to compare row counts against,
#                         read-only (e.g. production, to check a fresh backup)

set -Eeuo pipefail
log() { printf '[restore] %s\n' "$*" >&2; }
die() { log "$*"; exit 1; }

[ $# -eq 1 ] || die "usage: restore.sh <file.dump.age | latest>"
[ -n "${TARGET_DATABASE_URL:-}" ] || die "set TARGET_DATABASE_URL (a NEW database)"
[ -n "${BACKUP_AGE_IDENTITY:-}" ] && [ -r "$BACKUP_AGE_IDENTITY" ] || die "set BACKUP_AGE_IDENTITY to the age private-key file"

# Split the target URL into the server part and the database name.
url_no_query=${TARGET_DATABASE_URL%%\?*}
query=""
[ "$url_no_query" != "$TARGET_DATABASE_URL" ] && query="?${TARGET_DATABASE_URL#*\?}"
target_db=${url_no_query##*/}
server_url=${url_no_query%/*}
case "$target_db" in
  platebook_restore*) ;;
  *) die "the target database name must start with platebook_restore (got '$target_db'), so production can't be named by mistake" ;;
esac
case "$target_db" in *[!a-z0-9_]*) die "use only a-z, 0-9 and _ in the target database name" ;; esac
for other in "${DATABASE_URL:-}" "${SOURCE_DATABASE_URL:-}"; do
  [ -n "$other" ] && [ "${other%%\?*}" = "$url_no_query" ] && die "the target is the same database as DATABASE_URL/SOURCE_DATABASE_URL"
done
admin_url="$server_url/postgres$query"

WORK=$(mktemp -d)
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

src=$1
if [ "$src" = latest ]; then
  [ -n "${BACKUP_REMOTE:-}" ] || die "set BACKUP_REMOTE to fetch the latest backup"
  name=$(rclone lsf --files-only "${BACKUP_REMOTE%/}/daily/" | grep -E '^platebook_[0-9]{8}T[0-9]{6}Z\.dump\.age$' | sort | tail -n 1)
  [ -n "$name" ] || die "no backups found in ${BACKUP_REMOTE%/}/daily/"
  log "fetching daily/$name"
  rclone copyto "${BACKUP_REMOTE%/}/daily/$name" "$WORK/$name"
  src="$WORK/$name"
fi
[ -r "$src" ] || die "can't read $src"

log "decrypting $(basename "$src")"
age --decrypt --identity "$BACKUP_AGE_IDENTITY" --output "$WORK/platebook.dump" "$src"
pg_restore --list "$WORK/platebook.dump" > /dev/null

[ "$(psql "$admin_url" -XAtq -c 'SELECT 1')" = 1 ] || die "can't connect to the target server"
# Safe to inline: the name was checked to be [a-z0-9_] above.
exists=$(psql "$admin_url" -XAtq -v ON_ERROR_STOP=1 -c "SELECT 1 FROM pg_database WHERE datname = '$target_db'")
[ -z "$exists" ] || die "database $target_db already exists; pick a new name (this script never restores over a database)"

log "creating database $target_db"
psql "$admin_url" -Xq -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$target_db\""
# The schema's RLS policies name the chef_app role; a fresh server needs it.
psql "$TARGET_DATABASE_URL" -Xq -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chef_app') THEN
    CREATE ROLE chef_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT chef_app TO %I', current_user);
END $$;
SQL

log "restoring"
pg_restore --no-owner --exit-on-error --single-transaction --dbname "$TARGET_DATABASE_URL" "$WORK/platebook.dump"

TABLES="accounts settings clients recipes ingredients sessions session_dishes grocery_items session_templates client_intakes invoices invoice_line_items"
count_sql() {
  printf 'SET row_security = off;\n'
  for t in $TABLES; do printf "SELECT '%s', count(*) FROM %s;\n" "$t" "$t"; done
}
counts() { count_sql | psql "$1" -XAtq -F ' ' -v ON_ERROR_STOP=1 | grep -v '^SET$'; }

restored=$(counts "$TARGET_DATABASE_URL") || die "could not count rows (row counts need a superuser connection: RLS is forced on tenant tables)"
if [ -n "${SOURCE_DATABASE_URL:-}" ]; then
  source=$(counts "$SOURCE_DATABASE_URL") || die "could not count rows in SOURCE_DATABASE_URL"
  printf '%-20s %10s %10s\n' table source restored
  mismatch=0
  while read -r t n; do
    s=$(printf '%s\n' "$source" | awk -v t="$t" '$1 == t { print $2 }')
    flag=""
    [ "$s" = "$n" ] || { flag="  <-- differs"; mismatch=1; }
    printf '%-20s %10s %10s%s\n' "$t" "$s" "$n" "$flag"
  done <<< "$restored"
  [ "$mismatch" = 0 ] && log "row counts match" || log "row counts differ (expected if the source changed since the backup)"
else
  printf '%-20s %10s\n' table restored
  printf '%s\n' "$restored" | awk '{ printf "%-20s %10s\n", $1, $2 }'
fi
log "restored into $target_db. Drop it when done: DROP DATABASE \"$target_db\";"
