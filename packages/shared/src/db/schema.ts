import { sql } from 'drizzle-orm';
import { bigint, boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

// TEXT DATE COLUMNS — ISO-8601 UTC INVARIANT
//
// Several columns are `text` rather than `timestamp` and store date/timestamp
// values that are compared lexicographically at query time (e.g. `expiresAt <=
// now`, `deletedAt IS NULL`).  Lexicographic comparison only works correctly
// when all values share the same canonical format.
//
// RULE: every writer MUST use `new Date().toISOString()` (or an equivalent
// that produces the canonical ISO-8601 UTC string, e.g.
// `someDate.toISOString()`).  Non-canonical formats such as `YYYY/MM/DD`,
// locale strings, or offset suffixes like `+00:00` MUST NOT be stored in
// these columns.
//
// Affected columns (non-exhaustive):
//   accounts.created_at, accounts.updated_at, accounts.deleted_at
//   calendars.created_at, calendars.last_synced_at
//   sessions.expires_at, sessions.created_at
//   sync_mappings.created_at, sync_mappings.deleted_at, sync_mappings.paused_at
//   event_links.created_at, event_links.updated_at
//   invite_codes.created_at, invite_codes.expires_at

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  displayName: text('display_name'),
  locale: text('locale'), // nullable; null is treated as 'en-US' by the frontend
  passwordHash: text('password_hash'),
  status: text('status').notNull().default('active'),
  emailVerified: boolean('email_verified').notNull().default(false),
  role: text('role').notNull().default('user'),
  featureFlags: jsonb('feature_flags').$type<Record<string, boolean>>(), // nullable; per-user flag overrides
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  lastWindowRefreshAt: text('last_window_refresh_at'), // nullable; ISO-8601 UTC; updated after each window-refresh cycle
});

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull(),
}, t => [
  index('sessions_user_id_idx').on(t.userId),
  index('sessions_expires_at_idx').on(t.expiresAt),
]);

export const accounts = pgTable('accounts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  provider: text('provider').notNull(),
  email: text('email').notNull(),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token').notNull(),
  tokenExpiry: bigint('token_expiry', { mode: 'number' }).notNull(),
  status: text('status').notNull().default('active'),
  providerAccountId: text('provider_account_id').notNull(),
  providerTenantId: text('provider_tenant_id').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
}, t => [
  uniqueIndex('accounts_provider_identity_idx').on(t.provider, t.providerTenantId, t.providerAccountId),
  index('accounts_user_id_active_idx').on(t.userId).where(sql`deleted_at IS NULL`),
]);

export const calendars = pgTable('calendars', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => accounts.id),
  externalId: text('external_id').notNull(),
  name: text('name').notNull(),
  accessRole: text('access_role'),
  isWritable: boolean('is_writable'), // nullable; true = owner/writer; false = reader/freeBusyReader
  calendarKind: text('calendar_kind'), // nullable; 'primary'|'secondary'|'group'|'shared'|'subscribed'|'holiday'|'birthday'
  syncToken: text('sync_token'),
  lastSyncedAt: text('last_synced_at'),
  createdAt: text('created_at').notNull(),
  deletedAt: text('deleted_at'), // ISO-8601 UTC; set when calendar is soft-deleted (e.g. source_deleted)
  // Dual-semantics: Google = opaque page cursor from listEvents; Microsoft = ISO-datetime date cursor (YYYY-MM-DDTHH:mm:ss.sssZ).
  // The active provider determines how to interpret this value (see runSubscribedSyncCycle).
  pollPageToken: text('poll_page_token'),
  consecutiveListFailures: integer('consecutive_list_failures').default(0), // 404 counter for source calendar list failures (all sync paths)
  consecutive403Failures: integer('consecutive_403_failures').default(0), // 403 (permission revoked) counter for source calendar list failures
  consecutiveDeltaFailures: integer('consecutive_delta_failures').default(0), // retryable delta listEvents failure counter (5xx / network); self-heals the deltaLink at threshold
}, t => [
  uniqueIndex('calendars_account_external_idx').on(t.accountId, t.externalId),
]);

export const syncMappings = pgTable('sync_mappings', {
  id: text('id').primaryKey(),
  name: text('name'),
  sourceCalendarId: text('source_calendar_id').notNull().references(() => calendars.id),
  destinationCalendarId: text('destination_calendar_id').notNull().references(() => calendars.id),
  createdAt: text('created_at').notNull(),
  bidirectional: boolean('bidirectional').notNull().default(false),
  reverseSyncToken: text('reverse_sync_token'),
  deletedAt: text('deleted_at'),
  pausedAt: text('paused_at'),
  pausedReason: text('paused_reason'), // 'user' | 'safety_threshold' | 'permission_lost' | 'source_deleted'
  safetyOverride: boolean('safety_override'), // one-shot: set true on resume after safety_threshold pause; cleared after next cycle
  busyBlockType: text('busy_block_type').notNull().default('default'), // 'default' | 'outOfOffice' | 'focusTime'
}, t => [
  // Partial index: soft-deleted rows don't occupy the unique slot, so the same
  // calendar pair can be re-created after a soft-delete (Q7 requirement).
  uniqueIndex('sync_mappings_src_dst_idx').on(t.sourceCalendarId, t.destinationCalendarId).where(sql`deleted_at IS NULL`),
  // Destination-only lookups (mapping list, account cleanup) cannot use the
  // src+dst unique index. Partial mirrors the dominant query shape.
  index('sync_mappings_dst_idx').on(t.destinationCalendarId).where(sql`deleted_at IS NULL`),
]);

