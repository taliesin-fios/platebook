#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook
#
# Nightly off-site Postgres backup for Platebook (see docs/BACKUPS.md).
#
#   pg_dump (custom format) -> check it's a readable archive -> encrypt with
#   age (public key only; the private key never comes near this job) ->
#   upload to private S3-compatible storage with rclone -> keep the newest
#   BACKUP_KEEP_DAILY daily and BACKUP_KEEP_WEEKLY weekly copies -> ping the
#   alert URL (healthchecks.io-style: /start, success, /fail).
#
# Runs once and exits (a Railway cron service). A failure exits non-zero and
# pings "<HEALTHCHECK_URL>/fail"; a run that never happens is caught by the
# alert service's schedule, not by this script.
#
# Settings (environment only; nothing secret is ever printed):
#   DATABASE_URL           database to dump (required)
#   BACKUP_AGE_RECIPIENT   age public key (required): post-quantum "age1pq1…"
#                          from age-keygen -pq (recommended), or classical "age1…"
#   BACKUP_REMOTE          rclone destination, e.g. "offsite:platebook-backups"
#                          (required). The remote is configured with
#                          RCLONE_CONFIG_<NAME>_* variables, e.g. for R2:
#                          RCLONE_CONFIG_OFFSITE_TYPE=s3, …_PROVIDER=Cloudflare,
#                          …_ACCESS_KEY_ID, …_SECRET_ACCESS_KEY, …_ENDPOINT
#   BACKUP_KEEP_DAILY      daily copies to keep (default 7)
#   BACKUP_KEEP_WEEKLY     weekly copies to keep (default 4)
#   BACKUP_WEEKLY_DAY      ISO weekday that also makes a weekly copy (1=Mon … 7=Sun, default 7)
#   HEALTHCHECK_URL        optional ping URL for the failure alert
#   BACKUP_NOW             test hook: UTC time to name the dump by (YYYY-MM-DDTHH:MM:SSZ)

set -Eeuo pipefail

log() { printf '[backup] %s\n' "$*" >&2; }

ping_hc() { # ping_hc <suffix> [body]
  [ -n "${HEALTHCHECK_URL:-}" ] || return 0
  curl -fsS -m 15 --retry 3 -o /dev/null --data-raw "${2:-}" "${HEALTHCHECK_URL%/}$1" \
    || log "warning: could not reach the alert URL"
}

WORK=""
cleanup() { [ -n "$WORK" ] && rm -rf "$WORK"; }
on_error() {
  local code=$? line=$1
  log "FAILED (exit $code at line $line)"
  ping_hc /fail "platebook backup failed (exit $code at line $line) at $(date -u +%FT%TZ)"
  exit "$code"
}
trap cleanup EXIT
trap 'on_error $LINENO' ERR

need() { [ -n "${!1:-}" ] || { log "missing setting: $1"; false; }; }
need DATABASE_URL
need BACKUP_AGE_RECIPIENT
need BACKUP_REMOTE
# One age public key: post-quantum "age1pq1…" (age-keygen -pq, ML-KEM-768 +
# X25519, needs age >= 1.3) or classical "age1…" (X25519 only). Both are
# lowercase Bech32; anything else, such as a private key ("AGE-SECRET-KEY-…"),
# is refused.
case "$BACKUP_AGE_RECIPIENT" in
  age1pq1*) KEY_DATA=${BACKUP_AGE_RECIPIENT#age1pq1} KEY_KIND="post-quantum (ML-KEM-768 + X25519)" ;;
  age1*) KEY_DATA=${BACKUP_AGE_RECIPIENT#age1} KEY_KIND="classical X25519 (not post-quantum; docs/BACKUPS.md explains how to move to an age1pq1… key)" ;;
  *) KEY_DATA="" ;;
esac
case "$KEY_DATA" in
  '' | *[!02-9ac-hj-np-z]*) log "BACKUP_AGE_RECIPIENT must be one age public key (age1pq1… or age1…)"; false ;;
