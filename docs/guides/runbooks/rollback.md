# Runbook: rollback

**Related:** [db-backup.md](db-backup.md) · [db-restore.md](db-restore.md) · [dr-scenarios.md](dr-scenarios.md)

Covers a bad upgrade of your instance: API, engine, web (static build) and database schema. Platform steps are given generically; on most platforms (e.g. Railway, Render, Fly.io, a VPS with Docker) "redeploy the previous version" is a button or a single command.

## Decision tree

```
Did the upgrade include new files in drizzle/?
├── NO  → Which part broke?
│         ├── API or engine → Scenario 1
│         └── Web app       → Scenario 2
└── YES → Is the code also broken, or just the migration?
          ├── Just the migration → Scenario 3
          └── Both               → Scenario 4
```

Engine down without any upgrade: Scenario 5.

To see whether an upgrade includes migrations: `git diff --stat <old-commit> <new-commit> -- drizzle/`.

---

## Scenario 1: API or engine regression, no migration

**Symptoms:** API returns 5xx or wrong data, or sync jobs stop, right after an upgrade. No new files in `drizzle/`.

Redeploy the previous version of the broken service. On a platform: open the service's deployment list and redeploy the last good one. From source: check out the previous release and restart.

```bash
git checkout <last-good-commit>
npm ci
# restart the api and/or engine processes
```

**Verify:**

- API: `curl -f https://<your-api-host>/health` returns `200`.
- Engine: its logs show `Sync cycle complete: …` within one poll interval (15 minutes by default).

---

## Scenario 2: web app regression

**Symptoms:** blank page, broken UI, or JS errors after a web deploy.

Serve the previous static build. On hosts with deployment history (e.g. Vercel, Netlify, Cloudflare Pages), promote the previous deployment. Otherwise rebuild the last good commit:

```bash
git checkout <last-good-commit>
VITE_API_BASE_URL=https://<your-api-host> npm -w @calcloak/web run build
# upload packages/web/dist/
```

**Verify:** load the web app and sign in.

---

## Scenario 3: bad migration, code is fine

**Symptoms:** the migration step broke something (wrong column type, bad constraint), but the new code is otherwise correct. Redeploying the old code doesn't help, because the database is ahead of it.

Drizzle migrations only move forward. Fix it with a **compensating migration**:

```bash
# 1. Find which migration ran: the deploy log of `drizzle-kit migrate`, or
#    psql "$DATABASE_URL" -c 'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id DESC LIMIT 5;'

# 2. Create the fix. Either edit packages/shared/src/db/schema.ts and generate:
npx drizzle-kit generate
#    or write the SQL by hand in an empty migration:
npx drizzle-kit generate --custom --name=compensating_fix

# 3. Apply it
npm run db:migrate
# then restart the api and engine (or deploy, if your platform runs migrations on deploy)
```

---

## Scenario 4: bad migration and bad code

**Symptoms:** the schema change and the code that depends on it are both broken. Rolling back only the code leaves it running against a schema it doesn't know.

**Option A (preferred): revert the code and add a compensating migration.**

```bash
git revert <bad-commit>
npx drizzle-kit generate --custom --name=revert_bad_schema
# write SQL that undoes the bad change, then:
npm run db:migrate
# restart or redeploy api and engine
```

**Option B (last resort): restore a backup.** This **loses everything written after the backup**, so check its timestamp first. Restore the snapshot from before the migration (your provider's dashboard) or an off-site dump ([db-restore.md](db-restore.md)), then redeploy the last good code (Scenario 1).

**Verify:** `curl -f https://<your-api-host>/health`, and spot-check recent data (e.g. the newest rows in `accounts` and `sync_mappings`).

---

## Migrations that lock tables

A plain `DROP INDEX` + `CREATE [UNIQUE] INDEX` takes an exclusive lock on the table while the index builds, and sync reads and writes to that table wait.

- `drizzle/0005_widen_event_links_unique_idx.sql` rebuilds the `event_links` unique index this way. On a small database it takes milliseconds. On a large `event_links` table, expect sync to stall briefly while it runs.
- For your own large-table index changes, prefer `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY`. These can't run inside a transaction, and `drizzle-kit migrate` wraps migrations in one, so run them by hand in `psql` during a quiet period.
- **If a migration is stuck on an index build**, let it finish. Killing it can leave an invalid index. If you must abort, afterwards run `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` and `DROP INDEX` anything it lists before retrying.

---

## Scenario 5: engine down, no upgrade

**Symptoms:** no sync activity and no recent engine logs; the API is healthy. `GET /v1/admin/engine-heartbeat` reports `healthy: false`, or the heartbeat in `worker_heartbeats` is more than 5 minutes old.

1. Check the engine's status on your platform (or `docker ps` / `systemctl status`).
2. If it's stopped, start or redeploy it.
3. If it keeps dying, look for memory exhaustion in its logs and in your platform's metrics (search for `OOM`, `killed`, `signal`).

**Checklist:**

- CPU and memory around the time it stopped.
- If Sentry is on, unhandled exceptions just before.
- No logs at all usually means the host killed the container. Raise the memory limit or contact your provider if it recurs.
- A process that exits cleanly (code 0) is still down. Make sure the engine has an **always restart** policy, not "on failure". `packages/engine/railway.toml` sets `restartPolicyType = "ALWAYS"` for Railway; use `restart: always` in Docker Compose or `Restart=always` in systemd.