export const eventLinks = pgTable('event_links', {
  id: text('id').primaryKey(),
  syncMappingId: text('sync_mapping_id').notNull().references(() => syncMappings.id),
  sourceEventId: text('source_event_id').notNull(),
  destinationEventId: text('destination_event_id').notNull(),
  sourceStart: text('source_start').notNull(),
  sourceEnd: text('source_end').notNull(),
  sourceStatus: text('source_status').notNull(),
  recurringEventId: text('recurring_event_id'),
  direction: text('direction').notNull().default('forward'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, t => [
  uniqueIndex('event_links_mapping_source_idx').on(t.syncMappingId, t.sourceEventId, t.direction),
  index('event_links_destination_idx').on(t.destinationEventId),
  index('event_links_recurring_idx').on(t.syncMappingId, t.recurringEventId),
  // Supports getEventLinksInWindow range-scan by (sync_mapping_id, direction, source_start)
  index('event_links_mapping_direction_start_idx').on(t.syncMappingId, t.direction, t.sourceStart),
]);

export const webhookSubscriptions = pgTable('webhook_subscriptions', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  calendarId: text('calendar_id')
    .notNull()
    .references(() => calendars.id, { onDelete: 'cascade' }), // set for both Google and Microsoft rows
  provider: text('provider').notNull(), // 'google' | 'microsoft'
  externalSubscriptionId: text('external_subscription_id')
    .notNull()
    .unique(),
  resourceId: text('resource_id'), // Google only: null for Microsoft
  channelToken: text('channel_token'), // encrypted pre-shared secret (Google: channel token; Microsoft: clientState); null for pre-migration rows
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  index('webhook_subscriptions_expires_at_idx').on(t.expiresAt),
  uniqueIndex('webhook_subscriptions_calendar_provider_idx').on(t.calendarId, t.provider),
]);

export const notifications = pgTable('notifications', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  severity: text('severity').notNull(), // 'info' | 'warning' | 'error'
  title: text('title').notNull(),
  description: text('description').notNull(),
  actionLabel: text('action_label'),
  actionUrl: text('action_url'),
  params: text('params'),
  readAt: timestamp('read_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  // Partial index for the dominant "unread for user" query shape (read_at IS
  // NULL is the common case; full read_at column removed from the index).
  index('notifications_user_read_at_idx').on(t.userId).where(sql`read_at IS NULL`),
  index('notifications_user_created_at_idx').on(t.userId, t.createdAt),
  // Prune job scans by created_at only (no user_id predicate).
  index('notifications_created_at_idx').on(t.createdAt),
]);

export const syncHistory = pgTable('sync_history', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  syncMappingId: text('sync_mapping_id')
    .notNull()
    .references(() => syncMappings.id, { onDelete: 'cascade' }),
  direction: text('direction').notNull(), // 'forward' | 'reverse'
  trigger: text('trigger').notNull(), // 'webhook' | 'poll' | 'window_refresh' | 'manual'
  eventsProcessed: integer('events_processed').notNull().default(0),
  eventsCreated: integer('events_created').notNull().default(0),
  eventsUpdated: integer('events_updated').notNull().default(0),
  eventsDeleted: integer('events_deleted').notNull().default(0),
  outcome: text('outcome').notNull(), // 'success' | 'failed'
  errorSummary: text('error_summary'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull(),
}, t => [
  index('sync_history_mapping_started_at_idx').on(t.syncMappingId, t.startedAt),
  index('sync_history_mapping_outcome_idx').on(t.syncMappingId, t.outcome, t.startedAt),
]);

export const inviteCodes = pgTable('invite_codes', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  code: text('code').notNull().unique(),
  maxUses: integer('max_uses').notNull().default(1),
  currentUses: integer('current_uses').notNull().default(0),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  expiresAt: text('expires_at'), // nullable; null = no expiry
});

export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
  eventType: text('event_type').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  ip: text('ip'),
  userAgent: text('user_agent'),
  externalSystem: text('external_system'),
  metadata: jsonb('metadata'),
}, t => [
  index('audit_events_user_occurred_at_idx').on(t.userId, t.occurredAt),
  index('audit_events_event_type_occurred_at_idx').on(t.eventType, t.occurredAt),
]);

export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type Account = typeof accounts.$inferSelect;
export type Calendar = typeof calendars.$inferSelect;
export type SyncMapping = typeof syncMappings.$inferSelect;
export type EventLink = typeof eventLinks.$inferSelect;
export type WebhookSubscription = typeof webhookSubscriptions.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type SyncHistory = typeof syncHistory.$inferSelect;
export type InviteCode = typeof inviteCodes.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;

export const workerHeartbeats = pgTable('worker_heartbeats', {
  service: text('service').primaryKey(),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }).notNull(),
  pid: integer('pid').notNull(),
  commitSha: text('commit_sha').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type WorkerHeartbeat = typeof workerHeartbeats.$inferSelect;
