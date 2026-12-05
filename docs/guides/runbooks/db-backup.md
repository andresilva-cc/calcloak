# Runbook: database backup

**Related:** [db-restore.md](db-restore.md) · [dr-scenarios.md](dr-scenarios.md) · [rollback.md](rollback.md)

## Overview

Postgres holds everything that matters on your instance. Most managed Postgres providers (e.g. Railway, Neon, Supabase, RDS) keep automatic snapshots, but those live with the same provider, so they don't protect you against a provider or account outage. A self-managed Postgres (e.g. `docker compose` on a VPS) has no snapshots unless you set them up.

This page describes an **optional off-site backup job**. Nothing in Calcloak depends on it. For a one-off copy, the `pg_dump` command in [SELF_HOSTING.md](../../../SELF_HOSTING.md#9-backups) is enough.

## Recipe: encrypted off-site dumps

Any scheduler works (cron on a VPS, a CI cron job, your platform's scheduled jobs). The job:

1. Runs `pg_dump` in custom format (`-Fc`).
2. Encrypts the dump with [`age`](https://github.com/FiloSottile/age), using a public key whose private key is kept off the machine running the job.
3. Uploads it to S3-compatible storage at a different provider (e.g. Cloudflare R2, Backblaze B2, AWS S3).
4. Verifies the upload and deletes the local files.

Once a day at a quiet hour (e.g. 04:00 UTC) is enough for most instances.

### Minimal script

```bash
#!/usr/bin/env bash
set -euo pipefail

: "${BACKUP_DATABASE_URL:?}" "${BACKUP_AGE_PUBLIC_KEY:?}" "${BACKUP_BUCKET:?}"

STAMP=$(date -u +%Y-%m-%d)
DUMP="calcloak_${STAMP}.dump"

pg_dump -Fc --no-owner --no-privileges "$BACKUP_DATABASE_URL" -f "$DUMP"
age -r "$BACKUP_AGE_PUBLIC_KEY" -o "$DUMP.age" "$DUMP"
rm -f "$DUMP"

# S3-compatible upload (set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, and S3_ENDPOINT for non-AWS storage)
aws s3 cp "$DUMP.age" "s3://${BACKUP_BUCKET}/backups/postgres/${STAMP}/${DUMP}.age" ${S3_ENDPOINT:+--endpoint-url "$S3_ENDPOINT"}
aws s3api head-object --bucket "$BACKUP_BUCKET" --key "backups/postgres/${STAMP}/${DUMP}.age" ${S3_ENDPOINT:+--endpoint-url "$S3_ENDPOINT"}
rm -f "$DUMP.age"
```

Use a `pg_dump` whose major version is equal to or newer than the server's (Postgres 16+).

### Setup

1. **Generate an age keypair** locally (`brew install age` / `apt install age`):

   ```bash
   age-keygen -o backup-key.txt
   grep "public key:" backup-key.txt   # the age1… value is BACKUP_AGE_PUBLIC_KEY
   ```

   Store the private key (`AGE-SECRET-KEY-1…`) in your password manager, then delete `backup-key.txt`.

2. **Create a bucket** at a provider other than your database host. Add a lifecycle rule on the `backups/postgres/` prefix that deletes objects after about 30 days.

3. **Create two access tokens:**
   - **Job token, write-only** (plus head/list so the verify step works). This is the only credential the job gets.
   - **Restore token, read-capable.** Keep it in your password manager and use it only when restoring. Never give it to the job, so a leaked job secret can't read your backups.

4. **Configure the job's secrets:** `BACKUP_DATABASE_URL` (add `?sslmode=require` if your provider needs TLS), `BACKUP_AGE_PUBLIC_KEY`, `BACKUP_BUCKET`, the write-only token, and `S3_ENDPOINT` if you're not on AWS.

5. **Check the first run:** the object exists in the bucket with a non-zero size. Then do a test restore ([db-restore.md](db-restore.md#restore-test)).

## Secrets to keep off-platform

**age private key.** Without it, no off-site backup can be decrypted. To rotate: generate a new keypair, update `BACKUP_AGE_PUBLIC_KEY`, wait for one successful backup under the new key, and keep the old private key until its backups have aged out.

**`ENCRYPTION_KEY`.** Encrypts OAuth tokens and webhook secrets in the database. Without it, a restored database is useless and every user must reconnect their calendars. Keep a copy in your password manager. See [dr-scenarios.md](dr-scenarios.md#scenario-4-encryption_key-loss-or-rotation).

| Secret                    | Where to keep it                     | Rotate                                            |
| ------------------------- | ------------------------------------ | ------------------------------------------------- |
| age private key           | Password manager only                | On suspected exposure; otherwise yearly           |
| `ENCRYPTION_KEY`          | Service env vars + password manager  | Only on suspected exposure (users must reconnect) |
| Job storage token (write) | Scheduler secrets + password manager | On suspected exposure; otherwise yearly           |
| Restore storage token     | Password manager only, never the job | On suspected exposure; otherwise yearly           |

## Troubleshooting

- **`pg_dump` exits non-zero:** `BACKUP_DATABASE_URL` is wrong or the database isn't reachable from where the job runs. Check host and port, and that public networking is enabled if the job runs outside your platform.
- **age fails:** `BACKUP_AGE_PUBLIC_KEY` must be the raw `age1…` string, not the `# public key: …` comment line.
- **Upload fails:** wrong credentials, endpoint, or bucket name (case-sensitive). Check the token can write to that bucket.
