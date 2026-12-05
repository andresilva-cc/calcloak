# Sync Engine Scenario Catalog

An enumerated catalog of the scenarios the Calcloak sync engine and its surrounding UI must handle: happy paths, edge cases, error paths, and boundary conditions.

## Purpose

1. **Expected behavior.** When implementing or debugging, look up the scenario for its expected behavior and the product decision behind it.
2. **Test backlog.** Every scenario is a candidate test case. Tests cite scenario IDs (e.g. `// covers S.42`) so regressions map to a known scenario.
3. **Onboarding map.** A new contributor can read this to learn what Calcloak syncs, what it doesn't, and which edge cases it handles.

When a new scenario comes up (bug report, design discussion, new feature), add it. When a decision changes, update the affected rows.

## Catalogs

| #         | File                                                       | Prefix     | Scenarios | Focus                                                                                                     |
| --------- | ---------------------------------------------------------- | ---------- | --------- | --------------------------------------------------------------------------------------------------------- |
| 1         | [account-oauth.md](account-oauth.md)                       | A.\*–J.\*  | 140       | First-time connect, reconnect, revocation, token lifecycle, account state transitions, UI surface         |
| 2         | [mapping-config.md](mapping-config.md)                     | M.\*       | 122       | Mapping CRUD, direction changes, pause, deletion, multi-mapping topology, calendar dependencies, history  |
| 3         | [event-source.md](event-source.md)                         | S.\*       | 130       | All user/system actions in the source calendar that the engine must react to                              |
| 4         | [event-destination.md](event-destination.md)               | D.\*       | 93        | What happens when users edit/delete/create in the destination calendar (the "managed" busy block surface) |
| 5         | [time-timezone-recurrence.md](time-timezone-recurrence.md) | T.\*       | 164       | Sync window edges, all-day, timezones (incl. exotic offsets), DST, recurrence patterns, far-past/future   |
| 6         | [system-operational.md](system-operational.md)             | O.\*       | 161       | Provider failures, networks, sync tokens, webhooks, BullMQ, deploys, DB, Redis, observability             |
| 7         | [multi-user-topology.md](multi-user-topology.md)           | U.\*, T.\* | 101       | Shared calendars, delegation, cross-user collisions, fan-out/fan-in/chained/circular mapping topologies   |
| **Total** |                                                            |            | **~911**  |                                                                                                           |

Each row in each catalog has: **ID**, **Trigger**, **Preconditions**, **Expected behavior**, **Notes**.

Rows marked **Not supported** or **Out of scope** describe something Calcloak deliberately does not do. Their IDs are kept so references stay valid.

## How to reference scenarios

- In code: `// covers A.12, A.13` in test files; `// see scenario M.44` in non-trivial code paths.
- In PRs: list affected scenario IDs in the description (e.g. "Covers D.2, D.14, D.53 per Q1").
- In bug reports and issues: cite the scenarios that demonstrate the bug.
- In design discussions: "what should happen for U.17?" is more precise than "the shared-calendar case".

## How to add new scenarios

1. Pick the catalog file matching the scope (or propose a new one if genuinely orthogonal).
2. Append at the next available ID in the prefix (e.g. next after D.93 is D.94). Never renumber or reuse an ID.
3. Fill in **Trigger**, **Preconditions**, **Expected behavior**, **Notes** consistently with the existing rows.
4. If the expected behavior depends on one of the decisions below, cite it (e.g. "see Q1").
5. If the expected behavior is undecided, say so in the row ("Open question: …").

## Cross-cutting product decisions

Rows tagged `[Resolved: Qn]` follow one of these decisions. Each entry states the decision, the reason, and how it shows up in the code today. [how-its-built.md](../how-its-built.md) describes the same mechanisms from the code's side.

### Q1 — Destination-side manual edits and deletes on managed busy blocks

Covers: event-destination **D.2** (manual delete), **D.14ff** (manual edit), **D.53** (concurrent edit), plus bidirectional edit and delete authority.

**Decision:** managed events are read-only. If a busy block is deleted, the engine restores it on a later sync; if it is edited, the engine reverts it. The destination is always reconciled toward the source.

**Why:** raw absence cannot be read as intent. "User deleted this", "another tool archived it", "a previous cycle deleted it" and "a sync token reset hides it" look identical from the engine's side. Treating absence as a user delete is a silent data-corruption trap.

**As built:** the incremental path recreates a block whose destination copy is missing; the daily window refresh compares every managed block with the "Busy" template and reverts drift. Forward-only is the default direction; bidirectional is a per-mapping option.

**Not supported:** a per-event "Don't sync this event" gesture and a per-mapping exception list. They would be the right way to let users exclude a single event (an explicit gesture rather than a delete), and would need new `event_links` columns. See D.90–D.93.

### Q2 — Account identity and uniqueness