esac
if [ "${BACKUP_AGE_RECIPIENT#age1pq1}" != "$BACKUP_AGE_RECIPIENT" ]; then
  case "$(age --version)" in
    v0.* | v1.[0-2].* | v1.[0-2]) log "post-quantum age1pq1… keys need age 1.3 or newer (this is age $(age --version))"; false ;;
  esac
fi

KEEP_DAILY=${BACKUP_KEEP_DAILY:-7}
KEEP_WEEKLY=${BACKUP_KEEP_WEEKLY:-4}
WEEKLY_DAY=${BACKUP_WEEKLY_DAY:-7}
for n in "$KEEP_DAILY" "$KEEP_WEEKLY" "$WEEKLY_DAY"; do
  case "$n" in '' | *[!0-9]*) log "BACKUP_KEEP_DAILY / BACKUP_KEEP_WEEKLY / BACKUP_WEEKLY_DAY must be numbers"; false ;; esac
done
[ "$KEEP_DAILY" -ge 1 ] && [ "$KEEP_WEEKLY" -ge 1 ] || { log "keep counts must be at least 1"; false; }

NOW=${BACKUP_NOW:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}
case "$NOW" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ;; *) log "bad BACKUP_NOW"; false ;; esac
DAY=${NOW%%T*}
STAMP=$(printf '%s' "$NOW" | tr -d ':-')        # 20261128T101700Z
WEEKDAY=$(date -u -d "$DAY" +%u)
NAME="platebook_${STAMP}.dump.age"
REMOTE=${BACKUP_REMOTE%/}

ping_hc /start
WORK=$(mktemp -d)
chmod 700 "$WORK"
DUMP="$WORK/platebook.dump"

log "dumping database ($(pg_dump --version))"
pg_dump --format=custom --compress=6 --no-owner --file "$DUMP" --dbname "$DATABASE_URL"

# A dump that pg_restore can't list, or that holds no accounts table, is no backup.
pg_restore --list "$DUMP" > "$WORK/toc"
grep -q 'TABLE DATA public accounts ' "$WORK/toc" || { log "dump has no accounts table data"; false; }
DUMP_BYTES=$(wc -c < "$DUMP")
log "dump ok: $DUMP_BYTES bytes, $(grep -c 'TABLE DATA' "$WORK/toc") tables with data"

log "encrypting with age $(age --version) to a $KEY_KIND key"
age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$WORK/$NAME" "$DUMP"
rm -f "$DUMP"

log "uploading daily/$NAME"
rclone copyto --s3-no-check-bucket "$WORK/$NAME" "$REMOTE/daily/$NAME"
# Confirm the object is there at the right size before touching old copies.
REMOTE_BYTES=$(rclone lsf --files-only --format s "$REMOTE/daily/$NAME" || true)
LOCAL_BYTES=$(wc -c < "$WORK/$NAME")
[ "$REMOTE_BYTES" = "$LOCAL_BYTES" ] || { log "upload check failed (local $LOCAL_BYTES, remote ${REMOTE_BYTES:-missing})"; false; }

if [ "$WEEKDAY" = "$WEEKLY_DAY" ]; then
  log "weekly copy weekly/$NAME"
  rclone copyto --s3-no-check-bucket "$WORK/$NAME" "$REMOTE/weekly/$NAME"
fi

prune() { # prune <dir> <keep>: delete all but the newest <keep> backups in <dir>
  local dir=$1 keep=$2 old
  old=$(rclone lsf --files-only "$REMOTE/$dir/" | grep -E '^platebook_[0-9]{8}T[0-9]{6}Z\.dump\.age$' | sort -r | tail -n +"$((keep + 1))" || true)
  for f in $old; do
    log "pruning $dir/$f"
    rclone deletefile "$REMOTE/$dir/$f"
  done
}
prune daily "$KEEP_DAILY"
prune weekly "$KEEP_WEEKLY"

SUMMARY="platebook backup ok: $NAME ($LOCAL_BYTES bytes encrypted), daily=$(rclone lsf --files-only "$REMOTE/daily/" | grep -c '\.dump\.age$' || true), weekly=$(rclone lsf --files-only "$REMOTE/weekly/" 2>/dev/null | grep -c '\.dump\.age$' || true)"
log "$SUMMARY"
ping_hc "" "$SUMMARY"
