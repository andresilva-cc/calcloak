# Architecture

This is the design record for Calcloak as it exists today: what each part does, why it was built that way, and which alternatives were considered. For a shorter guided tour, read [how-its-built.md](./how-its-built.md) first. For the edge cases the sync engine must handle, see [scenarios/](./scenarios/README.md).

---

## 1. Overview

Calcloak creates "Busy" blocks in destination calendars from events in source calendars. It solves one problem: when your personal calendars are separate from your work calendar, colleagues see you as free during personal commitments and book over them. Calcloak copies busy/free status, never event details, so your personal life stays private while your time is protected.

It is a self-hostable, multi-user web app built as an npm-workspaces monorepo:

| Package           | What it is                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `packages/web`    | Vite + React single-page app: sign-in, connecting accounts, creating mappings, dashboard, settings |
| `packages/api`    | [Hono](https://hono.dev) HTTP API: auth, account/OAuth flows, mapping CRUD, webhook receivers      |
| `packages/engine` | BullMQ worker process: sync jobs, webhook subscription lifecycle, cleanup, maintenance jobs        |
| `packages/shared` | Drizzle schema, token encryption, Redis helpers, shared types, logging/observability helpers       |
| `packages/ui`     | Shared UI primitives and the theme stylesheet, used by the web app and the project website         |

Two stateful services back them: **PostgreSQL** (all durable state) and **Redis** (BullMQ queues plus short-lived locks, counters and sign-in tokens). The API and the engine never call each other directly: the API writes to Postgres and enqueues jobs; the engine consumes jobs and talks to Google Calendar and Microsoft Graph. Only the engine writes busy blocks.

The system is intentionally a small monolith split into two processes. There is no reason for microservices at this scale.

**Design goals:**

- Reliable, loop-free busy-block propagation. Webhooks give near-real-time updates; a 15-minute poll bounds the worst case.
- Privacy by design: only start/end times and busy status cross the sync boundary.
- Provider-agnostic core: Google and Microsoft sit behind one `CalendarProvider` interface, so the engine doesn't care which side is which.
- Runs anywhere that can host two long-lived Node.js processes, Postgres and Redis.

```mermaid
graph TB
    subgraph Browser
        WEB[Web app<br/>packages/web]
    end

    subgraph "Your instance"
        API[API server<br/>Hono]
        ENGINE[Sync engine<br/>BullMQ workers]
        REDIS[(Redis)]
        PG[(PostgreSQL)]
    end

    subgraph Providers
        GCAL[Google Calendar API]
        MSAPI[Microsoft Graph API]
    end

    WEB -->|REST, Bearer JWT| API
    GCAL -->|push notifications| API
    MSAPI -->|change notifications| API
    API -->|users, accounts, mappings| PG
    API -->|enqueue jobs| REDIS
    REDIS -->|dequeue| ENGINE
    ENGINE -->|tokens, links, history,<br/>notifications| PG
    ENGINE -->|list changes,<br/>write busy blocks| GCAL
    ENGINE -->|list changes,<br/>write busy blocks| MSAPI
```

---

## 2. Tech stack

### Runtime and language

- **What:** Node.js (LTS, v22) with TypeScript in strict mode. Services run TypeScript directly with `tsx`.
- **Why:** Google's first-party `googleapis` client and Microsoft's `@azure/msal-node` are both Node libraries. The work is I/O-bound (waiting on calendar APIs), which suits Node. One language across engine, API and SPA lets them share types.
- **Alternatives considered:**
  - **Go:** good for long-running services, but the Calendar client is less ergonomic and the JSON-heavy API responses map less cleanly to Go types.
  - **Python:** good Calendar support, but long-running async workers and dependency management are clumsier.

### API framework

- **What:** **Hono**, served with `@hono/node-server`.
- **Why:** small, standards-based (Fetch API request/response), excellent TypeScript support, no architectural opinions. Express is the obvious alternative but shows its age.

### Database

- **What:** PostgreSQL via **Drizzle ORM** (`postgres` driver). Schema lives in `packages/shared/src/db/schema.ts`; migrations in `drizzle/`.
- **Why Postgres:** multiple API and worker processes write concurrently, and the data is relational (users have accounts, accounts have calendars, mappings link calendars, links tie events to busy blocks).
- **Why Drizzle:** a thin, type-safe SQL layer with no runtime client generation. It doesn't hide the SQL, and `drizzle-kit` generates reviewable SQL migrations.
- **Alternatives considered:**
  - **Prisma:** heavy, generates a client, and abstracts further from SQL than this project needs.
  - **Supabase:** adds PostgREST and its own auth on top of Postgres; neither is needed with our own backend.
  - **MySQL:** works, but Postgres has better support in the Node/TypeScript ecosystem.
  - **MongoDB:** no relational integrity, and the data is inherently relational.

### Job queue and scheduling

- **What:** **BullMQ** on Redis. Repeatable jobs drive polling, daily refreshes and cleanup; the API enqueues one-off jobs (sync now, cleanup, subscribe).
- **Why:** per-user scheduling with persistence, deduplication, priorities and concurrency control, across any number of worker processes.
- **Alternatives considered:**
  - **`node-cron` in-process:** fine for a single-user script, but no persistence, no distribution, no per-job retry or dedup.
  - **`setInterval`:** drifts and has none of the above.

### Calendar provider auth

- **What:** `google-auth-library` / `googleapis` for Google, `@azure/msal-node` for Microsoft. Standard OAuth 2.0 authorization-code flow; tokens are encrypted at rest (see [Data model](#3-data-model)).
- **Why:** first-party libraries handle refresh and token caching correctly. No third-party auth broker is needed.

### Logging

- **What:** `pino` structured JSON logs, with `pino-pretty` for local development. A shared redaction config strips tokens and secrets.
- **Why:** sync bugs are debugged from logs ("why didn't event X get a busy block?"), so they must be structured and searchable.

### Error tracking (optional)

- **What:** **Sentry**, enabled only when `SENTRY_DSN` (API, engine) or `VITE_SENTRY_DSN` (web) is set. Events pass through a scrubber that removes personal data and deduplicates repeats.
- **Why:** silent sync failures are the worst kind of bug in an unattended service. Without a DSN nothing is sent and errors go to the logs only.
- **Alternatives considered:** Axiom (log aggregation, not error tracking); BetterStack (a reasonable all-in-one alternative).

### Web analytics (optional)

The web app can load `@vercel/analytics` and `@vercel/speed-insights`. Both are cookie-free and collect only aggregated pageview and Core Web Vitals data. They load only when the web build sets `VITE_VERCEL_ANALYTICS=true`, and only report when the SPA is hosted on Vercel with those features enabled. If you add a strict `connect-src` CSP, allow-list `va.vercel-analytics.com` and `vitals.vercel-insights.com`, or leave the variable unset.

Cookie-based analytics (GA4) were ruled out because they need a consent banner, which contradicts a privacy-first tool.

### Web frontend

- **What:** Vite + React SPA compiled to static files, `react-router-dom` for routing, **Tailwind CSS v4** for styling and **shadcn/ui** components on **Radix UI** primitives. Icons from `lucide-react`, toasts from `sonner`, dates via `date-fns`.
- **Why:** shadcn/ui gives accessible components (ARIA roles, focus management, keyboard navigation) as owned source files rather than a runtime component library. Tailwind v4 uses CSS-first configuration and only emits classes that are used. Design tokens are defined once in `packages/ui/src/styles/theme.css`; see [design-system.md](./design-system.md).
- **Alternatives considered:**
  - **Radix directly, without shadcn:** means writing all base styles by hand for no gain.
  - **Headless UI:** fewer primitives than Radix.
  - **Mantine / Chakra / Ant Design:** bring their own styling systems and bundle weight.
  - **Plain CSS:** no accessible focus states or keyboard handling; becomes maintenance debt for dialogs, selects and multi-step flows.

### Developer tooling

| Tool                                        | Purpose                                                                                                                                              |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript `strict`                         | `strictNullChecks` catches the `start.date` vs `start.dateTime` all-day distinction; `noUncheckedIndexedAccess` catches unsafe API-response indexing |
| ESLint v9 flat config + `typescript-eslint` | Type-aware rules, above all `no-floating-promises`: a forgotten `await` on a delete silently leaves a busy block behind                              |
| `@stylistic/eslint-plugin`                  | Formatting for TS/JS inside ESLint, so one tool lints and formats                                                                                    |
| Prettier                                    | Formatting for JSON, Markdown and other non-TS files only                                                                                            |
| Vitest                                      | Unit, integration and contract tests; native ESM and TypeScript                                                                                      |
| `simple-git-hooks` + `lint-staged`          | Lint and format staged files on commit                                                                                                               |
| commitlint                                  | Enforces Conventional Commits                                                                                                                        |
| gitleaks                                    | Secret scanning in a pre-commit hook and in CI                                                                                                       |
| `.editorconfig`                             | Indentation, charset, line endings across editors                                                                                                    |

**Alternatives considered:**

- **Biome / oxlint:** much faster, but no type-aware rules, so they can't enforce `no-floating-promises`. Worth revisiting if that changes.
- **Prettier for everything:** its read-and-reprint approach discards intentional formatting of complex conditionals and needs `eslint-config-prettier` to avoid conflicts. ESLint Stylistic enforces style without reflowing compliant code.
- **Jest:** needs extra transform config for TypeScript and ESM; Vitest is a drop-in replacement.
- **Husky / lefthook:** more moving parts than a single `package.json` hook entry.

### Monorepo layout

**Decision: npm workspaces, no Turborepo or Nx.**

- The API and engine share the Drizzle schema, crypto helpers and types. Separate repositories would mean publishing a shared package or duplicating it.
- A schema change touches the engine, the API and the SPA; one commit can cover all three.
- Turborepo and Nx solve remote caching and task orchestration at a scale this project doesn't have.

Separate deploy targets (static SPA, HTTP server, background worker) don't require separate repositories: each service is still built and deployed on its own.

---

## 3. Data model

```mermaid
erDiagram
    USER ||--o{ SESSION : "has"
    USER ||--o{ ACCOUNT : "connects"
    USER ||--o{ NOTIFICATION : "receives"
    ACCOUNT ||--o{ CALENDAR : "has"
    CALENDAR ||--o{ SYNC_MAPPING : "source for"
    CALENDAR ||--o{ SYNC_MAPPING : "destination for"
    CALENDAR ||--o| WEBHOOK_SUBSCRIPTION : "watched by"
    SYNC_MAPPING ||--o{ EVENT_LINK : "tracks"
    SYNC_MAPPING ||--o{ SYNC_HISTORY : "records"
```

Standalone tables: `invite_codes`, `audit_events` (user ID set to null when a user is deleted), `worker_heartbeats`.

### Tables

| Table                   | Purpose and key columns                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `users`                 | Sign-in identity. `email` (unique), `display_name`, `locale` (null means `en-US`), `role` (`user` / `admin`), `status` (`active` / `pending_invite` / `deleting`), `feature_flags` (per-user overrides), `last_window_refresh_at`. `password_hash` is a legacy nullable column; sign-in is passwordless.                                                                                                                                         |
| `sessions`              | Server-side sessions backing the refresh cookie. `user_id`, `expires_at` (7 days).                                                                                                                                                                                                                                                                                                                                                               |
| `accounts`              | A connected Google or Microsoft account. `provider`, `email`, encrypted `access_token` / `refresh_token` (for Microsoft, the encrypted MSAL token cache), `token_expiry`, `status` (`active` / `needs_reauth`), `provider_account_id` + `provider_tenant_id` (unique per provider: the same provider identity can't be connected by two users), `deleted_at`.                                                                                    |
| `calendars`             | One calendar in an account. `external_id` (unique per account), `name`, `access_role`, `is_writable`, `calendar_kind` (`primary`, `secondary`, `shared`, `subscribed`, `holiday`, `birthday`, …), `sync_token` (Google `nextSyncToken` or Graph delta link), `poll_page_token` (cursor for subscribed-calendar polling), failure counters (`consecutive_list_failures`, `consecutive_403_failures`, `consecutive_delta_failures`), `deleted_at`. |
| `sync_mappings`         | A source → destination relationship. `name`, `bidirectional`, `reverse_sync_token`, `paused_at` / `paused_reason` (`user`, `safety_threshold`, `permission_lost`, `source_deleted`), `safety_override` (one-shot, after resuming a safety pause), `busy_block_type` (`default`, `outOfOffice`, `focusTime`), `deleted_at`. Unique on (source, destination) among non-deleted rows.                                                               |
| `event_links`           | Ties a source event to the busy block created for it. `source_event_id`, `destination_event_id`, `source_start`, `source_end`, `source_status`, `recurring_event_id`, `direction` (`forward` / `reverse`). Unique on (mapping, source event, direction). This table is the authority for loop prevention.                                                                                                                                        |
| `webhook_subscriptions` | One push subscription per source calendar. `provider`, `external_subscription_id` (Google channel ID or Graph subscription ID), `resource_id` (Google only, needed to stop a channel), encrypted `channel_token` (Google channel token / Graph `clientState`), `expires_at`. Cascades when the calendar is deleted.                                                                                                                              |
| `sync_history`          | One row per directional sync run: `direction`, `trigger` (`webhook`, `poll`, `window_refresh`, `manual`), created/updated/deleted counts, `outcome` (`success` / `failed`), `error_summary` (error type and code only, never event content), timings.                                                                                                                                                                                            |
| `notifications`         | In-app notifications. `severity`, `title` / `description` / `action_label` (i18n keys), `params` (JSON interpolation values), `action_url`, `read_at`.                                                                                                                                                                                                                                                                                           |
| `invite_codes`          | Codes that activate a pending user while the approval gate is on. `code` (unique), `max_uses`, `current_uses`, `expires_at`.                                                                                                                                                                                                                                                                                                                     |
| `audit_events`          | Security-relevant actions: `event_type`, `occurred_at`, `ip`, `user_agent`, `metadata`.                                                                                                                                                                                                                                                                                                                                                          |
| `worker_heartbeats`     | Liveness row per engine process (`last_heartbeat_at`, `pid`, `commit_sha`), exposed by the admin API.                                                                                                                                                                                                                                                                                                                                            |

### Notes on the data model

- **No role on a calendar.** Whether a calendar is a source or destination is defined by `sync_mappings`. The same calendar can be a source in one mapping and a destination in another.
- **Pausing, not deleting.** A mapping can be paused by the user or automatically (safety threshold, lost permission, deleted source) without losing its configuration or links.
- **Two delete paths for accounts, one for mappings.** "Delete and remove busy blocks" (`POST …/cleanup`, for accounts and mappings) sets `deleted_at` synchronously so the row disappears from list endpoints at once, then a `cleanup-mapping` / `cleanup-account` job removes the busy blocks and hard-deletes the rows. The job still uses a disconnected account's tokens to remove its blocks (sync and webhooks ignore it); tokens go only when the row is hard-deleted. Accounts also have "Delete and keep busy blocks" (`DELETE /v1/accounts/:accountId`, API only, not offered in the web app), which hard-deletes the rows in the request and leaves the blocks in place. `deleted_at` is a transitional state, not a tombstone.
- **Deleting a user reuses the account cleanup.** `DELETE /v1/users/me` sets `users.status = 'deleting'`, pauses the user's mappings, deletes their sessions, and enqueues `cleanup-account` for every account. Accounts stay live until their job runs, so blocks are removed while tokens still exist. After each job the engine deletes the user row once no accounts remain. If a job's last retry fails, the account's data is deleted anyway so deletion always completes, and engine boot re-queues any unfinished deletions. A retried `DELETE` returns 202 again (204 once the user is gone).
- **Creating a mapping clears the source calendar's `sync_token`.** The calendar row outlives mappings, so a re-created mapping would otherwise sync incrementally from an old token and find "0 changes". With the token cleared, the next cycle does a full-window scan; it's idempotent because events that already have a link are skipped. Other mappings from the same source get a redundant but harmless rescan.
- **Encryption at rest.** OAuth tokens and webhook secrets are encrypted with AES-256-GCM (random 16-byte IV and auth tag per value) using the 32-byte `ENCRYPTION_KEY`.
- **No event content is stored.** No titles, descriptions, locations or attendees: only IDs, times and status. See the privacy model in [how-its-built.md](./how-its-built.md#privacy-model).
- **Retention.** A daily job prunes `sync_history` per mapping (rows older than 14 days, then anything beyond the newest 200), `notifications` older than 90 days, `audit_events` older than one year, and expired `sessions`.

---

## 4. API

### Conventions

- **Style:** REST with JSON bodies, versioned in the path (`/v1/…`). The surface is small and both client and server live in this repo, so GraphQL's flexibility buys nothing.
- **Auth:** `Authorization: Bearer <access token>` (see [Authentication](#7-authentication-and-authorization)). Every query on user data is scoped by the authenticated user ID, so users can only reach their own rows by construction.
- **Errors:** one shape everywhere:

  ```json
  { "error": { "code": "CALENDAR_NOT_FOUND", "message": "…", "status": 404 } }
  ```

- **Rate limits** (all Redis-backed, so they hold across API instances):
  - Global: 300 requests/minute per user for requests with a valid access token (verified in the limiter, since it runs before route auth), otherwise 60 requests/minute per client IP. Returns `429` with `Retry-After`.
  - Auth (`/v1/auth/*`): its own 60 requests/minute per client IP, so app traffic can't use up the allowance for refresh or sign-in.
  - Webhooks: exempt from the global limiter; 500 requests/minute per IP instead. Fails open, because dropping provider notifications is worse than a brief limiter lapse.
  - Sign-in: separate per-email and per-IP throttles on magic-link requests and code attempts, which fail closed.
- **Body limit:** 1 MB.
- **Response types** are shared: see [Contract safety](#contract-safety).

### Endpoints

| Area          | Method and path                                                                      | Purpose                                                                                |
| ------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Health        | `GET /health`, `GET /health/live`                                                    | Readiness (Postgres + Redis) and liveness                                              |
| Auth          | `GET /v1/auth/config`                                                                | Public sign-in configuration for the SPA                                               |
|               | `POST /v1/auth/magic-link`                                                           | Email a sign-in link and one-time code                                                 |
|               | `POST /v1/auth/verify`                                                               | Exchange a link token, or email + code, for an access token and refresh cookie         |
|               | `POST /v1/auth/refresh`                                                              | Rotate the session and issue a new access token                                        |
|               | `POST /v1/auth/logout`                                                               | Delete the session                                                                     |
| Invite        | `POST /v1/invite/redeem`                                                             | Activate a pending user with an invite code                                            |
| User          | `GET` / `PATCH` / `DELETE /v1/users/me`                                              | Profile (email, display name, role, locale, status); delete account with async cleanup |
|               | `GET /v1/users/me/export`                                                            | Export of the user's stored data                                                       |
| Accounts      | `GET /v1/accounts`                                                                   | Connected calendar accounts (excludes soft-deleted)                                    |
|               | `GET /v1/accounts/connect/{google,microsoft}`                                        | Start the provider OAuth flow                                                          |
|               | `GET /v1/accounts/connect/{google,microsoft}/callback`                               | OAuth callback (public; parks code + state for the web app to finish)                  |
|               | `POST /v1/accounts/connect/complete`                                                 | Finish a parked OAuth flow; only the user who started it                               |
|               | `POST /v1/accounts/:accountId/refresh-calendars`                                     | Re-enumerate calendars now (202)                                                       |
|               | `POST /v1/accounts/:accountId/cleanup`                                               | Delete and remove busy blocks (202)                                                    |
|               | `DELETE /v1/accounts/:accountId`                                                     | Delete and keep busy blocks                                                            |
| Calendars     | `GET /v1/calendars`                                                                  | All calendars across the user's accounts                                               |
| Mappings      | `GET` / `POST /v1/sync-mappings`                                                     | List / create mappings                                                                 |
|               | `PATCH /v1/sync-mappings/:id`                                                        | Rename or change the busy-block type                                                   |
|               | `POST /v1/sync-mappings/:id/{pause,unpause}`                                         | Pause or resume (resuming a safety pause sets the one-shot override)                   |
|               | `POST /v1/sync-mappings/:id/reset`                                                   | Remove the mapping's blocks and links, then resync from scratch                        |
|               | `POST /v1/sync-mappings/:id/repoint`                                                 | Change source, destination or direction (removes old blocks first, then resyncs)       |
|               | `POST /v1/sync-mappings/:id/cleanup`                                                 | Delete and remove busy blocks (202)                                                    |
|               | `POST /v1/sync-mappings/bulk-cleanup`                                                | The same for several mappings                                                          |
|               | `GET /v1/sync-mappings/:id/history`                                                  | Recent `sync_history` rows (default 50, max 200) with computed duration                |
|               | `GET /v1/sync-mappings/:id/stats`                                                    | 7-day run counts, success rate and last sync time                                      |
| Sync          | `GET /v1/sync/status`, `GET /v1/sync/activity`                                       | Dashboard status and recent activity                                                   |
|               | `POST /v1/sync/trigger`                                                              | Queue an immediate sync for the user                                                   |
| Notifications | `GET /v1/notifications`                                                              | Newest first; `?unread=true` for the badge; includes `unreadCount`                     |
|               | `PATCH /v1/notifications/:id/read`, `POST /v1/notifications/read-all`                | Mark read                                                                              |
|               | `DELETE /v1/notifications/:id`, `DELETE /v1/notifications`                           | Dismiss one or all                                                                     |
| Webhooks      | `POST /v1/webhooks/google`, `POST /v1/webhooks/microsoft`                            | Provider callbacks (public; verified by shared secret)                                 |
| Admin         | `GET /v1/admin/users`, `GET /v1/admin/users/:id`, `POST /v1/admin/users/:id/approve` | Manage users and approve pending ones                                                  |
|               | `GET /v1/admin/{audit,metrics,queue-depth,engine-heartbeat}`                         | Audit log, metrics, queue depth, worker liveness                                       |

Every authenticated route except `GET /v1/users/me`, invite redemption and the admin routes also requires `status = 'active'`, so a pending user can sign in and see their status but can't connect accounts.

**Creating a mapping** validates that both calendars belong to the user, differ, aren't already mapped (`409`), and that the destination is writable. It then clears the source calendar's sync token (see [Notes on the data model](#notes-on-the-data-model)) and queues a `webhook-subscribe` job so push delivery starts within seconds.

### Webhook receivers

**Google** sends headers only (`X-Goog-Channel-Id`, `X-Goog-Resource-Id`, `X-Goog-Resource-State`, `X-Goog-Channel-Token`). The handler looks up the subscription by channel ID (unknown channels get `200` and are dropped), ignores the initial `sync` handshake, verifies the channel token in constant time, and enqueues a sync for the calendar's owner.

**Microsoft** first answers the `validationToken` handshake as `text/plain`. For real deliveries it iterates the `value` array, verifies each item's `clientState`, and branches on `lifecycleEvent`:

- none (a change notification): enqueue a sync.
- `reauthorizationRequired`: enqueue `webhook-reauthorize`, which calls Graph's reauthorize endpoint. On failure the row is deleted and polling covers the gap until the gap-fill recreates it.
- `subscriptionRemoved`: delete the row and enqueue `webhook-subscribe`.
- `missed`: clear the calendar's delta token and enqueue a sync, so the next pass is a full rescan.

Lifecycle notifications use the same URL as change notifications. A separate lifecycle route was considered and rejected: it would mean a second registered URL and a second validation handshake per subscription, for logic that is a single branch on `lifecycleEvent`.

Webhook-triggered syncs are deduplicated with a 30-second key, because a single recurring-event edit can produce several notifications. A per-user cap (default 120/minute) and a short pause after repeated over-cap minutes stop one noisy calendar from starving the queue; see [how-its-built.md](./how-its-built.md#circuit-breakers).

### Contract safety

Frontend interfaces for API responses once diverged silently from what the API returned (renamed fields rendered as `NaN` and `"undefined"`). Two layers prevent it now:

1. **Shared response types.** Response shapes live in `packages/shared/src/types/api.ts` and are imported by both the route handlers (which annotate their `c.json()` payloads) and the SPA. A mismatch is a compile error.
2. **Contract tests.** In-process Hono tests in `packages/api` assert the JSON shape of each response the SPA consumes, catching serialization surprises (`Date` → string, widened enums) that types alone miss.

Engine-internal types (`CalendarProvider`, `CalendarEvent`) and Drizzle row types don't belong in `api.ts`.

**Alternative considered:** Hono's `hc` RPC client, which derives a typed client from route definitions. It removes both layers but couples route definitions and the SPA to Hono's generics. For one API and one client, shared types are simpler.

---

## 5. Sync engine

[how-its-built.md](./how-its-built.md#the-sync-engine) describes the engine's safety mechanisms (delete thresholds, circuit breakers, token self-heal, token-refresh races) in detail. This section records the core algorithm and the decisions behind it.

### Jobs

| Job                                                                     | Trigger                                                                                    | Purpose                                                              |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `calendar-sync` (queue `sync`, per user)                                | every 15 min (`SYNC_POLL_INTERVAL_MS`), webhooks, "sync now"                               | Incremental sync of all the user's mappings                          |
| `window-refresh` (per user)                                             | daily, staggered by `crc32(userId) % 1440` minutes; catch-up on startup if missed for 36 h | Full-window rescan (see below)                                       |
| `subscribed-sync` (per user)                                            | hourly (`SUBSCRIBED_POLL_INTERVAL_MS`)                                                     | Windowed polling of read-only calendars that can't have webhooks     |
| `webhook-renew`                                                         | every 6 h                                                                                  | Renew subscriptions expiring within 24 h, then gap-fill missing ones |
| `webhook-subscribe`                                                     | mapping created, account connected, `subscriptionRemoved`                                  | Create a subscription for a source calendar                          |
| `webhook-reauthorize`                                                   | Graph `reauthorizationRequired`                                                            | Reauthorize a Graph subscription                                     |
| `calendar-refresh` (per account)                                        | daily, plus `refresh-calendars`                                                            | Discover calendars created after the account was connected           |
| `cleanup-mapping`, `cleanup-account`                                    | delete-and-remove requests, account deletion                                               | Remove busy blocks, then hard-delete rows                            |
| `reset-mapping`, `repoint-mapping`                                      | API                                                                                        | Rebuild or re-target a mapping                                       |
| `cleanup-sync-history`, `cleanup-notifications`, `cleanup-audit-events` | daily                                                                                      | Retention pruning                                                    |
| `cleanup-sessions`                                                      | daily                                                                                      | Delete expired sessions                                              |
| `needs-reauth-gauge`                                                    | periodic                                                                                   | Metric of accounts waiting for reconnection                          |

`cleanup-mapping`, `cleanup-account`, `reset-mapping`, `repoint-mapping` and `webhook-subscribe` (unless forced) collapse duplicate requests only while a job is waiting or running (BullMQ deduplication, not a fixed job ID), so a second Reset after the first finishes runs again.

Sync jobs run with `attempts: 1`: an automatic retry would race the next poll, and the schedule already retries. A per-user Redis lock (`lock:sync-cycle:<userId>`, 5-minute TTL, compare-and-delete release) makes `SYNC_WORKER_CONCURRENCY` (default 10) safe: workers run different users in parallel, never the same user twice.

### The sync cycle

`runSyncCycle(userId)`:

1. Load the user's active (not paused, not deleted) mappings.
2. Build one authenticated provider per account involved, refreshing tokens that expire within 5 minutes. Source and destination usually belong to different accounts, and a token only reaches its own account's calendars. Accounts in `needs_reauth` are skipped, and so is every mapping that touches them.
3. For each mapping and direction (`runSyncMapping` → `runDirectionalSync`):
   - With no stored cursor, run the **initial sync**; otherwise list changes since the cursor (Google `syncToken`, Graph delta link).
   - For each event: skip it if it's a busy block Calcloak created; skip free events; skip creates and updates for events that ended more than 24 hours ago; expand recurring parents; otherwise create, update or delete the busy block and its `event_links` row.
   - Store the new cursor and a `sync_history` row.
4. Raise notifications for qualifying failures (three consecutive failed runs for a mapping, lost tokens, safety pauses, and so on).

The incremental path runs in two passes so the bulk-delete safety gate can inspect all pending deletions before any write; see [how-its-built.md](./how-its-built.md#delete-safety-thresholds).

### Provider interface

Both providers implement `CalendarProvider` (`packages/shared/src/types/index.ts`): `listCalendars`, `listEvents` (initial window or incremental cursor), `listInstances` (expand a recurring parent within the window), `createBusyBlock`, `updateBusyBlock`, `deleteBusyBlock`, `listManagedEvents`. The engine never branches on provider for sync decisions. Provider-specific details (Graph's .NET-style UTC timestamps, Google's 403 rate-limit reasons) are normalised inside the provider.

### Initial sync

A single paginated pass over `now → now + 90 days` with `singleEvents=true` (Google) or `calendarView/delta` (Microsoft), creating blocks page by page. The cursor is stored only after the final page. If the process dies mid-pass, no cursor exists, so the next cycle starts again; events that already have a link are skipped, so nothing is duplicated.

**Alternative considered and removed:** a two-phase split (0–30 days now, 31–90 days as a background backfill). It gave no visible benefit, since blocks appear one by one either way, and it created a silent partial-failure mode: a restart after the phase-one cursor was stored left days 31–90 permanently unsynced.

### Loop prevention

Without it the engine loops forever: a block written to B is read back as a new event and copied again.

Every busy block carries two private extended properties: `calcloak_managed = "true"` and `calcloak_source_event_id = <source event ID>` (Google `extendedProperties.private`; Microsoft single-value extended properties under a fixed GUID). Private rather than shared properties, because shared ones are visible to attendees.

The tag alone is not trusted, since users, `.ics` re-imports and other tools can copy it:

- **`event_links` is the authority.** An event is skipped only if it carries the tag _and_ a link proves Calcloak created it (a link for this mapping and direction, or any link whose destination ID is this event).
- **A tagged event with no link is an orphan**: logged and processed like a real event.
- The tag remains a useful hint: it drives Google's `privateExtendedProperty` filter in `listManagedEvents`, and it makes reconnects idempotent.

Link lookups are batch-prefetched per page of events, so the check costs one query per page.

### Recurring events

**Decision: sync individual instances, never recurring busy blocks.** The initial scan uses `singleEvents=true`, so each occurrence becomes its own block with its own link.

- Moving or cancelling one occurrence is a plain update or delete.
- "This and following" edits (which split the series) need no special logic.
- No RRULE translation between Google and Microsoft recurrence formats.
- Trade-off: more blocks and links (about 60 for a daily standup over 90 days instead of one series). Both numbers are small.

**Incremental changes.** Google can't combine `syncToken` with `singleEvents`, so a changed series comes back as its parent. The engine calls `listInstances` for that parent within the window and reconciles against existing links (create new, move changed, delete vanished). A cancelled parent removes all its instance blocks via `recurring_event_id`.

### Window refresh

Incremental cursors only report explicit changes. Future occurrences of an endless series entering the 90-day window are not changes, so after 90 days such a series would silently stop producing blocks. Graph's delta link has the same limit, because it encodes the original window.

| Approach                                          | Quota  | Complexity                                      | Verdict                                            |
| ------------------------------------------------- | ------ | ----------------------------------------------- | -------------------------------------------------- |
| A. Do nothing                                     | lowest | none                                            | Breaks every endless series after 90 days          |
| B. Clear the cursor daily                         | high   | low                                             | Correct, but the next cycle re-decides every event |
| C. Re-expand tracked recurring parents daily      | low    | high: a third sync path with its own edge cases | Correct but fragile                                |
| **D. Daily full-window pass, store fresh cursor** | medium | low: reuses the initial-sync path               | **Chosen**                                         |

The daily `window-refresh` job rescans the full window for each source calendar, creates blocks for newly visible occurrences (already-linked events are skipped), stores the fresh cursor, and also does the work that needs a complete view:

- **Drift repair.** Managed blocks are read-only. Any block that no longer matches the "Busy" template (title, transparency, times, and no description, location, attendees, conferencing, colour or reminders) is reverted; missing ones are restored.
- **Reconciliation.** Links whose source events no longer appear are deleted with their blocks, subject to the reconciliation safety gate.

### All-day, free and stale events

- **All-day events stay all-day.** Detected by `start.date`; compared as `YYYY-MM-DD` strings (end date exclusive). Multi-day events become one multi-day block. Switching between all-day and timed deletes and recreates the block, because Google can't patch between the two forms.
- **Timed events** are compared by epoch milliseconds, so `Z` and `+00:00` forms of one instant are equal.
- **Free (transparent) events are skipped.** The user said the event shouldn't block time. An event switching from busy to free deletes its block; free to busy creates one. (`sync_free_events` exists in the engine config but defaults to off and isn't exposed per user.)
- **Staleness filter (incremental path only).** Creates and updates are skipped for events that ended more than 24 hours ago; the window is generous enough to absorb late calendar entry. Deletes are always processed, since the engine owns its blocks' full lifecycle. The filter sits in the engine, not the provider (which has no product policy) or the scheduler (which has no event data).

### Reconnect deduplication

Busy blocks can exist without links: after the API-only "delete and keep busy blocks" for an account, or after starting over on an empty or restored database. If the user then reconnects and recreates the mapping, a naive initial sync would duplicate every block.

Before an initial sync, the engine calls `listManagedEvents` on the destination and indexes the existing blocks by `calcloak_source_event_id`. A source event with no link but a matching block is re-linked instead of re-created. Source event IDs are stable across disconnect/reconnect, so matching is exact.

**Alternative rejected: match by time slot.** Two different source events can share a slot (false positives), and it costs a destination query per create instead of one list per initial sync.

### Multiple destinations and bidirectional mappings

- **Fan-out** is implicit: one source with three destinations is three `sync_mappings` rows, processed independently, each with its own links.
- **Bidirectional** mappings run forward and reverse as two independent directions, each with its own cursor (`calendars.sync_token` forward, `sync_mappings.reverse_sync_token` reverse) and its own links (`event_links.direction`). Loop safety is the same link-backed check in both directions: a block written by one direction is never copied by the other. There is no conflict resolution to do: each side's blocks reflect the other side's real events.
- **Typed blocks.** On Google a mapping can write blocks as `outOfOffice` or `focusTime`, falling back to a default block where the account doesn't support the type.

### Webhooks

Webhooks accelerate sync; polling guarantees it. A lost notification costs latency, never correctness.

- **Google:** `events.watch()` push channel per source calendar, requested for 6.5 days (Google's cap is 7).
- **Microsoft:** Graph subscription per source calendar on `me/calendars/{id}/events`, requested for 2.9 days (cap about 3).
- **Created** when a mapping is created and when an account is connected (`webhook-subscribe`), plus a gap-fill after every renewal pass (`ensureSubscriptionsForSourceCalendars`) that subscribes any source calendar in an active mapping that lacks a row. The gap-fill covers failed renewals, revocations and the window between connecting an account and creating a mapping.
- **Renewal** every 6 hours for anything expiring within 24 hours. On failure the row is deleted and the calendar falls back to polling until the gap-fill recreates it.
- **Deleted mappings:** the subscription row cascades with the calendar or stops being renewed; stale deliveries for unknown IDs are dropped.
- **Not subscribed:** read-only and subscribed calendars (holidays, birthdays, imported feeds), because providers reject those subscriptions. They are polled hourly with a 500-event budget per run.
- **No public URL:** if `WEBHOOK_CALLBACK_BASE_URL` is unset, no subscriptions are created and polling does all the work.

**Undocumented Graph behaviour.** Graph documents only `me/events` as a calendar subscription resource, and in testing that fired only for the default calendar. Per-calendar `me/calendars/{id}/events` works for all calendars, including personal Outlook.com accounts, but is undocumented. The design treats it as something that may stop working: subscriptions would fail, the gap-fill would log errors, and polling would cover the gap with no data loss.

### Calendar list refresh

Calendars are enumerated at OAuth callback time. A daily `calendar-refresh` job per account (one list call) picks up calendars created later, and `POST /v1/accounts/:accountId/refresh-calendars` runs it on demand. Upserts on `(account_id, external_id)` make it idempotent. A source calendar that disappears is detected by the sync path instead (three consecutive 404s soft-delete it and pause the mapping as `source_deleted`).

**Alternatives rejected:** refreshing on every sync (an extra API call on the hot path for a list that rarely changes); piggybacking on `webhook-renew` (couples two unrelated responsibilities); on-demand only (users would have to know to click).

### Notifications

The engine writes `notifications` rows with i18n keys, not rendered text. The SPA renders `t(title, params)` in the user's current locale, so changing language re-renders old notifications, and the engine needs no i18n library.

Triggers include: three consecutive failed runs for a mapping (`sync_failed_*`), token refresh failure or revoked access (`token_refresh_failure_*`, `access_revoked_*`), safety-threshold and reconciliation-gate pauses, lost source permission, deleted source calendar, and partially failed cleanup. At most one unread notification per mapping is outstanding. If email is configured, some notifications are also emailed, rate-limited per user by `NOTIFICATION_EMAIL_COOLDOWN_SECONDS`.

The SPA polls the unread count every 30 seconds. **SSE / WebSocket were considered and rejected:** the badge is a count, not a ticker; a 30-second delay is imperceptible for these events; and persistent connections per tab add load for no visible benefit.

### Cleanup and maintenance scripts

Run from the repo root against your instance's database:

- `npm run cleanup -- --user <userId> [--calendar <externalId>] [--dry-run]`: delete every Calcloak-managed block (found by the `calcloak_managed` tag) from a user's destination calendars and remove the links. Useful for uninstalling or resetting a calendar.
- `npm run cleanup:orphans -- --user <userId> | --all-users [--dry-run]`: delete managed blocks that have no link, e.g. after a keep-blocks account delete.
- `npm run invite:create -- [--uses <N>] [--expires <ISO8601>]`: create an invite code.

---

## 6. Deployment and operations

[SELF_HOSTING.md](../SELF_HOSTING.md) is the step-by-step guide. This section records the design constraints behind it.

### Services

- **API** (`packages/api`) and **engine** (`packages/engine`): long-lived Node.js processes. Serverless function platforms can't host the engine; they're fine for the SPA.
- **Web** (`packages/web`): static files from `vite build`, served by any static host or the same reverse proxy. `VITE_API_BASE_URL` is baked in at build time.
- **PostgreSQL** and **Redis**: any managed or self-run instance. `docker-compose.yml` provides both for local development.
- **TLS** from your platform or reverse proxy. It's required in production: providers only deliver webhooks to HTTPS endpoints, and the API refuses a non-`https` `WEB_BASE_URL` when `NODE_ENV=production`.
- **Restart policy: always.** A worker that exits cleanly (status 0) under an on-failure policy stays down. Both services use always-restart, and the engine writes a `worker_heartbeats` row that `GET /v1/admin/engine-heartbeat` exposes. The repo's `railway.toml` files are one working example; Fly.io, Render or a VPS with Docker work the same way.

### Database migrations

- `drizzle-kit push` is for local development only. It bypasses migration history.
- Schema changes: edit `packages/shared/src/db/schema.ts`, run `npx drizzle-kit generate`, and commit the schema and the generated SQL in `drizzle/` together. A schema change without its migration must not merge.
- On deploy, run `npx drizzle-kit migrate` as a pre-start step of the **API only**. Running it from both services would race. Already-applied migrations are skipped.
- There are no down-migrations. To undo one, write a compensating migration, or restore a backup ([db-restore runbook](./guides/runbooks/db-restore.md)).
- CI runs `drizzle-kit check` and applies every migration to an ephemeral Postgres.

**Expand/contract.** During a rolling deploy the new schema can be live while old code still runs, so in a single change don't:

- drop a column that running code reads;
- add `NOT NULL` to a column running code may leave null;
- change a column's type incompatibly.

Instead, expand first (add the nullable column or new table, ship code that uses it), then contract in a later deploy. Migration `0004` (dropped `webhook_subscriptions.account_id` and made `calendar_id` `NOT NULL` in one step) was safe only because the engine changed at the same moment; it's the example to avoid. Nothing enforces this automatically, and CI doesn't check it, so check it when you write a migration.

### Backups

Use your provider's automated Postgres backups if it has them, and optionally a scheduled, encrypted `pg_dump` to S3-compatible storage. See the [db-backup runbook](./guides/runbooks/db-backup.md). Redis holds only rebuildable state (queues, locks, counters, pending sign-in tokens).

### Trusted proxy and client IPs

By default the API assumes exactly **one** trusted proxy in front of it, which appends the real client IP as the **rightmost** `X-Forwarded-For` entry. `packages/api/src/lib/clientIp.ts` takes that entry (everything to its left is client-controlled). If your topology differs, set `TRUSTED_PROXY_COUNT`: the number of proxies that each append to the header (2 for a CDN in front of your proxy), or `0` with no proxy, which uses the connection's address. Get it wrong and per-IP rate limits key on the wrong address.

### Feature flags

A minimal built-in layer with no external service. `FEATURE_FLAGS` is a comma-separated list of enabled flags, read once per process by `isFeatureEnabled(name, opts?)` in `packages/shared/src/featureFlags.ts`. `users.feature_flags` holds per-user overrides; an explicit per-user `true` or `false` beats the global value, and absence falls through to it. There's no API for per-user overrides; set them in the database. Treat flags as temporary: introduce, canary, graduate, then delete the flag and its dead branch.

### Scaling

BullMQ workers scale horizontally against the same Redis, and the per-user lock keeps them from colliding. Where a large deployment hits limits (provider quotas, Postgres connections, queue throughput) is covered in [scaling-roadmap.md](./scaling-roadmap.md); suggested SLOs are in [observability/slo.md](./observability/slo.md).

---

## 7. Authentication and authorization

### Sign-in

Sign-in is passwordless.

1. `POST /v1/auth/magic-link` emails a link and a 6-digit code, valid for 15 minutes. Only a SHA-256 hash of the link token is kept, in Redis. An `ml_nonce` cookie binds the link to the browser that requested it. Without an email provider configured, the API logs the link and code instead (local development).
2. `POST /v1/auth/verify` accepts either the link token or email + code. Code attempts are throttled per email with a lockout.
3. On success the API creates a `sessions` row and returns a 15-minute HS256 access token (`JWT_SECRET`; payload is user ID and role only). The session ID is set as an `httpOnly` `refresh_token` cookie (7 days, `SameSite=Strict` in production).
4. `POST /v1/auth/refresh` rotates the session: the old one is deleted and a new cookie issued.

**CSRF:** API calls authenticate with a Bearer header, which browsers don't attach automatically, and the refresh cookie is `SameSite=Strict`.

### Approval gate

`INVITE_ONLY_REGISTRATION` is on unless set to `false`. With it on, a new email signs in as `status = 'pending_invite'` and can't use the app until either they redeem an invite code (`POST /v1/invite/redeem`; codes are created with `npm run invite:create`) or an admin approves them (`POST /v1/admin/users/:id/approve`). The first user on an empty database becomes an active admin. With the gate off, new users are active at once.

### Roles

| Role    | Can                                                           |
| ------- | ------------------------------------------------------------- |
| `user`  | Manage their own accounts, calendars, mappings, notifications |
| `admin` | Everything above, plus the `/v1/admin/*` routes               |

No ABAC is needed: user routes are scoped to the caller's ID, and admin routes check the role.

### Provider OAuth

Connecting a calendar account is separate from signing in. The connect endpoint signs a state JWT (10-minute expiry) carrying the user's ID and a one-time ID stored in Redis. The provider's redirect to the public callback carries no Calcloak session (the session cookie is `SameSite=Strict` and may live on the web host behind a proxy), so the callback only parks `code` + `state` in Redis for 10 minutes and redirects to the web app. The web app finishes the flow with an authenticated `POST /v1/accounts/connect/complete`, which verifies the state, consumes the one-time ID, and rejects the flow unless the session user is the one who started it. That covers CSRF, replay and account-linking CSRF (a victim completing consent on an attacker's link). Scopes: Google `calendar`, `userinfo.email`, `openid`; Microsoft `Calendars.ReadWrite`, `offline_access`, `User.Read`. Write access is needed only to create busy blocks.

A provider identity (`provider_account_id` + `provider_tenant_id`) can belong to only one user; connecting it from a second user returns `409`.

### Security headers

Applied to every API response: `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'self'`, `Referrer-Policy: strict-origin-when-cross-origin`. CORS allows only `WEB_BASE_URL`, with credentials.

---

## 8. Internationalization

The SPA ships English (`en-US`) and Portuguese (`pt-BR`). All i18n lives in `packages/web`; the API stores only `users.locale` and the engine only writes i18n keys.

### Library

**react-i18next** with `i18next-resources-to-backend`, which lazy-loads each locale's JSON on first use. Key safety comes from type augmentation in `packages/web/src/i18n/types.d.ts`: `en-US.json` defines the key shape, so `t('missing.key')` is a compile error.

**Alternatives considered:**

- **typesafe-i18n:** stronger guarantees but a code-generation step; not worth it for two locales.
- **Paraglide:** compiler-based, zero runtime; a new compiler in the toolchain for little gain.
- **react-intl:** more verbose, and ICU message syntax is more than needed.
- **A custom hook:** would re-implement interpolation, plurals and fallback.

### Files and keys

`packages/web/src/locales/en-US.json` (source of truth) and `pt-BR.json`, one `translation` namespace, nested keys by feature area. The app name and provider product names ("Google Calendar", "Microsoft Outlook") are never translated.

`packages/web/src/i18n/config.ts` defines `SUPPORTED_LOCALES`, `DEFAULT_LOCALE` (`en-US`) and `LOCALE_STORAGE_KEY` (`calcloak_locale`). Adding a language means a new entry there, a new JSON file, and an endonym in `LocaleSelector` (a `Record<SupportedLocale, string>`, so forgetting it is a type error).

### Locale resolution

- **Signed in:** `users.locale` from `GET /v1/users/me` (null means `en-US`). Changing it in settings calls `PATCH /v1/users/me` (only supported values are accepted) and switches language without a reload.
- **Signed out:** the stored `calcloak_locale` choice if present, otherwise `navigator.language` matched by prefix (`pt` → `pt-BR`), otherwise `en-US`. The selector in the public header writes `calcloak_locale` and switches immediately.

### Notification keys

Notification `title`, `description` and `actionLabel` are keys under `notifications.*`, with `params` as a JSON object of interpolation values. The engine doesn't depend on the i18n types, so a test checks that every key the engine writes exists in `en-US.json`.

---

## 9. Risks and mitigations

| Risk                                                   | Impact                                                     | Mitigation                                                                                                                                                                                        |
| ------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sync loop                                              | Floods calendars, burns quota                              | Link-backed loop check in every direction; mass-create breaker (50 blocks per mapping per incremental cycle; full-window scans are capped at the number of source events fetched)                 |
| Mass deletion from a bad provider response             | Legitimate blocks removed; user appears free               | Bulk-delete gate (≥ 50 and ≥ 40 % of links pauses the mapping); reconciliation gate (skip if ≥ 80 % or zero events returned); see [how-its-built.md](./how-its-built.md#delete-safety-thresholds) |
| Token revocation or expiry                             | Sync silently stops                                        | Proactive refresh; terminal errors mark the account `needs_reauth` and notify the user; transient errors don't                                                                                    |
| Refresh-token rotation races                           | User loses the connection                                  | Per-account refresh lock, monotone conditional token writes, transient/terminal error split                                                                                                       |
| Provider quota exhaustion                              | Sync delays, 429s                                          | Incremental cursors (an empty incremental sync is one call), backoff honouring `Retry-After`, staggered daily jobs, daily per-provider quota breaker (`PROVIDER_QUOTA_*`)                         |
| Stolen database or secrets                             | Calendar access for every connected account                | AES-256-GCM token encryption; `ENCRYPTION_KEY` only in the environment / secret store; least-privilege scopes                                                                                     |
| Orphaned busy blocks after data loss                   | Stale "Busy" blocks in work calendars                      | Blocks are tagged, so `npm run cleanup` and `cleanup-orphans` can find and remove them; restore from backup                                                                                       |
| Undocumented Graph subscription resource stops working | Microsoft changes arrive only by polling                   | Polling fallback; gap-fill logs failures                                                                                                                                                          |
| Provider API or terms change                           | Migration effort                                           | `CalendarProvider` interface: a new provider is an implementation, not a rewrite. Services are plain Node processes, portable between hosts                                                       |
| Google OAuth app verification                          | Unverified apps show a warning and are capped at 100 users | Fine for a personal instance (you click through for your own accounts). A public instance needs verification, which takes weeks and requires privacy-policy and terms URLs                        |

---

## 10. Considered, not built

Early designs described a different product shape. None of the following exists in the code:

- **Local single-user mode:** SQLite via `better-sqlite3`, a `config.json` of accounts and calendars, `node-cron` polling and a `setup.ts` OAuth script. Replaced by the multi-user web app on Postgres + BullMQ before release.
- **A command-line interface** for editing mappings. The web app covers it; only the maintenance scripts in [section 5](#cleanup-and-maintenance-scripts) exist.
- **Email + password registration** (argon2 hashes, forgot/reset password, breached-password checks). Replaced by passwordless sign-in; `users.password_hash` remains as an unused nullable column.
- **A desktop app** (Tauri) with a unified calendar view that hides duplicate busy blocks.
- **SSE or WebSocket notification delivery** (see [Notifications](#notifications)).
- **Hono RPC client** (see [Contract safety](#contract-safety)).
- **A benchmark script** with a call-counting provider wrapper for reproducible performance numbers.
- **Per-user sync settings** (window length, syncing free events): the engine has the config fields, but values are system defaults.
