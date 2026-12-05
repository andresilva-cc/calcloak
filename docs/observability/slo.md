# SLIs and SLOs

Suggested service-level indicators and objectives for the two backend services, `api` and `engine`. The targets are starting points for a multi-user instance; tune them for yours. A personal instance can get by with the uptime check and the engine heartbeat.

## Where the data comes from

| Source                           | What it gives you                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                    | Public. `200` if the API can reach Postgres and Redis, `503` otherwise.                                                                           |
| `GET /health/live`               | Public. `200` while the API process is up (no dependency checks).                                                                                 |
| `GET /v1/admin/metrics`          | Admin. In-process request counts per route/method/status and p50/p95/max latency per route. Resets when the API restarts.                         |
| `GET /v1/admin/queue-depth`      | Admin. BullMQ waiting/active/delayed/failed/completed counts per queue.                                                                           |
| `GET /v1/admin/engine-heartbeat` | Admin. Age of the engine's heartbeat row (`staleSeconds`, `healthy`).                                                                             |
| `sync_history` table             | One row per mapping direction per sync, with `outcome` (`success` / `failed`). Pruned daily to the last 14 days and at most 200 rows per mapping. |
| Engine logs (JSON on stdout)     | `token_refresh_outcome`, `queue_depth`, `queue_depth_threshold_breached`, `Sync cycle complete …`.                                                |

Admin endpoints need an `Authorization: Bearer <access token>` header from a signed-in admin, and access tokens last 15 minutes. For unattended checks, query the database or the logs instead (examples below).

---

## 1. API availability

**SLI:** fraction of uptime checks that get a `2xx` from `GET https://<your-api-host>/health` within 5 s.

**SLO:** ≥ 99.5 % over a rolling 30 days.

**How:** any external uptime monitor (e.g. UptimeRobot, Better Stack, a cron job with `curl -f`). Poll every minute and alert after 3 consecutive failures. Optionally check the web app URL too.

## 2. API error rate

**SLI:** fraction of API requests answered with a `5xx`, per 5-minute window.

**SLO:** ≤ 1 % over a rolling hour.

**How:** `GET /v1/admin/metrics` → `requests[]` (`route`, `method`, `status`, `count`). The counters are cumulative since the API started, so compare two snapshots. Your platform's HTTP logs work too.

## 3. Sync success rate

**SLI:** fraction of `sync_history` rows with `outcome = 'success'`, per hour.

**SLO:** ≥ 99 % over a rolling hour. A sustained drop points at a provider problem, revoked grants, or an engine bug.

```sql
SELECT count(*) FILTER (WHERE outcome = 'success')::float / NULLIF(count(*), 0) AS success_rate
FROM sync_history
WHERE started_at > now() - interval '1 hour';
```

## 4. Queue depth

**SLI:** waiting jobs in the `sync` queue, sampled every 60 s.

**SLO:** ≤ 500 waiting at all times; alert if breached for more than 5 minutes.

**How:** the engine's `queue_depth` log line (`queue = "sync"`, `waiting`), or `GET /v1/admin/queue-depth` → `queues[name = "sync"].waiting`. The engine already logs `queue_depth_threshold_breached` above 100 waiting.

## 5. Token-refresh health

**SLI:** share of `token_refresh_outcome` log lines with `outcome = "needs_reauth"` (other values: `success`, `transient_failure`).

**SLO:** ≤ 2 % over a rolling hour. A spike usually means a provider-side revocation wave or a token-rotation bug.

## 6. Engine liveness

**SLI:** age of the engine heartbeat.

**SLO:** under 300 s at all times. Older means the engine has crashed or lost its database connection.

```sql
SELECT extract(epoch FROM now() - last_heartbeat_at) AS stale_seconds
FROM worker_heartbeats
WHERE service = 'engine';
```

`GET /v1/admin/engine-heartbeat` returns the same value and reports `healthy: false` at 300 s or more.

---

## Not measurable yet

**Per-event sync latency** (webhook arrival to busy block written) needs a per-event arrival timestamp, which isn't stored today; the webhook arrival counter in Redis is an aggregate. With that in place, a reasonable SLO is ≥ 99 % of changes synced within 5 minutes of the webhook.

## Sentry alert rules (optional)

Only if you set `SENTRY_DSN`. Rules are configured in Sentry (**Alerts → Create Alert Rule**), not in code. A reasonable starting set for the `api` and `engine` projects:

| Rule        | Condition                              |
| ----------- | -------------------------------------- |
| New issue   | First occurrence of an issue           |
| Regression  | A resolved issue reappears             |
| Error spike | More than 10 events/min from one issue |
| Quota burn  | 75 % of the plan's quota used          |