Covers: multi-user identity scenarios (U.1, U.2, U.4) and account connect/reconnect in account-oauth.

**Decision:** one provider account belongs to one Calcloak user. A second user connecting the same provider account is rejected with a clear error.

**Identity key:** `(provider, provider_tenant_id, provider_account_id)`.

- Google: `provider_account_id = sub` from the verified ID token; `provider_tenant_id = ''`. The empty string, not NULL, because PostgreSQL treats NULLs as distinct in unique indexes.
- Microsoft: `provider_account_id = oid`, `provider_tenant_id = tid`. Guests have a different `oid` per tenant. Personal Outlook.com accounts use the consumer-tenant GUID with no special case.

Email is a mutable display attribute, not part of the identity.

**Callback decision tree** (runs in a transaction with `SELECT ... FOR UPDATE` on the identity key):

- Row found, same user → UPDATE tokens and email; clear `deleted_at` if set.
- Row found, different user (deleted or not) → reject with HTTP 409 `ACCOUNT_OWNED_BY_OTHER_USER`. The message does not reveal who the other user is.
- No row → INSERT.

**As built:** the Google ID token is verified against Google's keys; Microsoft claims come from MSAL, which verifies the token. A connect without a verifiable identity is rejected (`error=identity_unavailable`). A reconnect started from an existing account carries that account's identity in the signed state, and a consent as a different account is rejected (`error=reconnect_account_mismatch`).

**Out of scope:** shared Microsoft mailboxes and service accounts; Microsoft cross-tenant moves (treated as a new account, no migration path).

### Q3 — Mapping pause

Covers: mapping-config **M.44–M.49** (pause, scheduled pause, account-level pause, existing blocks during pause).

**Decision:** a boolean pause per mapping (`sync_mappings.paused_at`, NULL = active). Existing busy blocks stay untouched while paused. Unpausing syncs forward from now.

**As built:**

- Paused mappings are skipped by every sync path (scheduled, webhook-triggered, window refresh).
- Webhook subscriptions stay alive during a pause; unsubscribing and resubscribing would add failure modes for negligible quota savings.
- `POST /v1/sync-mappings/:id/pause` and `/unpause` are idempotent. Unpause enqueues an immediate sync and keeps the sync token; the daily window refresh covers anything the token misses.
- Bidirectional mappings pause both directions and keep both sync tokens.

**Out of scope:** "hide blocks this week only" (that is per-event exclusion), dry-run preview, scheduled pause (a date range), and account-level "vacation mode".

### Q4 — Time anchors: `cycleStart` and window-refresh stagger

Covers: time-tz cycle timing and window refresh, plus the fix where `processRecurringParent` used a fresh `Date.now()` instead of `cycleStart`.

#### Q4a — `cycleStart` everywhere

**Decision:** `cycleStart` is pinned once at the top of `runSyncMapping` and passed as an explicit parameter to everything downstream (not module state, not AsyncLocalStorage, so it stays testable). It drives window math, the 24-hour staleness cutoff, `processRecurringParent`'s `timeMin`, and every `endedAt < now` comparison. The cycle operates on a snapshot of time.

Two fresh clock reads are legitimate inside a cycle: OAuth token expiry checks (tokens may expire during a long run) and per-call rate-limit backoff.

#### Q4b — Window-refresh stagger

**Decision:** one BullMQ job scheduler per user (`window-refresh:${userId}`, every 24 h), placed at minute-of-day `crc32(userId) % 1440`. Deterministic, evenly spread, stable across deploys.

**As built:** the scheduler is created with the user's first mapping and removed when the last mapping goes; the processor is a no-op if it fires late. On engine boot, users whose `last_window_refresh_at` is stale get a one-shot catch-up refresh. Users care about the staleness bound (24 h), not the hour the refresh fires, so user-local midnight is not used.

**Known risk:** window refresh and regular sync for the same user must not interleave writes to `sync_token`. Both run under the per-user sync lock.

### Q5 — Tag-forgery protection

Covers: event-destination **D.70**, multi-user cross-user contamination, and the tagged-source-skip rule for chained mappings.

**Decision:** the `calcloak_managed` tag is a performance hint, not proof of authorship. The `event_links` table is the authority. An event read from a calendar is skipped only if it has the tag **and** either a link exists for `(mapping, direction, source_event_id)` or any link anywhere has `destination_event_id = event.id`.

**Why:** users, `.ics` re-imports, calendar tools and engine bugs can all copy the tag. Trusting it blindly makes real events vanish silently.

- Tag: still written on every busy block, and still used in Google's `privateExtendedProperty` filter and for reconnect dedup.
- Event link: the read-side skip decision.
- A tagged event with no link is an orphan: logged and processed like a real event.

