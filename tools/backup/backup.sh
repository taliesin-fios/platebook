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
on_signal() { # the 50-minute timeout (Dockerfile CMD) or a stop sends TERM
  log "FAILED (stopped by SIG$1)"
  ping_hc /fail "platebook backup stopped by SIG$1 (timeout?) at $(date -u +%FT%TZ)"
  exit 143
}
trap cleanup EXIT
trap 'on_error $LINENO' ERR
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

need() { [ -n "${!1:-}" ] || { log "missing setting: $1"; false; }; }
need DATABASE_URL
need BACKUP_AGE_RECIPIENT
need BACKUP_REMOTE
# Pasting into a dashboard can add a trailing newline or spaces, which are
# never part of a key: drop them at both ends (white space inside is refused).
BACKUP_AGE_RECIPIENT=${BACKUP_AGE_RECIPIENT#"${BACKUP_AGE_RECIPIENT%%[![:space:]]*}"}
BACKUP_AGE_RECIPIENT=${BACKUP_AGE_RECIPIENT%"${BACKUP_AGE_RECIPIENT##*[![:space:]]}"}
# One age public key: post-quantum "age1pq1…" (age-keygen -pq, ML-KEM-768 +
# X25519, needs age >= 1.3) or classical "age1…" (X25519 only). Both are
# lowercase Bech32; anything else, such as a private key ("AGE-SECRET-KEY-…"),
# is refused.
# A plugin recipient (a hardware key, "age1yubikey1…", "age1tpm1…") needs that
# plugin's program at encryption time, which the backup image doesn't have:
# say so instead of calling it malformed.
case "$BACKUP_AGE_RECIPIENT" in
  age1pq1* | *[[:space:]]*) ;;
  # Bech32 data never holds a "1", so a second one marks a plugin name.
  age1[a-z]*1*) log "BACKUP_AGE_RECIPIENT is an age plugin (hardware key) recipient; the backup image has no age plugins. Use a key from age-keygen -pq (docs/BACKUPS.md)"; false ;;
esac
case "$BACKUP_AGE_RECIPIENT" in
  age1pq1*) KEY_DATA=${BACKUP_AGE_RECIPIENT#age1pq1} KEY_KIND="post-quantum (ML-KEM-768 + X25519)" ;;
  age1*) KEY_DATA=${BACKUP_AGE_RECIPIENT#age1} KEY_KIND="classical X25519 (not post-quantum; docs/BACKUPS.md explains how to move to an age1pq1… key)" ;;
  *) KEY_DATA="" ;;
esac
case "$KEY_DATA" in
  '' | *[!02-9ac-hj-np-z]*) log "BACKUP_AGE_RECIPIENT must be one age public key (age1pq1… or age1…)"; false ;;
esac
AGE_VERSION=$(age --version 2>/dev/null) || { log "age is not installed"; false; }
# Release builds print "v1.3.2", distribution builds "1.1.1".
if [ "${BACKUP_AGE_RECIPIENT#age1pq1}" != "$BACKUP_AGE_RECIPIENT" ]; then
  case "${AGE_VERSION#v}" in
    0.* | 1.[0-2] | 1.[0-2].*) log "post-quantum age1pq1… keys need age 1.3 or newer (this is age $AGE_VERSION)"; false ;;
  esac
fi
# Encrypt nothing to the key before dumping anything: a truncated or mistyped
# key (the post-quantum ones are ~2,000 characters), or an age that can't use
# it, fails here. age's own error would print the key, so it isn't shown.
age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" < /dev/null > /dev/null 2>&1 \
  || { log "age $AGE_VERSION can't encrypt to BACKUP_AGE_RECIPIENT: is the whole public key there? (age-keygen -y <key file> prints it)"; false; }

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

log "encrypting with age $AGE_VERSION to a $KEY_KIND key"
age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$WORK/$NAME" "$DUMP"
rm -f "$DUMP"
LOCAL_BYTES=$(wc -c < "$WORK/$NAME")

upload() { # upload <dir>: copy the encrypted dump to <dir>/ and check its size
  local dir=$1 remote_bytes
  log "uploading $dir/$NAME"
  rclone copyto --s3-no-check-bucket "$WORK/$NAME" "$REMOTE/$dir/$NAME"
  # Confirm the object is there at the right size before touching old copies.
  # A short copy is deleted, so "restore.sh latest" never picks it.
  remote_bytes=$(rclone lsf --files-only --format s "$REMOTE/$dir/$NAME" || true)
  if [ "$remote_bytes" != "$LOCAL_BYTES" ]; then
    log "upload check failed for $dir/$NAME (local $LOCAL_BYTES, remote ${remote_bytes:-missing}); removing it"
    rclone deletefile "$REMOTE/$dir/$NAME" 2>/dev/null || true
    false
  fi
}
upload daily
if [ "$WEEKDAY" = "$WEEKLY_DAY" ]; then
  upload weekly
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
