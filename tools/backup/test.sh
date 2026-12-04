#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook
#
# End-to-end test of backup.sh and restore.sh on this machine. Nothing leaves
# it: a scratch Postgres database filled with synthetic data through the real
# API, an rclone "local" remote in a temp dir instead of S3, a throwaway age
# key and a local stand-in for the alert URL.
#
#   PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres tools/backup/test.sh
#
# Needs: psql, pg_dump, pg_restore, age, age-keygen, rclone, curl, python3 and
# a built server (node server-rs/scripts/cargo.mjs build).

set -Eeuo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
ADMIN=${PG_ADMIN_URL:-postgres://postgres@localhost:5432/postgres}
SERVER=${PG_ADMIN_URL%/*}
SERVER=${SERVER:-postgres://postgres@localhost:5432}
SRC_DB="platebook_backup_test_src_$$"
RESTORE_DB="platebook_restore_test_$$"
T=$(mktemp -d)
pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }

cleanup() {
  [ -n "${srv_pid:-}" ] && kill "$srv_pid" 2>/dev/null || true
  [ -n "${hc_pid:-}" ] && kill "$hc_pid" 2>/dev/null || true
  for db in "$SRC_DB" "$RESTORE_DB" "${RESTORE_DB}_b" "${RESTORE_DB}_pq" "${RESTORE_DB}_old"; do
    psql "$ADMIN" -Xq -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" 2>/dev/null || true
  done
  rm -rf "$T"
}
trap cleanup EXIT

# --- synthetic source database through the real API -------------------------
psql "$ADMIN" -Xq -c "CREATE DATABASE \"$SRC_DB\""
SRC_URL="$SERVER/$SRC_DB"
exe="$root/server-rs/target/debug/chef-server"
[ -x "$exe" ] || fail "build the server first (node server-rs/scripts/cargo.mjs build)"
port=$((20000 + RANDOM % 20000))
(cd "$T" && DATABASE_URL="$SRC_URL" PORT=$port NODE_ENV=test EMAIL_PROVIDER=smtp EMAIL_HOST='' RESEND_API_KEY='' \
  EMAIL_CAPTURE=true PAYMENTS_MODE=manual ANTHROPIC_API_KEY='' RUST_LOG=warn "$exe" > "$T/server.log" 2>&1) &
srv_pid=$!
for _ in $(seq 1 60); do curl -fs "http://127.0.0.1:$port/health" >/dev/null 2>&1 && break; sleep 0.5; done
api() { curl -fsS -b "$T/jar" -c "$T/jar" -H 'content-type: application/json' "http://127.0.0.1:$port$1" ${2:+-d "$2"}; }
api /api/auth/signup '{"email":"chef@example.test","password":"synthetic-password-1","business_name":"Synthetic Kitchen"}' >/dev/null
for i in 1 2 3; do
  cid=$(api /api/clients "{\"name\":\"Synthetic Household $i\",\"email\":\"house$i@example.test\"}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  api /api/sessions "{\"client_id\":$cid,\"session_date\":\"2026-12-0$i\"}" >/dev/null
  api "/api/invoices/from-client/$cid" '{}' >/dev/null
done
api /api/recipes '{"name":"Synthetic Soup","ingredients":[{"name":"water","amount":"1","unit":"l"}]}' >/dev/null || true
kill "$srv_pid"; wait "$srv_pid" 2>/dev/null || true; srv_pid=""
[ "$(psql "$SRC_URL" -XAtq -c 'SET row_security=off' -c 'SELECT count(*) FROM clients' | tail -1)" = 3 ] || fail "synthetic data not created"
ok "synthetic source database ($SRC_DB) via the API"

# --- local stand-ins ----------------------------------------------------------
case "$(age --version)" in v1.[0-2].* | v1.[0-2] | v0.*) fail "age $(age --version) is too old: the post-quantum tests need age 1.3 or newer" ;; esac
# The 30-day run below uses a classical X25519 key, as existing setups do; the
# post-quantum key takes over later in the test, like a key rotation.
age-keygen -o "$T/key.txt" 2>/dev/null
RECIPIENT=$(age-keygen -y "$T/key.txt")
case "$RECIPIENT" in age1pq1*) fail "expected a classical key from plain age-keygen" ;; age1*) ;; *) fail "bad recipient: $RECIPIENT" ;; esac
mkdir -p "$T/remote"
hc_port=$((40000 + RANDOM % 20000))
python3 -I - "$hc_port" "$T/pings" <<'PY' &
import http.server, sys
port, out = int(sys.argv[1]), sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('content-length') or 0)
        body = self.rfile.read(n).decode()
        with open(out, 'a') as f: f.write(f"{self.path} {body}\n")
        self.send_response(200); self.end_headers()
    do_GET = do_POST
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
PY
hc_pid=$!
sleep 0.5
export RCLONE_CONFIG_OFFSITE_TYPE=local
run_backup() { # run_backup <BACKUP_NOW>
  DATABASE_URL="$SRC_URL" BACKUP_AGE_RECIPIENT="$RECIPIENT" BACKUP_REMOTE="offsite:$T/remote" \
    HEALTHCHECK_URL="http://127.0.0.1:$hc_port/hc" BACKUP_NOW="$1" "$here/backup.sh" 2>>"$T/backup.log"
}

# --- backups over 30 days: 7 daily + 4 weekly kept ------------------------------
for d in $(seq 0 29); do run_backup "$(date -u -d "2026-11-01 +$d day" +%Y-%m-%dT10:17:00Z)"; done
daily=$(ls "$T/remote/daily" | sort)
weekly=$(ls "$T/remote/weekly" | sort)
[ "$(echo "$daily" | wc -l)" = 7 ] || fail "expected 7 daily, got: $daily"
[ "$(echo "$daily" | head -1)" = platebook_20261124T101700Z.dump.age ] || fail "wrong daily kept: $daily"
[ "$(echo "$weekly" | wc -l)" = 4 ] || fail "expected 4 weekly, got: $weekly"
# Sundays in Nov 2026: 1, 8, 15, 22, 29 -> newest four kept.
[ "$weekly" = "$(printf 'platebook_%sT101700Z.dump.age\n' 20261108 20261115 20261122 20261129)" ] || fail "wrong weekly kept: $weekly"
ok "30 nightly runs keep 7 daily and 4 weekly (Sunday) copies"
[ "$(grep -c '^/hc ' "$T/pings")" = 30 ] && [ "$(grep -c '^/hc/start' "$T/pings")" = 30 ] || fail "alert pings: $(cat "$T/pings")"
ok "each run pings start and success"

# Stored copies are encrypted: no plaintext table names or synthetic data.
f="$T/remote/daily/platebook_20261130T101700Z.dump.age"
head -c 40 "$f" | grep -q 'age-encryption.org' || fail "not an age file"
! grep -aq 'Synthetic Household' "$f" || fail "plaintext data in the stored copy"
ok "stored copies are age-encrypted (no plaintext)"

# --- restore into a NEW database and compare row counts --------------------------
out=$(TARGET_DATABASE_URL="$SERVER/$RESTORE_DB" BACKUP_AGE_IDENTITY="$T/key.txt" BACKUP_REMOTE="offsite:$T/remote" \
  SOURCE_DATABASE_URL="$SRC_URL" "$here/restore.sh" latest 2>&1) || fail "restore failed: $out"
echo "$out" | grep -q 'row counts match' || fail "counts differ: $out"
echo "$out" | grep -E '^(clients|sessions|invoices) ' | grep -q ' 3 ' || fail "unexpected counts: $out"
echo "$out" | sed 's/^/        /'
ok "restore of the latest copy into a new database; row counts match the source"

# The restored database works with the app's RLS: as chef_app it sees one account's rows only.
acct=$(psql "$SERVER/$RESTORE_DB" -XAtq -c "SELECT min(id) FROM accounts")
n=$(psql "$SERVER/$RESTORE_DB" -XAtq -v ON_ERROR_STOP=1 -c "BEGIN" -c "SET LOCAL ROLE chef_app" -c "SELECT set_config('app.account_id', '$acct', true)" -c "SELECT count(*) FROM clients" -c "COMMIT" | sed -n 2p)
[ "$n" = 3 ] || fail "RLS check on the restored database: $n"
ok "restored database keeps row-level security working"

# --- post-quantum key (age-keygen -pq): rotate to it, back up, restore -----------------
age-keygen -pq -o "$T/pq-key.txt" 2>/dev/null
PQ_RECIPIENT=$(age-keygen -y "$T/pq-key.txt")
case "$PQ_RECIPIENT" in age1pq1*) ;; *) fail "age-keygen -pq gave no age1pq1… recipient: ${PQ_RECIPIENT:0:20}" ;; esac
grep -q '^AGE-SECRET-KEY-PQ-1' "$T/pq-key.txt" || fail "unexpected post-quantum identity format"
grep -qx "# public key: $PQ_RECIPIENT" "$T/pq-key.txt" || fail "age-keygen -y disagrees with the key file's public key"
old_recipient=$RECIPIENT
RECIPIENT=$PQ_RECIPIENT
run_backup 2026-12-01T10:17:00Z
pq_file="$T/remote/daily/platebook_20261201T101700Z.dump.age"
[ -f "$pq_file" ] || fail "no backup written with the post-quantum key"
head -c 4096 "$pq_file" | grep -aq '^-> mlkem768x25519 ' || fail "the post-quantum copy has no mlkem768x25519 recipient stanza"
! head -c 4096 "$pq_file" | grep -aq '^-> X25519 ' || fail "the post-quantum copy also has a classical X25519 stanza"
! grep -aq 'Synthetic Household' "$pq_file" || fail "plaintext data in the post-quantum copy"
grep -q 'to a post-quantum (ML-KEM-768 + X25519) key' "$T/backup.log" || fail "backup log doesn't say the key is post-quantum"
[ "$(ls "$T/remote/daily" | wc -l)" = 7 ] || fail "retention changed after switching keys"
ok "a backup with an age-keygen -pq key (age1pq1…) is encrypted to ML-KEM-768 + X25519 only"

out=$(TARGET_DATABASE_URL="$SERVER/${RESTORE_DB}_pq" BACKUP_AGE_IDENTITY="$T/pq-key.txt" BACKUP_REMOTE="offsite:$T/remote"   SOURCE_DATABASE_URL="$SRC_URL" "$here/restore.sh" latest 2>&1) || fail "post-quantum restore failed: $out"
echo "$out" | grep -q 'row counts match' || fail "counts differ after the post-quantum restore: $out"
ok "restore of the post-quantum copy with its AGE-SECRET-KEY-PQ-1 identity; row counts match"

# After a rotation, one identity file with both private keys restores every copy still kept.
cat "$T/key.txt" "$T/pq-key.txt" > "$T/both-keys.txt"
TARGET_DATABASE_URL="$SERVER/${RESTORE_DB}_old" BACKUP_AGE_IDENTITY="$T/both-keys.txt" "$here/restore.sh" "$f" >/dev/null 2>&1   || fail "the old+new identity file can't restore an older classical copy"
age --decrypt --identity "$T/both-keys.txt" "$pq_file" | pg_restore --list >/dev/null || fail "the old+new identity file can't read the post-quantum copy"
age --decrypt --identity "$T/key.txt" --output /dev/null "$pq_file" 2>/dev/null && fail "the old classical key decrypted the post-quantum copy"
ok "after rotating, old+new keys in one file restore both kinds; the old key alone can't read new copies"
RECIPIENT=$old_recipient

# --- the restore refuses to touch existing or production-like databases -----------
TARGET_DATABASE_URL="$SERVER/$RESTORE_DB" BACKUP_AGE_IDENTITY="$T/key.txt" "$here/restore.sh" "$f" >/dev/null 2>&1 \
  && fail "restored over an existing database"
TARGET_DATABASE_URL="$SRC_URL" BACKUP_AGE_IDENTITY="$T/key.txt" "$here/restore.sh" "$f" >/dev/null 2>&1 \
  && fail "accepted a target not named platebook_restore*"
TARGET_DATABASE_URL="$SERVER/${RESTORE_DB}_b" DATABASE_URL="$SERVER/${RESTORE_DB}_b" BACKUP_AGE_IDENTITY="$T/key.txt" "$here/restore.sh" "$f" >/dev/null 2>&1 \
  && fail "accepted DATABASE_URL as the target"
ok "restore refuses an existing database, a non-restore name and DATABASE_URL"

# --- a failing run alerts and leaves the stored copies alone ------------------------
before=$(ls "$T/remote/daily" | wc -l)
DATABASE_URL="$SERVER/does_not_exist_$$" BACKUP_AGE_RECIPIENT="$RECIPIENT" BACKUP_REMOTE="offsite:$T/remote" \
  HEALTHCHECK_URL="http://127.0.0.1:$hc_port/hc" BACKUP_NOW=2026-12-01T10:17:00Z "$here/backup.sh" 2>>"$T/backup.log" \
  && fail "a failed dump exited 0"
grep -q '^/hc/fail ' "$T/pings" || fail "no /fail ping"
[ "$(ls "$T/remote/daily" | wc -l)" = "$before" ] || fail "a failed run changed the stored copies"
ok "a failed dump exits non-zero, pings /fail and prunes nothing"

BACKUP_AGE_RECIPIENT="" DATABASE_URL="$SRC_URL" BACKUP_REMOTE="offsite:$T/remote" "$here/backup.sh" 2>/dev/null \
  && fail "ran without an encryption key"
ok "refuses to run without BACKUP_AGE_RECIPIENT"

for bad in "$(grep -m1 '^AGE-SECRET-KEY' "$T/pq-key.txt")" "$PQ_RECIPIENT $old_recipient" "AGE1PQ1${PQ_RECIPIENT#age1pq1}" age1 ssh-ed25519; do
  BACKUP_AGE_RECIPIENT="$bad" DATABASE_URL="$SRC_URL" BACKUP_REMOTE="offsite:$T/remote" "$here/backup.sh" 2>/dev/null     && fail "accepted BACKUP_AGE_RECIPIENT=${bad:0:24}…"
done
ok "refuses a private key, two keys, upper case and non-age values as BACKUP_AGE_RECIPIENT"

echo "backup tests: $pass passed"