The cross-mapping destination lookup also handles chains. Mapping 1 (A→B) writes a tagged block into B with a link. Mapping 2 (B→C) reads B, finds no source-side link of its own, but finds mapping 1's destination link, and skips. Links are batch-prefetched per page of events, so the check costs one query per page. This relies on `direction` being part of the `event_links` unique index (migration 0005); without it the lookup is ambiguous for bidirectional mappings.

**Not built:** a per-user namespaced tag (`calcloak_managed_{userHash}`). Only worth it if several independent Calcloak instances write into the same calendars; Q5 alone covers a single instance.

### Q6 — Public and subscribed calendars

Covers: multi-user public-calendar scenarios plus holiday, `.ics`-subscribed and group calendars in mapping-config and event-source.

**Decision:** public/subscribed calendars can be a **source only**: never a destination, never part of a bidirectional mapping.

**As built:**

- `calendars` stores `access_role`, `is_writable` and `calendar_kind` (`primary`, `secondary`, `subscribed`, `holiday`, `birthday`, `group`, `shared`), captured on every calendar-list refresh.
- Google: writable iff `accessRole` is `writer` or `owner`; holiday, birthday, weather and import calendars are recognised by ID pattern. Microsoft: writable iff `canEdit === true`.
- `POST /v1/sync-mappings` rejects a read-only destination (`DESTINATION_CALENDAR_READ_ONLY`), bidirectional with a read-only side, and a `freeBusyReader` source (no access to event details).
- Read-only and subscribed sources get no webhook subscription (providers reject them). They are polled hourly with a 500-event budget per run.
- A source returning 404 three times in a row is soft-deleted and its mappings paused as `source_deleted`; 403 three times pauses as `permission_lost`. Neither auto-resumes.
- The calendar picker labels read-only calendars and disables unusable ones.

### Q7 — Mapping delete behavior

Covers: mapping-config **M.50–M.62** and tag uniqueness on mapping re-create.

**Decision:** there is one delete path, and it always cleans up. Deleting a mapping removes its busy blocks, links and subscriptions (`POST /v1/sync-mappings/:id/cleanup`); there is no bare `DELETE` and no "keep the blocks" option.

**Why:** keeping orphaned blocks has one real use (colleagues plan around them), and pausing (Q3) covers it, with the 90-day window aging old blocks out naturally. Orphans also break Q1 and Q5: a block with no link is indistinguishable from a forgery.

**As built:** the delete dialog states how many blocks will be removed and suggests pausing instead. `POST /v1/sync-mappings/:id/reset` clears links and blocks but keeps the mapping and runs a fresh initial sync. A re-created mapping is a new mapping with a new ID, so no state survives deletion. An orphan sweep (`packages/engine/src/cleanup-orphans.ts`) removes tagged blocks left behind by older versions that allowed delete-without-cleanup.

Sub-questions settled by the single path: **Q7a** (default delete mode) and **Q7c** (whether a keep-blocks option exists) are moot; **Q7b** (re-creating a mapping that left blocks behind) is replaced by reset.

**Not built:** "detach/convert" (keep blocks as standalone events). Calcloak never adopts orphans by fuzzy time matching, and never auto-cleans long-paused mappings.

### Q8 — Bulk-delete safety threshold

Covers: event-destination **D.84** and the general risk of a source-side mass delete wiping the destination.

**Decision:** auto-pause the mapping when a sync would delete too many blocks, notify the user, and require a manual resume.

**As built:**

- The signal is explicit cancellations in incremental sync that match an existing link. Absences in a full re-list do not count (they are ambiguous). A cancelled recurring parent counts once.
- The incremental path is a two-pass gate. Pass 1 collects every change without writing. If cancellations are **≥ 50 and ≥ 40 %** of the mapping's links, the mapping is paused with `paused_reason = 'safety_threshold'`, the sync token is not advanced, and the user is notified. Otherwise pass 2 applies everything.
- On resume, a one-shot override lets the next cycle replay and apply the same changes.
- The window-refresh reconciliation (which deletes links for source events that no longer appear) has its own gate: it skips all deletes if the provider returned no events while links exist, or if deletes would remove **≥ 80 %** of in-window links. The skip is logged and alerted; the mapping is not paused.
- Mapping cleanup (Q7) does not go through either gate.
- Mass creates are bounded separately: at most 50 new blocks per mapping per incremental cycle. Full-window scans (new mapping, Reset, expired token) may create one block per fetched source event.

## Notes

- Some scenarios overlap across catalogs (e.g. webhook delivery appears in both system-operational O.\* and time-timezone-recurrence). Two ID ranges are reused: T.1–T.23 in multi-user-topology (topologies) and time-timezone-recurrence, and D.1–D.11 in account-oauth and event-destination. Cite those with the file name (e.g. `multi-user-topology T.10`).
- Scenarios are deliberately exhaustive, including "obvious" ones, because regression tests are sized against this catalog.
