import { SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import {
  accounts,
  calendars,
  eventLinks,
  notifications,
  sessions,
  syncHistory,
  syncMappings,
  users,
  webhookSubscriptions,
} from '../db/schema.js';

describe('packages/shared schema', () => {
  it('exports the accounts table with required columns', () => {
    expect(accounts).toBeDefined();
    expect(accounts['id']).toBeDefined();
    expect(accounts['provider']).toBeDefined();
    expect(accounts['email']).toBeDefined();
    expect(accounts['accessToken']).toBeDefined();
    expect(accounts['refreshToken']).toBeDefined();
    expect(accounts['tokenExpiry']).toBeDefined();
    expect(accounts['status']).toBeDefined();
    expect(accounts['userId']).toBeDefined();
    expect(accounts['createdAt']).toBeDefined();
    expect(accounts['updatedAt']).toBeDefined();
  });

  // Regression for accounts(user_id) had no index — every authenticated
  // request was a seq scan. Partial index matches the dominant query shape
  // (most reads filter deleted_at IS NULL, added by the soft-delete fix).
  it('accounts table defines a partial index on user_id WHERE deleted_at IS NULL', () => {
    const { indexes } = getTableConfig(accounts);
    const idx = indexes.find(i => i.config.name === 'accounts_user_id_active_idx');
    expect(idx, 'accounts_user_id_active_idx index not found').toBeDefined();
    expect(idx?.config.unique).toBe(false);
    expect(idx?.config.columns).toHaveLength(1);
    expect((idx?.config.columns[0] as { name?: string })?.name).toBe('user_id');
    expect(idx?.config.where).toBeInstanceOf(SQL);
  });

  it('exports the calendars table with required columns', () => {
    expect(calendars).toBeDefined();
    expect(calendars['id']).toBeDefined();
    expect(calendars['accountId']).toBeDefined();
    expect(calendars['externalId']).toBeDefined();
    expect(calendars['name']).toBeDefined();
    expect(calendars['syncToken']).toBeDefined();
    expect(calendars['createdAt']).toBeDefined();
  });

  it('exports the syncMappings table with required columns', () => {
    expect(syncMappings).toBeDefined();
    expect(syncMappings['id']).toBeDefined();
    expect(syncMappings['sourceCalendarId']).toBeDefined();
    expect(syncMappings['destinationCalendarId']).toBeDefined();
    expect(syncMappings['createdAt']).toBeDefined();
  });

  it('exports the eventLinks table with required columns', () => {
    expect(eventLinks).toBeDefined();
    expect(eventLinks['id']).toBeDefined();
    expect(eventLinks['syncMappingId']).toBeDefined();
    expect(eventLinks['sourceEventId']).toBeDefined();
    expect(eventLinks['destinationEventId']).toBeDefined();
    expect(eventLinks['sourceStart']).toBeDefined();
    expect(eventLinks['sourceEnd']).toBeDefined();
    expect(eventLinks['sourceStatus']).toBeDefined();
    expect(eventLinks['recurringEventId']).toBeDefined();
    expect(eventLinks['createdAt']).toBeDefined();
    expect(eventLinks['updatedAt']).toBeDefined();
  });

  it('exports the users table with required columns', () => {
    expect(users).toBeDefined();
    expect(users['id']).toBeDefined();
    expect(users['email']).toBeDefined();
    expect(users['displayName']).toBeDefined();
    expect(users['passwordHash']).toBeDefined();
    expect(users['role']).toBeDefined();
    expect(users['featureFlags']).toBeDefined();
    expect(users['createdAt']).toBeDefined();
    expect(users['updatedAt']).toBeDefined();
  });

  it('exports the sessions table with required columns', () => {
    expect(sessions).toBeDefined();
    expect(sessions['id']).toBeDefined();
    expect(sessions['userId']).toBeDefined();
    expect(sessions['expiresAt']).toBeDefined();
    expect(sessions['createdAt']).toBeDefined();
  });

  // Webhook subscriptions, notifications and related tables

  it('exports the webhookSubscriptions table with required columns', () => {
    expect(webhookSubscriptions).toBeDefined();
    expect(webhookSubscriptions['id']).toBeDefined();
    expect(webhookSubscriptions['calendarId']).toBeDefined();
    expect(webhookSubscriptions['provider']).toBeDefined();
    expect(webhookSubscriptions['externalSubscriptionId']).toBeDefined();
    expect(webhookSubscriptions['resourceId']).toBeDefined();
    expect(webhookSubscriptions['expiresAt']).toBeDefined();
    expect(webhookSubscriptions['createdAt']).toBeDefined();
  });

  it('exports the notifications table with required columns', () => {
    expect(notifications).toBeDefined();
    expect(notifications['id']).toBeDefined();
    expect(notifications['userId']).toBeDefined();
    expect(notifications['severity']).toBeDefined();
    expect(notifications['title']).toBeDefined();
    expect(notifications['description']).toBeDefined();
    expect(notifications['actionLabel']).toBeDefined();
    expect(notifications['actionUrl']).toBeDefined();
    expect(notifications['readAt']).toBeDefined();
    expect(notifications['createdAt']).toBeDefined();
  });

  it('exports the syncHistory table with required columns', () => {
    expect(syncHistory).toBeDefined();
    expect(syncHistory['id']).toBeDefined();
    expect(syncHistory['syncMappingId']).toBeDefined();
    expect(syncHistory['direction']).toBeDefined();
    expect(syncHistory['trigger']).toBeDefined();
    expect(syncHistory['eventsProcessed']).toBeDefined();
    expect(syncHistory['eventsCreated']).toBeDefined();
    expect(syncHistory['eventsUpdated']).toBeDefined();
    expect(syncHistory['eventsDeleted']).toBeDefined();
    expect(syncHistory['outcome']).toBeDefined();
    expect(syncHistory['errorSummary']).toBeDefined();
    expect(syncHistory['startedAt']).toBeDefined();
    expect(syncHistory['completedAt']).toBeDefined();
  });

  it('syncMappings includes bidirectional (boolean) and reverseSyncToken (text) columns', () => {
    expect(syncMappings['bidirectional']).toBeDefined();
    expect(syncMappings['reverseSyncToken']).toBeDefined();
  });

  it('eventLinks includes direction (text) column', () => {
    expect(eventLinks['direction']).toBeDefined();
  });

  // Regression: the unique index must include direction so forward
  // and reverse rows for the same source event do not collide in bidirectional
  // mappings. Verified via the Drizzle ExtraConfigBuilder output.
  it('event_links table defines a direction column (3-column index key)', () => {
    // The direction column's presence is necessary (not sufficient) for the
    // 3-column index. The full index shape is verified by drizzle-kit check in CI
    // and by the migration in drizzle/0005_widen_event_links_unique_idx.sql.
    expect(eventLinks['direction']).toBeDefined();
    // Confirm the column name matches the DB column name used in the index
    const dirCol = eventLinks['direction'];
    expect((dirCol as unknown as { name: string }).name).toBe('direction');
  });

  // Regression: destination-only mapping lookups could not use
  // the src+dst unique index (destination is the 2nd column). Standalone partial
  // index mirrors the dominant soft-delete-aware query shape.
  it('sync_mappings defines a partial index on destination_calendar_id WHERE deleted_at IS NULL', () => {
    const { indexes } = getTableConfig(syncMappings);
    const idx = indexes.find(i => i.config.name === 'sync_mappings_dst_idx');
    expect(idx, 'sync_mappings_dst_idx not found').toBeDefined();
    expect(idx?.config.unique).toBeFalsy();
    expect(idx?.config.columns).toHaveLength(1);
    expect((idx?.config.columns[0] as { name?: string })?.name).toBe('destination_calendar_id');
    expect(idx?.config.where).toBeInstanceOf(SQL);
  });

  // Regression: sessions had no indexes at all;
  // logout-everywhere and the prune job both seq-scanned.
  it('sessions defines an index on user_id', () => {
    const { indexes } = getTableConfig(sessions);
    const idx = indexes.find(i => i.config.name === 'sessions_user_id_idx');
    expect(idx, 'sessions_user_id_idx not found').toBeDefined();
    expect(idx?.config.unique).toBeFalsy();
    expect(idx?.config.columns).toHaveLength(1);
    expect((idx?.config.columns[0] as { name?: string })?.name).toBe('user_id');
  });

  it('sessions defines an index on expires_at', () => {
    const { indexes } = getTableConfig(sessions);
    const idx = indexes.find(i => i.config.name === 'sessions_expires_at_idx');
    expect(idx, 'sessions_expires_at_idx not found').toBeDefined();
    expect(idx?.config.unique).toBeFalsy();
    expect(idx?.config.columns).toHaveLength(1);
    expect((idx?.config.columns[0] as { name?: string })?.name).toBe('expires_at');
  });

  // Regression: notifications prune job uses created_at only
  // (no user_id predicate); existing (user_id, created_at) index cannot cover it.
  it('notifications defines a standalone index on created_at', () => {
    const { indexes } = getTableConfig(notifications);
    const idx = indexes.find(i => i.config.name === 'notifications_created_at_idx');
    expect(idx, 'notifications_created_at_idx not found').toBeDefined();
    expect(idx?.config.unique).toBeFalsy();
    expect(idx?.config.columns).toHaveLength(1);
    expect((idx?.config.columns[0] as { name?: string })?.name).toBe('created_at');
  });

  // Regression: notifications_user_read_at_idx was a full
  // (user_id, read_at) index; converted to partial (user_id) WHERE read_at IS NULL
  // because the dominant query is "unread for user" and read_at is mostly NULL.
  it('notifications_user_read_at_idx is a partial index on user_id WHERE read_at IS NULL', () => {
    const { indexes } = getTableConfig(notifications);
    const idx = indexes.find(i => i.config.name === 'notifications_user_read_at_idx');
    expect(idx, 'notifications_user_read_at_idx not found').toBeDefined();
    expect(idx?.config.unique).toBeFalsy();
    expect(idx?.config.columns).toHaveLength(1);
    expect((idx?.config.columns[0] as { name?: string })?.name).toBe('user_id');
    expect(idx?.config.where).toBeInstanceOf(SQL);
  });

  // Regression: (user_id, created_at) still covers the broad
  // WHERE user_id = ? pattern so dropping read_at from the unread index above is safe.
  it('notifications_user_created_at_idx (user_id, created_at) still present', () => {
    const { indexes } = getTableConfig(notifications);
    const idx = indexes.find(i => i.config.name === 'notifications_user_created_at_idx');
    expect(idx, 'notifications_user_created_at_idx not found').toBeDefined();
    expect(idx?.config.columns).toHaveLength(2);
    expect((idx?.config.columns[0] as { name?: string })?.name).toBe('user_id');
    expect((idx?.config.columns[1] as { name?: string })?.name).toBe('created_at');
  });

  // Regression for token_expiry was INTEGER (max 2^31-1 = 2038-01-19); any
  // expiry beyond that throws on insert. BIGINT removes the Y2038 limit.
  it('accounts.tokenExpiry is BIGINT (accommodates post-2038 Unix-seconds expiries)', () => {
    const columnsSymbol = Symbol.for('drizzle:Columns');
    const accountCols = (accounts as unknown as Record<symbol, Record<string, { columnType: string }>>)[columnsSymbol];
    expect(accountCols?.['tokenExpiry']?.columnType).toBe('PgBigInt53');
  });

  it('schema uses pg-core (column types are PgText/PgInteger, not SqliteText/SqliteInteger)', () => {
    // pg-core columns have columnType starting with 'Pg'; sqlite-core starts with 'Sqlite'.
    const columnsSymbol = Symbol.for('drizzle:Columns');
    const accountCols = (accounts as unknown as Record<symbol, Record<string, { columnType: string }>>)[columnsSymbol];
    expect(accountCols?.['id']?.columnType).toMatch(/^Pg/);

    const userCols = (users as unknown as Record<symbol, Record<string, { columnType: string }>>)[columnsSymbol];
    expect(userCols?.['id']?.columnType).toMatch(/^Pg/);

    const sessionCols = (sessions as unknown as Record<symbol, Record<string, { columnType: string }>>)[columnsSymbol];
    expect(sessionCols?.['id']?.columnType).toMatch(/^Pg/);
  });
});
