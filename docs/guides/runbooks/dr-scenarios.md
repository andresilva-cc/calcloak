# Runbook: disaster recovery

**Related:** [db-backup.md](db-backup.md) · [db-restore.md](db-restore.md) · [rollback.md](rollback.md)

Failures beyond a bad upgrade. For code regressions and bad migrations after an upgrade, see [rollback.md](rollback.md).

## Decision tree

```
Is the database reachable?
├── YES
│   ├── Data deleted or corrupted (DROP, TRUNCATE, mass DELETE) → Scenario 2
│   ├── Migration failed half-way                               → Scenario 3
│   └── ENCRYPTION_KEY lost or must be replaced                 → Scenario 4
└── NO  (provider or host outage)                               → Scenario 1
```

Redis needs no recovery plan: if it is wiped, the engine rebuilds every user's schedule when it restarts, and the next cycle redoes any lost jobs.

---

## Scenario 1: database host outage

**Detection:** `GET /health` returns `503` with `"db": "fail"`, or the API is unreachable; your provider's status page may show an incident.

1. If your provider acknowledges the outage, waiting is usually the fastest path.
2. If other people use your instance, let them know through whatever channel you normally use.

**If the data is lost, or the outage drags on (e.g. more than 4 hours):**

3. Get the latest off-site dump ([db-restore.md, Steps 1–3](db-restore.md#step-1-list-backups)).
4. Create a new Postgres: same provider in another region, a different provider, or your own server.
5. Restore into it ([Step 4](db-restore.md#step-4-restore-into-a-target-database)) and verify ([Step 5](db-restore.md#step-5-verify)).
6. Point the API and engine at it ([Promote the restored database](db-restore.md#promote-the-restored-database)).

**Data loss:** with a daily off-site job, up to about 25 hours. Your provider's snapshots may be newer, if they survived.

Without any backup, start from an empty database: users sign in again and reconnect their calendars. Their existing busy blocks are re-linked on the first sync rather than duplicated, because each block carries its source event ID.

---

## Scenario 2: accidental destructive SQL

**Detection:** data missing in the app, API errors after a manual database operation, or a `DROP TABLE` / `TRUNCATE` / mass `DELETE` in your logs.

**Stop the damage first.** If something is still deleting (e.g. a runaway script), stop the API and engine, then terminate remaining connections as a superuser:

```sql
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid();
```

**Recover, choosing the option that loses least:**

- **Option A (preferred): your provider's snapshot** from just before the incident, restored from its dashboard. Snapshots are usually newer than an off-site dump. If the restore gives you a new connection URL, update `DATABASE_URL` on the API and engine and redeploy both.
- **Option B: an off-site dump.** Follow [db-restore.md](db-restore.md) Steps 1–6, then [promote it](db-restore.md#promote-the-restored-database).

**Verify:** run the queries in [db-restore.md, Step 5](db-restore.md#step-5-verify) and confirm the missing data is back.

---

## Scenario 3: migration failed half-way

**Detection:** `drizzle-kit migrate` exits non-zero in the deploy log (or when you run `npm run db:migrate`); the API may crash-loop or return 500s.

`drizzle-kit migrate` applies pending migrations inside a transaction, so usually nothing was applied: fix the migration and run it again. If statements ran outside a transaction (e.g. you ran SQL by hand, or used `CONCURRENTLY`), the schema may be partly changed:

1. Check what drizzle considers applied:

   ```sql
   SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id DESC LIMIT 5;
   ```

2. Compare the schema with the failed migration file in `drizzle/`, and write SQL that brings it to a consistent state (e.g. add the constraint that didn't get created).
3. Capture that fix as a new migration so other environments get it too: `npx drizzle-kit generate --custom --name=fix_<migration>`, then `npm run db:migrate`.

See also [rollback.md, Scenario 3](rollback.md#scenario-3-bad-migration-code-is-fine) and [Migrations that lock tables](rollback.md#migrations-that-lock-tables).

---

## Scenario 4: ENCRYPTION_KEY loss or rotation

`ENCRYPTION_KEY` encrypts every OAuth token and webhook secret in the database (AES-256-GCM). There is no re-encryption tool, so **a lost key and a planned rotation end the same way: every connected calendar account must be reconnected.** Rotate only if the key may have leaked.

Changing the key does not by itself mark accounts as needing reconnection; syncs just start failing on decryption errors. So clear the old ciphertext explicitly:

1. Generate a new key:

   ```bash
   openssl rand -hex 32
   ```

2. Stop the engine, then mark every account for reconnection and drop the webhook subscriptions (their secrets can't be decrypted either; the engine recreates them once accounts are reconnected):

   ```sql
   BEGIN;
   UPDATE accounts SET access_token = '', refresh_token = '', status = 'needs_reauth'
   WHERE deleted_at IS NULL;
   DELETE FROM webhook_subscriptions;
   COMMIT;
   ```

3. Set the new `ENCRYPTION_KEY` on **both** the API and the engine, then redeploy or restart both.
4. Save the new key in your password manager.
5. The engine sends each affected user an in-app notification (and an email, if email is configured) asking them to reconnect. Tell them anyway: they need to reconnect their Google and Microsoft accounts in the web app. Their mappings and busy blocks are kept, and sync resumes once each account is reconnected.

**Prevention:** keep a copy of `ENCRYPTION_KEY` in a password manager from day one. See [db-backup.md](db-backup.md#secrets-to-keep-off-platform).

---

## Suggested recovery targets

| Scenario                         | Time to recover                | Data loss                          |
| -------------------------------- | ------------------------------ | ---------------------------------- |
| Host outage, data intact         | Provider's resolution          | None                               |
| Host outage, data lost           | < 4 hours                      | < 25 hours (daily dump)            |
| Accidental DROP / DELETE         | < 2 hours                      | Back to the latest snapshot        |
| Failed migration                 | < 1 hour                       | None                               |
| `ENCRYPTION_KEY` lost or rotated | < 1 hour, plus user reconnects | No database data; all OAuth tokens |

Measure your real numbers with a [restore test](db-restore.md#restore-test).
