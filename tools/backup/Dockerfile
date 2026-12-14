# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook
#
# The nightly backup job (tools/backup/backup.sh) as a Railway cron service.
# Build context is this folder: on Railway, set the service's Root Directory
# to /tools/backup (docs/BACKUPS.md); locally, `docker build tools/backup`.
# pg_dump must be at least the server's major version: Railway's Postgres
# template runs 18, so this uses the postgres:18 client tools.
FROM postgres:18

# age >= 1.3 for post-quantum (ML-KEM-768 + X25519) recipients, "age1pq1…".
# Debian stable's age is older (no PQ support), so this installs the official
# release binary from github.com/FiloSottile/age, pinned by version and
# SHA-256 (the digests GitHub lists for the release assets; each asset also has
# a Sigsum proof, see the age README). To upgrade: change AGE_VERSION and both
# digests, from https://github.com/FiloSottile/age/releases, and the same
# values in the backup job of .github/workflows/ci.yml (CI checks they match).
ARG AGE_VERSION=v1.3.2
ARG AGE_SHA256_AMD64=cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10
ARG AGE_SHA256_ARM64=6b8dc4333c53a5a57c9e5834e3a48f92605d7154014cd07269ff3327db5d37f4
# Set by BuildKit; the classic builder leaves it empty (amd64 then).
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends rclone curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && arch="${TARGETARCH:-amd64}" \
 && case "$arch" in \
      amd64) sha="$AGE_SHA256_AMD64" ;; \
      arm64) sha="$AGE_SHA256_ARM64" ;; \
      *) echo "no pinned age binary for $arch" >&2; exit 1 ;; \
    esac \
 && tgz="age-$AGE_VERSION-linux-$arch.tar.gz" \
 && curl -fsSL --proto '=https' --tlsv1.2 -o "/tmp/$tgz" "https://github.com/FiloSottile/age/releases/download/$AGE_VERSION/$tgz" \
 && echo "$sha  /tmp/$tgz" | sha256sum -c - \
 && tar -xzf "/tmp/$tgz" -C /tmp age/age age/age-keygen \
 && install -m 755 /tmp/age/age /tmp/age/age-keygen /usr/local/bin/ \
 && rm -rf "/tmp/$tgz" /tmp/age \
 && age --version
COPY backup.sh restore.sh /usr/local/bin/
RUN chmod 755 /usr/local/bin/backup.sh /usr/local/bin/restore.sh
USER postgres
ENTRYPOINT []
# Railway skips a cron run while the previous one is still active, so a hung
# run must not live forever: it's stopped after 50 minutes (the missing
# success ping then raises the alert).
CMD ["timeout", "-s", "TERM", "3000", "/usr/local/bin/backup.sh"]
