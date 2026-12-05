# Runbook: database restore

**Related:** [db-backup.md](db-backup.md) · [dr-scenarios.md](dr-scenarios.md) · [rollback.md](rollback.md)

Steps 1–3 assume the optional off-site backup job from [db-backup.md](db-backup.md). If you're restoring a plain `pg_dump` file, skip to [Step 4](#step-4-restore-into-a-target-database). If you're restoring your provider's own snapshot, use its dashboard instead and go to [Step 5](#step-5-verify).

## Prerequisites

```bash
brew install age awscli postgresql@16
# or on Debian/Ubuntu (postgresql-client-16 may need the PGDG apt repo):
sudo apt install age awscli postgresql-client-16
```

Export the **restore** (read) token from your password manager:

```bash
export AWS_ACCESS_KEY_ID=<restore token id>
export AWS_SECRET_ACCESS_KEY=<restore token secret>
export BACKUP_BUCKET=<your bucket>
export S3_ENDPOINT=<storage endpoint, e.g. https://<account-id>.r2.cloudflarestorage.com>   # omit on AWS
```

Save the age private key to a temporary file:

```bash
# Only the AGE-SECRET-KEY-1… line, not the public key comment.
echo "AGE-SECRET-KEY-1…" > /tmp/backup-age-key.txt
chmod 600 /tmp/backup-age-key.txt
```

## Step 1: List backups

```bash
aws s3 ls ${S3_ENDPOINT:+--endpoint-url "$S3_ENDPOINT"} \
  "s3://${BACKUP_BUCKET}/backups/postgres/" --recursive --human-readable --summarize
```

Pick the target date (`YYYY-MM-DD`).

## Step 2: Download

```bash
DATE=YYYY-MM-DD   # the backup date you picked
ENCRYPTED_FILE="/tmp/calcloak_${DATE}.dump.age"

aws s3 cp ${S3_ENDPOINT:+--endpoint-url "$S3_ENDPOINT"} \
  "s3://${BACKUP_BUCKET}/backups/postgres/${DATE}/calcloak_${DATE}.dump.age" "$ENCRYPTED_FILE"
```

## Step 3: Decrypt

```bash
DUMP_FILE="/tmp/calcloak_${DATE}.dump"

age --decrypt --identity /tmp/backup-age-key.txt --output "$DUMP_FILE" "$ENCRYPTED_FILE"
rm "$ENCRYPTED_FILE"
```

## Step 4: Restore into a target database

Always restore into a **new, empty** database first, never over the live one.

**Option A: a new Postgres on your platform** (for recovery). Create a fresh database alongside the current one, then:

```bash
TARGET_URL="postgres://<user>:<password>@<host>:<port>/<db>"
pg_restore --format=custom --no-acl --no-owner --dbname "$TARGET_URL" "$DUMP_FILE"
```

**Option B: a throwaway local Postgres** (for inspection and restore tests). Needs Docker:

```bash
docker run --rm -d --name calcloak-restore-test -e POSTGRES_PASSWORD=test -p 5433:5432 postgres:16
TARGET_URL="postgres://postgres:test@localhost:5433/postgres"
pg_restore --format=custom --no-acl --no-owner --dbname "$TARGET_URL" "$DUMP_FILE"
```

To put a restored database into service, see [Promote the restored database](#promote-the-restored-database).

## Step 5: Verify

```bash
psql "$TARGET_URL" <<'SQL'
SELECT relname AS table, n_live_tup AS row_count
FROM pg_stat_user_tables
ORDER BY n_live_tup DESC;
SELECT id, email, created_at FROM accounts ORDER BY created_at DESC LIMIT 5;
SQL
```

Expect `users`, `accounts`, `calendars`, `sync_mappings`, `event_links`, `webhook_subscriptions` and `audit_events` with plausible row counts, and recent accounts you recognise. `n_live_tup` is an estimate; run `ANALYZE;` first or use `count(*)` on a table if the numbers look off.

## Step 6: Clean up

```bash
rm -f "$DUMP_FILE" /tmp/backup-age-key.txt
docker stop calcloak-restore-test   # if you used Option B
```

## Promote the restored database

Only after Step 5 passes.

1. Set `DATABASE_URL` to the new database on **both** the API and the engine. Change both before restarting either, so they never point at different databases (on most platforms, set the variables with auto-deploy off, then redeploy).
2. Restart or redeploy the API and the engine. The API's pre-deploy step (or `npm run db:migrate`) applies any migrations newer than the backup.
3. Check the API can reach the database:

   ```bash
   curl -f https://<your-api-host>/health    # 200 means Postgres and Redis are reachable
   ```

The restored database must be used with the same `ENCRYPTION_KEY` that was in use when the backup was taken, or every account will need to reconnect.

## Restore test

Do this at least once after setting up backups, and again after large upgrades:

1. Run Steps 1–5 with Option B.
2. The time Steps 1–5 took is your real recovery time (RTO).
3. The age of the backup you used is your worst-case data loss (RPO). With a daily job, that's up to about 25 hours.
4. Clean up (Step 6).

Suggested targets for a daily backup: recovery under 4 hours, data loss under 25 hours.
