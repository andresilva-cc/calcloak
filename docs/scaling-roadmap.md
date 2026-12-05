# Scaling roadmap

Known scaling limits for a large multi-user Calcloak instance, and what is already in place for each. A personal, family or small-team instance will not hit any of them.

There are four limits, at increasing user counts, so each one becomes the binding constraint in turn. Revisit this page each time your instance doubles in active users.

## Summary

| Limit | Active users | What breaks                                         | Status                                                        |
| ----- | ------------ | --------------------------------------------------- | ------------------------------------------------------------- |
| 1     | ~1,000       | Sync worker saturation                              | Handled by default config                                     |
| 2     | ~2,000       | Google Calendar API daily quota                     | Monitored; raising the quota is a manual step in Google Cloud |
| 3     | ~3,000       | Sentry monthly event quota (only if Sentry is on)   | Handled by default config                                     |
| 4     | ~10,000      | Webhook renewal can't finish within its 6 h cadence | Not handled                                                   |

---

## 1. ~1,000 users: sync worker saturation

**What breaks.** A sync cycle takes about 5 s. Around 1,000 users, demand reaches about 67 sync jobs per minute. A worker processing one job at a time clears at most 12 per minute, so the queue grows without bound and sync latency climbs from seconds to hours.

**What's in place.**

- The sync worker runs 10 jobs in parallel by default (`SYNC_WORKER_CONCURRENCY`).
- `runSyncCycle` takes a per-user Redis lock, so parallel workers never run the same user twice.
- Sync jobs have a 5-minute BullMQ lock, and completed and failed jobs are pruned (`removeOnComplete` / `removeOnFail`) to bound Redis memory.

**When to act.** The `sync` queue's waiting count stays high (see [Signals](#signals)). Raise `SYNC_WORKER_CONCURRENCY`, and raise `DATABASE_POOL_MAX` with it (see `.env.example`).

---

## 2. ~2,000 users: Google API quota

**What breaks.** A Google Cloud project gets 1,000,000 Calendar API queries per day by default. At about 300 calls per user per day, that runs out around 3,300 users. Past that, calls return `rateLimitExceeded` and sync fails for everyone on your OAuth client.

**What's in place.** The provider-quota breaker keeps a daily per-provider call estimate in Redis (`quota:{provider}:{YYYYMMDD}`). At 80 % of the ceiling it skips mappings on that provider until UTC midnight and raises one alert per day (logs, plus Sentry if configured). Ceilings are set with `PROVIDER_QUOTA_GOOGLE_DAILY` and `PROVIDER_QUOTA_MICROSOFT_DAILY`.

**When to act.** At about 2,000 active users, request a quota increase for your project in the Google Cloud console. Approval can take weeks, hence the margin. Raise `PROVIDER_QUOTA_GOOGLE_DAILY` once it is granted.

---

## 3. ~3,000 users: Sentry quota

Only relevant if you set `SENTRY_DSN`.

**What breaks.** Capturing every error lets a single error storm exhaust a small monthly Sentry quota in hours. After that, new errors are dropped, exactly when you need them.

**What's in place.** Errors are sampled at 0.25 by default (`SENTRY_SAMPLE_RATE`), and a `beforeSend` hook scrubs events and collapses repeats of the same error.

**When to act.** If your Sentry usage approaches its plan limit, lower `SENTRY_SAMPLE_RATE`.

---

## 4. ~10,000 users: webhook renewal falls behind

**What breaks.** The `webhook-renew` job runs every 6 hours and renews subscriptions one at a time. At about 10,000 users there are about 30,000 subscriptions (one per source calendar), and a serial pass takes over 4 hours. Subscriptions then expire before the pass reaches them, providers stop sending webhooks, and sync silently falls back to polling (15-minute latency instead of seconds).

**What would fix it.** Renew in parallel instead of serially: raise renewal concurrency, shard the expiring set across workers (for example by expiry bucket), and batch the expiring-subscription query.

**When to act.** Approaching 10,000 users, or when a renewal pass takes more than about 3 hours (half the cadence). This is the only limit that degrades quietly instead of failing loudly.

**Status.** Not handled. Renewal is a serial loop in `runWebhookRenewal` (`packages/engine/src/sync/webhooks.ts`). Contributions welcome.

---

## Signals

Each limit has a signal that shows it coming:

- **Queue depth** (limit 1). Every 60 s the engine logs `queue_depth` per queue, and logs `queue_depth_threshold_breached` (plus a Sentry alert if configured) when `sync` has more than 100 waiting jobs or any queue has more than 5 failed. Also available at `GET /v1/admin/queue-depth`.
- **Provider-quota counter** (limit 2). The 80 % trip and its daily alert.
- **Webhook zero-delivery check** (limit 4). The engine counts webhook arrivals per provider and warns when active subscriptions exist but no webhook arrived within `WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES` (default 1,440, i.e. 24 h). Renewal falling behind shows up as arrivals dropping to zero.
- **Per-user webhook breaker** (limit 4). Caps webhook enqueues per user per minute, so one noisy calendar can't distort the signals above.
- **Request and token-refresh metrics** (all). Per-route request counts and latency, and `token_refresh_outcome` logs. See [observability/slo.md](./observability/slo.md).
