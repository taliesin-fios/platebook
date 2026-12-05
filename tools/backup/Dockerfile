# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook
#
# The nightly backup job (tools/backup/backup.sh) as a Railway cron service.
# Build context is this folder: on Railway, set the service's Root Directory
# to /tools/backup (docs/BACKUPS.md); locally, `docker build tools/backup`.
# pg_dump must be at least the server's major version: Railway's Postgres
# template runs 18, so this uses the postgres:18 client tools.
FROM postgres:18
RUN apt-get update \
 && apt-get install -y --no-install-recommends age rclone curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY backup.sh restore.sh /usr/local/bin/
RUN chmod 755 /usr/local/bin/backup.sh /usr/local/bin/restore.sh
USER postgres
ENTRYPOINT []
# Railway skips a cron run while the previous one is still active, so a hung
# run must not live forever: it's stopped after 50 minutes (the missing
# success ping then raises the alert).
CMD ["timeout", "-s", "TERM", "3000", "/usr/local/bin/backup.sh"]
