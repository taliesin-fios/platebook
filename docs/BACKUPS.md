# Backups

Platebook's database holds chefs' clients, allergies, addresses, sessions and invoices. This page sets up a nightly, encrypted, off-site backup and explains how to restore one **into a new database**. Never restore over the production database.

## Why this job exists

On Railway's **Hobby** plan there are no built-in database backups: railway.com/pricing lists "Built-in database and volume backups" for Pro and Enterprise only. Point-in-time recovery is managed from the same Backups tab. The in-app `AUTO_BACKUP` option writes dumps to the app's own disk, which on Railway has no volume and is wiped on every deploy, so it isn't a backup there.

## What it does

`tools/backup/backup.sh` runs once a night as a **Railway cron service** in the same project:

1. `pg_dump` (custom format, Postgres 18 client) over Railway's **private network**. The database never needs a public port.
2. Checks the dump with `pg_restore --list` and makes sure it contains the `accounts` table.
3. Encrypts it with [age](https://age-encryption.org) using your **public** key. The private key never goes to Railway or the storage provider, so a leaked storage key doesn't leak client data.
4. Uploads it with rclone to **private** S3-compatible storage off Railway, then checks the uploaded size.
5. Keeps the newest **7 daily** copies, plus **4 weekly** copies made on Sundays (UTC). Old copies are deleted only after the new one is safely uploaded.
6. Pings an alert service when it starts, when it succeeds and when it fails. If a run fails **or never happens**, you get an email.

Cost: the cron container runs for under a minute a day (cents per month). Storage for a small database fits in the free tiers below. Recovery point: up to 24 hours of data can be lost.

## One-time setup

### 1. Make the encryption key (on your own computer)

```bash
age-keygen -o platebook-backup-key.txt      # prints "Public key: age1…"
```

- The **public key** (`age1…`) goes into Railway as `BACKUP_AGE_RECIPIENT`.
- The **private key file** is the only way to read the backups. Keep it in your password manager **and** one offline copy. Never put it in Railway, GitHub or the storage bucket. If you lose it, every backup is unreadable.

### 2. Make a private bucket

Any S3-compatible store works. Two with a free tier:

- **Cloudflare R2** (10 GB free, no egress fees): create a bucket such as `platebook-backups` (buckets are private by default; leave public access off). Then create an **R2 API token** with *Object Read & Write* scoped to **that bucket only**, and note the Access Key ID, Secret Access Key and the S3 endpoint `https://<account-id>.r2.cloudflarestorage.com`.
- **Backblaze B2** (10 GB free): create a **private** bucket and an application key restricted to that bucket.

Don't use a public bucket, GitHub artifacts or the repository. Optionally turn on object versioning or a lifecycle rule as a second safety net.

### 3. Make the failure alert

At [healthchecks.io](https://healthchecks.io) (free), create a check with:

- Schedule: cron `17 10 * * *`, time zone **UTC** (the same as the Railway cron schedule in step 4).
- Grace time: 1 hour.
- Integration: your email.

Copy its ping URL (`https://hc-ping.com/<uuid>`). Any service that accepts `/start` and `/fail` pings works the same way.

### 4. Add the cron service in Railway

Start from an **empty** service, so its settings are in place before the first build:

1. In the Platebook project: **+ Create → Empty Service**, and name it `backup`.
2. **Settings → Source**: connect the repo `taliesin-fios/platebook`, branch `main`, and set **Root Directory** to `/tools/backup`. The service then builds only that folder with its `Dockerfile`, and never picks up the app's root `railway.json`.
3. **Settings → Deploy**:
   - **Cron Schedule**: `17 10 * * *` (UTC).
   - **Restart Policy**: **Never**. The job exits when it's done.
4. **Settings → Networking**: don't generate a domain. The job serves nothing.
5. Add the variables below, then **Deploy** the staged changes.

**Variables** (Railway → backup → Variables):

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (the private URL) |
| `BACKUP_AGE_RECIPIENT` | your `age1…` public key |
| `BACKUP_REMOTE` | `offsite:platebook-backups` (the bucket name) |
| `RCLONE_CONFIG_OFFSITE_TYPE` | `s3` |
| `RCLONE_CONFIG_OFFSITE_PROVIDER` | `Cloudflare` (or `Other` for B2) |
| `RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID` | from step 2 |
| `RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY` | from step 2 (mark it **sealed**) |
| `RCLONE_CONFIG_OFFSITE_ENDPOINT` | R2: `https://<account-id>.r2.cloudflarestorage.com`; B2: `https://s3.<region>.backblazeb2.com` |
| `RCLONE_CONFIG_OFFSITE_REGION` | R2: `auto`; B2: your bucket's region |
| `HEALTHCHECK_URL` | `https://hc-ping.com/<uuid>` |

Optional: `BACKUP_KEEP_DAILY` (default 7), `BACKUP_KEEP_WEEKLY` (default 4), `BACKUP_WEEKLY_DAY` (1 = Monday … 7 = Sunday, the default).

### 5. Run it once and check

Deploy the service, then trigger one run outside the schedule with the Railway CLI (`railway cron run`, see `railway cron list`). Check that:

- The deploy log ends with `[backup] platebook backup ok: platebook_<time>.dump.age …`.
- The bucket has `daily/platebook_<time>.dump.age` (and `weekly/…` on a Sunday).
- healthchecks.io shows the check as **up**.

Then do a test restore (below). A backup you haven't restored isn't proven.

## Restore into a new database

You need `psql`, `pg_restore` (**version 18 or newer**, since dumps come from pg_dump 18), `age` and `rclone`, or Docker (option B).

The script `tools/backup/restore.sh`:

- **creates** the target database itself and stops if one of that name already exists;
- refuses any target whose name doesn't start with `platebook_restore`, or that equals `DATABASE_URL` / `SOURCE_DATABASE_URL`;
- creates the `chef_app` role the RLS policies need (if missing), restores in one transaction and stops on the first error;
- prints row counts for the main tables, and compares them with `SOURCE_DATABASE_URL` if you set it (read-only).

### Option A: on your computer

```bash
# 1. A throwaway Postgres 18 (or use any server you control)
docker run -d --name pb-restore -e POSTGRES_PASSWORD=restore -p 55432:5432 postgres:18

# 2. Storage access: the same RCLONE_CONFIG_OFFSITE_* values as in Railway
export RCLONE_CONFIG_OFFSITE_TYPE=s3 RCLONE_CONFIG_OFFSITE_PROVIDER=Cloudflare \
       RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=… RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=… \
       RCLONE_CONFIG_OFFSITE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com RCLONE_CONFIG_OFFSITE_REGION=auto
export BACKUP_REMOTE=offsite:platebook-backups

# 3. Restore the newest copy into a NEW database
TARGET_DATABASE_URL=postgres://postgres:restore@localhost:55432/platebook_restore_$(date +%Y%m%d) \
BACKUP_AGE_IDENTITY=~/platebook-backup-key.txt \
  tools/backup/restore.sh latest
```

To restore a particular copy, download it (`rclone copy offsite:platebook-backups/daily/platebook_20261128T101700Z.dump.age .`) and pass the file instead of `latest`.

### Option B: inside the backup image

Same steps, with the tools from the image (build it with `docker build -t platebook-backup tools/backup`):

```bash
docker run --rm -it --network host \
  -v ~/platebook-backup-key.txt:/key.txt:ro -e BACKUP_AGE_IDENTITY=/key.txt \
  -e TARGET_DATABASE_URL=postgres://postgres:restore@localhost:55432/platebook_restore_20261128 \
  -e BACKUP_REMOTE -e RCLONE_CONFIG_OFFSITE_TYPE -e RCLONE_CONFIG_OFFSITE_PROVIDER \
  -e RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID -e RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY \
  -e RCLONE_CONFIG_OFFSITE_ENDPOINT -e RCLONE_CONFIG_OFFSITE_REGION \
  platebook-backup restore.sh latest
```

### Check a backup against production (row counts)

Add `SOURCE_DATABASE_URL` pointing at production. It's only read (`SELECT count(*)`), never written. To reach Railway's Postgres from outside, enable a temporary TCP proxy on the Postgres service and use its public URL; turn the proxy off again afterwards. Counts can differ slightly if chefs changed data since the backup ran. Row counts need a superuser connection (Railway's `postgres` user is one), because row-level security is forced on the tenant tables.

### If production is lost: switch the app to a restored database

1. In Railway, add a **new** Postgres service (e.g. `Postgres-restored`). Leave the old one untouched.
2. Restore into it as above, using its connection URL with a database name like `platebook_restore_20261128`.
3. Check the row counts, then sign in on a copy of the app pointed at it, if you can.
4. Point the `platebook` service's `DATABASE_URL` at the restored database and redeploy. Migrations that are already applied are skipped (the restored `_sqlx_migrations` table records them).
5. Keep the old database until you're sure, then remove it.

Afterwards, drop throwaway restore databases (`DROP DATABASE "platebook_restore_…";`) or the container (`docker rm -f pb-restore`), and delete any decrypted dump files.

## Routine

- **Monthly**: restore the latest backup with option A and check the counts. It takes a few minutes.
- **When healthchecks.io emails you**: read the backup service's deploy log in Railway. Typical causes: a storage key expired or was revoked, the bucket was renamed, or the Postgres major version moved past the image's `pg_dump` (update `FROM postgres:18` in `tools/backup/Dockerfile`).

## Privacy

Encrypted copies of deleted accounts and clients stay in backups until they rotate out: up to about 4 weeks with the default 7 daily + 4 weekly copies. `docs/DATA.md` says copies may remain in backups "until those backups expire".

## Testing the scripts

`tools/backup/test.sh` runs the backup and restore end to end on one machine. It fills a scratch database with synthetic data through the API, uses an rclone local-disk remote instead of S3, a throwaway age key and a local stand-in for the alert URL. It simulates 30 nights of retention, restores into a new database, compares counts and checks the safety refusals. Nothing leaves the machine.

```bash
node server-rs/scripts/cargo.mjs build
PG_ADMIN_URL=postgres://postgres@localhost:5432/postgres npm run test:backup
```
