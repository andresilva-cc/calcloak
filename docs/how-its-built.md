# How Calcloak is built

Calcloak copies the _shape_ of your personal calendars into your work calendar as plain “Busy” blocks, so colleagues stop booking over your dentist appointment without ever seeing what it is. This page explains how the system is put together, the trade-offs in the sync engine, the privacy model, and the lessons that shaped the code.

It describes the code as it is today. [architecture.md](./architecture.md) is the longer, full design record, including alternatives considered; [scenarios/](./scenarios/README.md) is the catalog of edge cases the engine is expected to handle.

---

## Architecture at a glance

Calcloak is an npm-workspaces monorepo with five packages:

| Package           | What it is                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `packages/web`    | Vite + React single-page app: sign-in, connecting accounts, creating mappings, dashboard, settings |
| `packages/api`    | [Hono](https://hono.dev) HTTP API: auth, account/OAuth flows, mapping CRUD, webhook receivers      |
| `packages/engine` | BullMQ worker process: every sync job, webhook subscription lifecycle, cleanup, maintenance jobs   |
| `packages/shared` | Drizzle schema, token encryption, Redis helpers, shared types, logging/observability helpers       |
| `packages/ui`     | Shared UI components and design tokens, used by the web app and the project website                |

Two stateful services back them:

- **PostgreSQL** holds users, connected accounts (with encrypted tokens), calendars, sync mappings, the event links that tie each source event to its busy block, sync history, notifications and webhook subscriptions.
- **Redis** holds the BullMQ queues plus short-lived coordination state: per-user sync locks, per-account token-refresh locks, rate-limit counters, provider quota counters, and magic-link sign-in tokens.

The API and the engine never call each other directly. The API writes to Postgres and enqueues jobs in Redis; the engine consumes jobs and talks to Google Calendar and Microsoft Graph. Only the engine writes busy blocks.

### From a source event to a busy block

```mermaid
flowchart TB
    SRC[(Personal calendar<br/>Google / Microsoft)]
    POLL[15-min poll scheduler]

    subgraph API["packages/api (Hono)"]
        WH["/v1/webhooks/google<br/>/v1/webhooks/microsoft"]
    end

    subgraph Redis
        Q[[BullMQ 'sync' queue]]
    end

    subgraph Engine["packages/engine (BullMQ worker)"]
        CYCLE[runSyncCycle<br/>per user]
        MAP[runSyncMapping<br/>per mapping]
    end

    LOCK{{Redis: per-user cycle lock}}
    DST[(Work calendar<br/>Google / Microsoft)]
    PG[(PostgreSQL<br/>event_links, sync tokens,<br/>sync_history)]

    SRC -- push notification --> WH
    WH -- verify token, per-user cap,<br/>enqueue (30 s dedup) --> Q
    POLL --> Q
    Q --> CYCLE
    CYCLE -- acquire --> LOCK
    CYCLE --> MAP
    SRC -- incremental list<br/>(syncToken / delta link) --> MAP
    MAP -- create / update / delete<br/>"Busy" block --> DST
    MAP -- link + token + history --> PG
```

Step by step:

1. Something changes in a source calendar. Google sends a push notification on the calendar’s watch channel; Microsoft Graph sends a change notification for the calendar’s subscription. Neither says _what_ changed.
2. The API looks up the subscription, verifies the shared secret (Google channel token or Graph `clientState`, compared in constant time against an encrypted copy), checks the per-user webhook rate cap, and enqueues a `calendar-sync` job for that **user**. Jobs are deduplicated for 30 seconds, because a single edit to a recurring event can produce several notifications.
3. A worker picks up the job and runs `runSyncCycle(userId)` under a per-user Redis lock.
4. For each of the user’s active mappings, the engine obtains a valid token for each account involved, asks the source provider for changes since the stored sync token, and decides per event whether to create, update, or delete a busy block in the destination.
5. Each busy block gets an `event_links` row (source event ID ↔ destination event ID, start/end, status). The new sync token and a `sync_history` row are stored.

Webhooks only make sync faster. A per-user poll every 15 minutes (`SYNC_POLL_INTERVAL_MS`) runs the same cycle, so a lost notification costs latency, not correctness.

### Recurring jobs

| Job                          | Cadence                              | Purpose                                                                      |
| ---------------------------- | ------------------------------------ | ---------------------------------------------------------------------------- |
| `calendar-sync` (per user)   | every 15 min, plus webhook-triggered | Incremental sync of all mappings                                             |
| `window-refresh` (per user)  | daily, staggered per user            | Full-window rescan: new recurring instances, drift repair, orphan cleanup    |
| `subscribed-sync` (per user) | hourly                               | Windowed polling of read-only/subscribed calendars that cannot have webhooks |
| `webhook-renew`              | every 6 h                            | Renew subscriptions expiring within 24 h, then fill gaps                     |
| `calendar-refresh`           | daily, plus on demand                | Discover calendars created after the account was connected                   |
| cleanup jobs                 | daily                                | Prune sync history, notifications, audit events, expired sessions            |

The daily window refresh is staggered by hashing the user ID into a minute-of-day slot (`crc32(userId) % 1440`), so a large install never rescans every calendar at the same moment.

---

## The sync engine

### Webhooks vs polling

Push notifications are fast but unreliable in practice: subscriptions expire, deliveries get dropped, and some calendars cannot be subscribed to at all. The engine treats them as an accelerator on top of polling and never as the only path.

- **Google** uses `events.watch()` push channels, one per source calendar. Google caps a channel at 7 days; Calcloak requests 6.5.
- **Microsoft** uses Graph subscriptions, one per source calendar, on the resource `me/calendars/{id}/events`. Graph caps calendar subscriptions at about 3 days; Calcloak requests 2.9.
- **Renewal** runs every 6 hours and renews anything expiring in the next 24 hours. If a renewal fails, the subscription row is deleted and the calendar falls back to polling. The pass then runs a gap-fill (`ensureSubscriptionsForSourceCalendars`) that creates a subscription for any source calendar in an active mapping that lacks one. That one safety net covers failed renewals, revocations, and the window between connecting an account and creating the first mapping.
- **Graph lifecycle notifications** go to the same endpoint. `reauthorizationRequired` queues a reauthorize job, `subscriptionRemoved` queues a fresh subscription, and `missed` clears the calendar’s delta token and queues a sync, so the next pass is a full rescan.
- **Subscribed and read-only calendars** (holidays, birthdays, imported feeds, anything not writable) are never subscribed, because providers reject those subscriptions. They are served by an hourly windowed poll with a 500-event budget per run. On Google the run resumes from a stored page token; on Microsoft it walks the window in 7-day chunks and stores a date cursor.
- **No public URL, no webhooks.** If `WEBHOOK_CALLBACK_BASE_URL` is unset (typical in local development), subscription creation is skipped and polling does all the work.

### Loop prevention: tag as a hint, link as the authority

A busy block in your work calendar must never be read back as a “real” event and copied again. In a bidirectional or chained setup, that would loop forever.

Every busy block is written with two private extended properties: `calcloak_managed = "true"` and `calcloak_source_event_id = <source id>`. On Google they are `extendedProperties.private`; on Microsoft they are single-value extended properties under a fixed GUID.

The tag alone is not trusted, because users, `.ics` re-imports, and other tools can copy it. Instead:

- **The `event_links` table is the authority.** An event read from a calendar is skipped only if it carries the tag _and_ an event link proves Calcloak created it. That means a link for this mapping and direction, or any link anywhere whose destination ID is this event.
- **A tagged event with no link is an orphan.** It is logged and processed like a real event.
- **The tag is still useful as a hint.** It drives Google’s `privateExtendedProperty` query filter when listing managed events, and it makes reconnects idempotent (below).

The link lookups are batch-prefetched per page of events, so this check costs one query per page instead of one per event.

### Managed blocks are read-only

If someone edits or deletes a busy block in the destination, the engine puts it back. Raw absence cannot be read as intent: a block can disappear because a user deleted it, another tool archived it, a sync token reset, or the engine’s own previous cycle removed it, and these cases look identical.

- In the incremental path, an update whose destination block is missing recreates it.
- The daily window refresh compares every managed block with the “Busy” template (`hasDrift`: title, transparency, start/end, and the absence of description, location, attendees, conferencing, colour, and reminders). Drifted blocks are reverted; missing ones are restored.

### Delete safety thresholds

The worst failure a calendar sync can have is to delete a lot of legitimate blocks because a provider returned a truncated or empty response. Two independent gates guard against it.

**Bulk-delete gate (incremental sync).** The incremental path runs in two passes. Pass 1 pages through all changes, makes no writes, and counts cancellations that would delete a linked busy block. If that count is **≥ 50 and ≥ 40 %** of the mapping’s links, the mapping is auto-paused (`paused_reason = 'safety_threshold'`), the sync token is _not_ advanced, and the user is notified. When the user resumes, a one-shot `safety_override` lets the next cycle apply the changes. Pass 2 replays the buffered events through the normal create/update/delete logic. The buffer is capped at 10,000 events as a memory guard.

**Reconciliation gate (window refresh).** The full-window scan deletes links whose source events no longer appear. It skips _all_ such deletes if the provider returned zero events while links exist, or if the candidates are **≥ 80 %** of the in-window links. The skip is logged and alerted.

**Mass-create breaker.** On an incremental sync, a single mapping may create at most 50 busy blocks per direction per cycle (`max_events_per_cycle`). When the limit is hit, the mapping’s cycle stops without advancing its token, and sync history records it as `circuit_breaker`. The next cycle carries on, and already-linked events are skipped. This bounds the damage of any bug that would otherwise flood a calendar. A full-window scan (new mapping, Reset, expired token, window refresh) creates at most one block per source event it fetched, so there the limit rises to the number of events fetched: a calendar with hundreds of events rebuilds in one cycle, and the breaker only fires if creates outnumber fetched events.

### Per-user locks and job semantics

- `runSyncCycle` takes `lock:sync-cycle:<userId>` (Redis `SET NX PX`, 5-minute TTL) and releases it with a compare-and-delete Lua script, so a slow cycle can never free someone else’s lock. If the lock is held, the job is skipped, not requeued; the next tick covers it.
- That lock is what makes `SYNC_WORKER_CONCURRENCY` (default 10) safe: workers run different users in parallel, never the same user twice.
- Sync jobs have `attempts: 1`. A BullMQ auto-retry would race the next poll and cause duplicate concurrent syncs, and the scheduler already retries naturally.
- If Redis is unavailable, the cycle runs without the lock and raises an alert. A missed sync is judged worse than a rare duplicate, which the event-link uniqueness constraint absorbs.

### Circuit breakers

- **Provider quota breaker.** Each cycle estimates its API calls and adds them to a daily per-provider Redis counter (`quota:{provider}:{YYYYMMDD}`). When the counter reaches 80 % of the configured daily ceiling (`PROVIDER_QUOTA_*`), mappings touching that provider are skipped until UTC midnight. The breaker fails open: a Redis error never blocks sync.
- **Per-user webhook breaker.** Webhook enqueues are capped per user per minute (default 120). After 3 over-cap minutes within a few minutes of each other, that user’s webhooks are paused for 5 minutes; polling continues. This stops one noisy calendar from starving everyone else’s queue. It also fails open.
- **Webhook endpoint rate limit.** 500 requests/minute per IP. It fails open, unlike the auth throttles, which fail closed. Dropping provider notifications is worse than a brief limiter lapse, because the gap-fill and polling paths recover anything missed.

### Sync token self-heal

Incremental sync depends on an opaque cursor: Google’s `syncToken`, or Graph’s `@odata.deltaLink`. Cursors go bad in different ways:

- **Expired** (Google `410 Gone`): the token is cleared immediately and the next cycle does a full-window scan.
- **Repeatedly failing** (5xx or network errors on the delta path): a per-calendar counter increments; after 3 consecutive failures the token (and any poll cursor) is cleared so the next cycle rescans from scratch. This deliberately does _not_ pause the mapping.
- **Source calendar gone** (404 ×3): the calendar is soft-deleted and the mapping paused as `source_deleted`.
- **Permission lost** (403 ×3): the mapping is paused as `permission_lost`. Google returns 403 for both permission errors and rate limits, so the provider checks the error reason (`rateLimitExceeded`, `userRateLimitExceeded`) before counting a strike.

Full rescans are always safe because initial sync is idempotent: events that already have a link are skipped.

### Token refresh races

OAuth refresh looks simple until two workers refresh the same account at once and the second one stores a refresh token the provider has already rotated away.

- Tokens are refreshed proactively when they expire within 5 minutes.
- Refresh is serialised per account by a Redis lock (`token-refresh:<accountId>`, 30-second TTL, random value, compare-and-delete release). A caller that cannot get the lock polls the database every 100 ms until the holder’s write lands. It refreshes on its own only after the lock TTL has passed, meaning the holder crashed.
- The Google client also emits `tokens` events asynchronously. Those writes are conditional: they persist only if the new expiry is later than the stored one, so the database converges on the newest token.
- Errors are classified. Terminal grant errors (such as `invalid_grant`) mark the account `needs_reauth` and notify the user. Transient ones (network, 429, 5xx) do not.
- A database failure _after_ a successful refresh is retried and treated as transient. By then the provider has already rotated the refresh token, so flipping the account to `needs_reauth` would be wrong and unrecoverable.
- On Microsoft, the encrypted MSAL token cache is persisted rather than a bare refresh token, because MSAL manages the refresh token internally.

### Time, timezones and recurrence

- **Instances, not series.** Busy blocks are never recurring events. The initial scan uses Google’s `singleEvents=true`, so each occurrence becomes its own block. That makes moved or cancelled occurrences and “this and following” splits plain updates and deletes, and avoids translating recurrence rules between providers.
- **Incremental recurrence changes.** Google’s `syncToken` cannot be combined with `singleEvents`, so a changed series comes back as its parent event. The engine expands its instances within the window and reconciles them against existing links. A cancelled parent removes all of its instance blocks.
- **The window rolls forward.** The sync window is 90 days. Incremental cursors never report future occurrences entering the window, because nothing “changed”, so an infinite weekly series would silently stop producing blocks after 90 days. The daily window refresh rescans the full window and stores a fresh cursor, which closes that gap.
- **Timed vs all-day.** Timed events are compared by epoch milliseconds, so `Z` and `+00:00` forms of the same instant are equal. All-day events are compared as `YYYY-MM-DD` strings and stay all-day in the destination. Switching an event between all-day and timed deletes and recreates its block, since Google cannot patch between the two forms.
- **Microsoft datetimes.** Graph is queried with `Prefer: outlook.timezone="UTC"`, which returns .NET-style timestamps (7 fractional digits, no `Z`). The provider normalises them to ISO 8601. All-day Graph events come back as midnight `dateTime` values and are converted to dates.
- **Staleness filter.** During incremental sync, creates and updates are skipped for events that ended more than 24 hours ago (all-day events are judged by their exclusive end date). Deletes are always processed.
- **Free events.** Events marked “free”/transparent are skipped by default, and an event switching from busy to free deletes its block.

### Other behaviour worth knowing

- **Reconnect is idempotent.** Before an initial sync, the engine lists the managed blocks already in the destination and indexes them by `calcloak_source_event_id`. If busy blocks exist without links (after starting over on an empty or restored database, or after deleting an account with the API’s keep-blocks `DELETE /v1/accounts/:accountId`), reconnecting re-links them rather than duplicating them. One extra list call per initial sync covers it, and matching is exact, not by time slot.
- **Bidirectional mappings** run forward and reverse as two independent directions, each with its own sync token and links. Forward-only is the default.
- **Typed blocks.** On Google, a mapping can write blocks as `outOfOffice` or `focusTime`. If the account doesn’t support that event type, it falls back to a default block.

---

## Privacy model

**What crosses the boundary.** A busy block contains the source event’s start and end time, the title “Busy”, opaque transparency, and the two private extended properties above. It has no description, location, attendees, conferencing link, colour, or reminders; the drift check actively strips any that appear. The original title never leaves the source calendar.

**What is stored** (PostgreSQL):

- Your sign-in email, display name, locale and role.
- For each connected calendar account: the account email, provider identifiers, and OAuth tokens **encrypted at rest with AES-256-GCM**. Each value gets a random 16-byte IV and an authentication tag, using a 32-byte key from `ENCRYPTION_KEY`. Webhook shared secrets are encrypted the same way.
- Calendar IDs, names, access role, and sync cursors.
- Per busy block, an event link: source event ID, destination event ID, start, end, status, and recurring-series ID. **No titles, descriptions or attendees.**
- Sync history counts, in-app notifications, and an audit log of security-relevant actions (with IP and user agent).

**What is not stored:** event titles, descriptions, locations, or attendee lists.

**What is fetched.** Google source listings request only the fields sync uses (`fields`: ID, start/end, status, transparency, private extended properties, recurrence, recurring-event ID, plus page and sync tokens), so titles, descriptions, attendees and locations are never sent to Calcloak. Microsoft recurring-instance listings are narrowed the same way with `$select`. Microsoft's main listing, `calendarView/delta`, does not support `$select`, so Graph returns full events there; the engine discards everything but the same fields in memory.

**Sign-in.** Sign-in is passwordless. The API emails a magic link plus a one-time code that is valid for 15 minutes; only a SHA-256 hash of the link token is kept, in Redis. A successful sign-in issues a 15-minute HS256 access token backed by a server-side session row.

**Scopes.** Google: `calendar`, `userinfo.email`, `openid`. Microsoft: `Calendars.ReadWrite`, `offline_access`, `User.Read`. Write access is needed only because busy blocks have to be created.

**Logs and error reports.** Structured logs pass through a shared pino redaction config, and Sentry events go through a scrubber that also deduplicates repeats. Sentry is optional: nothing is sent unless `SENTRY_DSN` is set.

---

## Lessons learned

The code comments and the [scenario catalog](./scenarios/README.md) record each of these.

1. **Absence is not intent.** Early designs treated a missing busy block as “the user deleted it”. It is indistinguishable from a provider hiccup or a token reset, so managed blocks became read-only and are restored.
2. **A tag anyone can write is not proof of authorship.** Skipping every event with the managed tag let copied or re-imported events vanish silently. The database link became the source of truth; the tag is only a hint.
3. **Sync cursors don’t see the future.** Indefinitely recurring events stopped producing blocks once the initial 90-day window had elapsed, because new occurrences are never reported as changes. The fix was a daily full-window refresh rather than a third, recurrence-specific sync path.
4. **Re-using a calendar’s old cursor skips the initial sync.** Re-creating a mapping for a calendar that still held a sync token from a previous mapping found “0 changes”. Creating a mapping now clears the source calendar’s token.
5. **Provider documentation isn’t the contract; behaviour is.** Graph’s documented `me/events` subscription only fires for the default calendar. Per-calendar subscriptions on `me/calendars/{id}/events` work but are undocumented, so the design assumes they might stop working, and polling covers that case.
6. **Splitting initial sync into phases created silent partial failures.** A “first 30 days now, backfill later” design could store the token after phase one and never finish the backfill after a restart. A single full-window pass, with the token written only at the end, removed the failure mode and a lot of code.
7. **Refresh-token rotation punishes races.** Concurrent refreshes, late async token events, and DB write failures after a refresh can each cost a user their connection. Hence the per-account lock, monotone conditional writes, and the transient/terminal error split.
8. **Drift detection needs one canonical field list.** If a field is checked for drift but not reset on create and update (on both providers), every sync “fixes” the block again and loops. `hasDrift` documents the list, and both providers must match it.
9. **Deduplicate webhooks by time, not by job ID.** Google sends several POSTs for one recurring edit. Deduplicating by job ID swallowed legitimate later changes for up to a day, because completed jobs are retained. A 30-second TTL dedup key absorbs the burst without that problem.
10. **A clean exit is still an outage.** A worker that exited with status 0 under an “on-failure” restart policy stayed down for hours. Both services now use an always-restart policy, plus a heartbeat row that the admin API exposes.
11. **Shared types between API and SPA beat hand-written interfaces.** Frontend interfaces silently diverged from real responses. Response types now live in `packages/shared`, and contract tests check the JSON shape.

---

## Where to go next

- [architecture.md](./architecture.md): the full design record, including alternatives considered.
- [scenarios/README.md](./scenarios/README.md): about 900 enumerated sync scenarios and the product decisions behind them.
- [scaling-roadmap.md](./scaling-roadmap.md): where a large multi-user deployment hits its limits.
- [observability/slo.md](./observability/slo.md): suggested SLIs/SLOs and the metrics behind them.
- [SELF_HOSTING.md](../SELF_HOSTING.md): running your own instance.
