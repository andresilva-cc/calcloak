import { randomUUID } from 'node:crypto';

import { alias } from 'drizzle-orm/pg-core';
import { and, count, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { accounts, calendars, eventLinks, syncHistory, syncMappings } from '@calcloak/shared/schema';
import { shouldSubscribeWebhook } from '@calcloak/shared/calendarHelpers';
import { validateMappingCalendars } from './mappingValidation.js';
import type {
  ActivityEntry,
  ActivityResponse,
  MappingStatsResponse,
  PatchMappingResponse,
  SyncHistoryEntry,
  SyncHistoryResponse,
  SyncMappingResponse,
  SyncStatusResponse,
} from '@calcloak/shared/types';
import { SYNC_MAPPING_NAME_MAX_LEN } from '@calcloak/shared/types';

import { createRepository } from '@calcloak/engine/db/repository';
import {
  SUBSCRIBED_POLL_INTERVAL_MS,
  SYNC_POLL_INTERVAL_MS,
  enqueueCalendarSync,
  enqueueCleanupMapping,
  enqueueRepointMapping,
  enqueueResetMapping,
  enqueueWebhookSubscribe,
  getCleanupMappingQueue,
  getRepointMappingQueue,
  getResetMappingQueue,
  getSubscribedSyncQueue,
  getSyncQueue,
  getWebhookSubscribeQueue,
  getWindowRefreshQueue,
  scheduleUserSubscribedSync,
  scheduleUserSync,
  scheduleUserWindowRefresh,
  windowRefreshStaggerMs,
} from '@calcloak/engine/sync/queue';
import { isPollOnlySource } from '@calcloak/shared/calendarHelpers';
import { authMiddleware } from '../middleware/auth.js';
import { ErrorCode } from '../middleware/errorHandler.js';
import { requireActive } from '../middleware/requireActive.js';
import type { AppVariables as BaseAppVariables } from '../types.js';
import { logger } from '../lib/logger.js';
import { getRedis } from '@calcloak/shared/redis';
import { requireRedisUrl } from '../lib/redis.js';

type Db = ReturnType<typeof getDb>;
type AppVariables = BaseAppVariables & { user: { userId: string; role: string } };

const BUSY_BLOCK_TYPES = ['default', 'outOfOffice', 'focusTime'] as const;
type BusyBlockTypeValue = (typeof BUSY_BLOCK_TYPES)[number];
function coerceBusyBlockType(v: unknown): BusyBlockTypeValue {
  return BUSY_BLOCK_TYPES.includes(v as BusyBlockTypeValue) ? (v as BusyBlockTypeValue) : 'default';
}

export const syncMappingsRouter = new Hono<{ Variables: AppVariables }>();

// All /sync-mappings routes require authentication + active account
syncMappingsRouter.use('*', authMiddleware);
syncMappingsRouter.use('*', requireActive);

// GET /v1/sync-mappings — requires auth
syncMappingsRouter.get('/', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const srcCal = alias(calendars, 'src_cal');
  const dstCal = alias(calendars, 'dst_cal');
  const srcAcct = alias(accounts, 'src_acct');
  const dstAcct = alias(accounts, 'dst_acct');

  const rows = await db
    .select({
      id: syncMappings.id,
      name: syncMappings.name,
      bidirectional: syncMappings.bidirectional,
      createdAt: syncMappings.createdAt,
      pausedAt: syncMappings.pausedAt,
      pausedReason: syncMappings.pausedReason,
      busyBlockType: syncMappings.busyBlockType,
      srcId: srcCal.id,
      srcName: srcCal.name,
      srcAccountId: srcAcct.id,
      srcAccountEmail: srcAcct.email,
      srcProvider: srcAcct.provider,
      dstId: dstCal.id,
      dstName: dstCal.name,
      dstAccountId: dstAcct.id,
      dstAccountEmail: dstAcct.email,
      dstProvider: dstAcct.provider,
    })
    .from(syncMappings)
    .innerJoin(srcCal, eq(syncMappings.sourceCalendarId, srcCal.id))
    .innerJoin(dstCal, eq(syncMappings.destinationCalendarId, dstCal.id))
    .innerJoin(srcAcct, eq(srcCal.accountId, srcAcct.id))
    .innerJoin(dstAcct, eq(dstCal.accountId, dstAcct.id))
    .where(and(
      eq(srcAcct.userId, userId),
      isNull(syncMappings.deletedAt),
      isNull(srcAcct.deletedAt),
      isNull(dstAcct.deletedAt),
    ));

  const payload: SyncMappingResponse[] = await Promise.all(rows.map(async (r) => {
    const lastSyncRows = await db
      .select({ startedAt: syncHistory.startedAt })
      .from(syncHistory)
      .where(eq(syncHistory.syncMappingId, r.id))
      .orderBy(desc(syncHistory.startedAt))
      .limit(1);

    const lastSyncedAt = lastSyncRows[0]?.startedAt?.toISOString() ?? null;

    return {
      id: r.id,
      name: r.name ?? null,
      sourceCalendar: {
        id: r.srcId,
        name: r.srcName,
        accountId: r.srcAccountId,
        accountEmail: r.srcAccountEmail,
        provider: r.srcProvider,
      },
      destinationCalendar: {
        id: r.dstId,
        name: r.dstName,
        accountId: r.dstAccountId,
        accountEmail: r.dstAccountEmail,
        provider: r.dstProvider,
      },
      bidirectional: r.bidirectional,
      lastSyncedAt,
      createdAt: r.createdAt,
      pausedAt: r.pausedAt ?? null,
      pausedReason: (r.pausedReason as 'user' | 'safety_threshold' | 'permission_lost' | 'source_deleted' | null) ?? null,
      busyBlockType: coerceBusyBlockType(r.busyBlockType),
    };
  }));
  return c.json(payload);
});

// POST /v1/sync-mappings — requires auth
syncMappingsRouter.post('/', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const rawBody: unknown = await c.req.json();
  const body = rawBody as { sourceCalendarId?: unknown; destinationCalendarId?: unknown; bidirectional?: unknown; name?: unknown; busyBlockType?: unknown };
  const sourceCalendarId = typeof body.sourceCalendarId === 'string' ? body.sourceCalendarId : null;
  const destinationCalendarId = typeof body.destinationCalendarId === 'string' ? body.destinationCalendarId : null;
  const bidirectional = body.bidirectional === true;

  const VALID_BUSY_BLOCK_TYPES = ['default', 'outOfOffice', 'focusTime'] as const;
  type BusyBlockTypeLocal = typeof VALID_BUSY_BLOCK_TYPES[number];

  let busyBlockType: BusyBlockTypeLocal = 'default';
  if (body.busyBlockType !== undefined) {
    if (!VALID_BUSY_BLOCK_TYPES.includes(body.busyBlockType as BusyBlockTypeLocal)) {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'busyBlockType must be one of: default, outOfOffice, focusTime', status: 400 } },
        400,
      );
    }
    busyBlockType = body.busyBlockType as BusyBlockTypeLocal;
  }

  // Parse and validate optional name (max 100 chars; trim; empty → null)
  let mappingName: string | null = null;
  if (typeof body.name === 'string') {
    const trimmed = body.name.trim();
    if (trimmed.length > SYNC_MAPPING_NAME_MAX_LEN) {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: `Mapping name must be ${SYNC_MAPPING_NAME_MAX_LEN} characters or fewer`, status: 400 } },
        400,
      );
    }
    mappingName = trimmed.length > 0 ? trimmed : null;
  }

  if (!sourceCalendarId || !destinationCalendarId) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'sourceCalendarId and destinationCalendarId are required', status: 400 } },
      400,
    );
  }

  const validation = await validateMappingCalendars(db, userId, { sourceCalendarId, destinationCalendarId, bidirectional });
  if (!validation.ok) {
    return c.json(
      { error: { code: validation.code, message: validation.message, status: validation.status } },
      validation.status as never,
    );
  }
  const { srcCal, dstCal } = validation;

  // Insert mapping
  const now = new Date().toISOString();
  const mappingId = randomUUID();

  const insertedRows = await db
    .insert(syncMappings)
    .values({
      id: mappingId,
      name: mappingName,
      sourceCalendarId,
      destinationCalendarId,
      bidirectional,
      busyBlockType,
      createdAt: now,
    })
    .returning();

  const inserted = insertedRows[0];
  if (!inserted) {
    throw new Error('Failed to insert sync mapping');
  }

  // Clear stale syncToken so the engine performs a full initial scan for this mapping.
  const repo = createRepository(db);
  await repo.updateCalendarSyncToken(sourceCalendarId, null);

  // Enqueue BullMQ repeating jobs for this user
  const redisUrl = process.env['REDIS_URL'] ?? '';
  const queue = getSyncQueue(redisUrl);
  await scheduleUserSync(queue, userId, SYNC_POLL_INTERVAL_MS);

  const windowRefreshQueue = getWindowRefreshQueue(redisUrl);
  await scheduleUserWindowRefresh(windowRefreshQueue, userId, windowRefreshStaggerMs(userId));

  const webhookSubscribeQueue = getWebhookSubscribeQueue(redisUrl);
  if (shouldSubscribeWebhook({ isWritable: srcCal.isWritable, calendarKind: srcCal.calendarKind })) {
    try {
      await enqueueWebhookSubscribe(webhookSubscribeQueue, sourceCalendarId);
    }
    catch (enqueueErr) {
      logger.warn({ sourceCalendarId, err: enqueueErr }, 'Failed to enqueue webhook-subscribe job; renewal job will recover');
    }
  }
  else {
    logger.info({ sourceCalendarId, calendarKind: srcCal.calendarKind, isWritable: srcCal.isWritable }, 'Skipping webhook-subscribe: source calendar is read-only or public');
    // Q6: poll-only source — register the hourly subscribed-sync scheduler for this user
    if (isPollOnlySource({ isWritable: srcCal.isWritable, calendarKind: srcCal.calendarKind })) {
      const subscribedSyncQueue = getSubscribedSyncQueue(redisUrl);
      try {
        await scheduleUserSubscribedSync(subscribedSyncQueue, userId, SUBSCRIBED_POLL_INTERVAL_MS);
      }
      catch (schedErr) {
        logger.warn({ userId, err: schedErr }, 'Failed to schedule subscribed-sync; next boot rebuild will recover');
      }
    }
  }

  const postPayload: SyncMappingResponse = {
    id: inserted.id,
    name: inserted.name ?? null,
    pausedAt: null,
    pausedReason: null,
    sourceCalendar: {
      id: srcCal.id,
      name: srcCal.name,
      accountId: srcCal.accountId,
      accountEmail: srcCal.accountEmail,
      provider: srcCal.accountProvider,
    },
    destinationCalendar: {
      id: dstCal.id,
      name: dstCal.name,
      accountId: dstCal.accountId,
      accountEmail: dstCal.accountEmail,
      provider: dstCal.accountProvider,
    },
    bidirectional: inserted.bidirectional,
    lastSyncedAt: null,
    createdAt: inserted.createdAt,
    busyBlockType: coerceBusyBlockType(inserted.busyBlockType),
  };
  return c.json(postPayload, 201);
});

// PATCH /v1/sync-mappings/:id — rename a mapping (M.16)
syncMappingsRouter.patch('/:id', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  const rawBody: unknown = await c.req.json();
  const body = rawBody as { name?: unknown; busyBlockType?: unknown };

  if (!('name' in body) && !('busyBlockType' in body)) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'name or busyBlockType is required', status: 400 } },
      400,
    );
  }

  let newName: string | null | undefined;
  if ('name' in body) {
    if (typeof body.name === 'string') {
      const trimmed = body.name.trim();
      if (trimmed.length > SYNC_MAPPING_NAME_MAX_LEN) {
        return c.json(
          { error: { code: ErrorCode.VALIDATION_ERROR, message: `Mapping name must be ${SYNC_MAPPING_NAME_MAX_LEN} characters or fewer`, status: 400 } },
          400,
        );
      }
      newName = trimmed.length > 0 ? trimmed : null;
    }
    else if (body.name !== null) {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'name must be a string or null', status: 400 } },
        400,
      );
    }
    else {
      newName = null;
    }
  }

  const VALID_BUSY_BLOCK_TYPES_PATCH = ['default', 'outOfOffice', 'focusTime'] as const;
  type PatchBusyBlockType = typeof VALID_BUSY_BLOCK_TYPES_PATCH[number];

  let newBusyBlockType: PatchBusyBlockType | undefined;
  if ('busyBlockType' in body) {
    if (!VALID_BUSY_BLOCK_TYPES_PATCH.includes(body.busyBlockType as PatchBusyBlockType)) {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'busyBlockType must be one of: default, outOfOffice, focusTime', status: 400 } },
        400,
      );
    }
    newBusyBlockType = body.busyBlockType as PatchBusyBlockType;
  }

  // Verify ownership
  const ownerRows = await db
    .select({ id: syncMappings.id, accountUserId: accounts.userId })
    .from(syncMappings)
    .innerJoin(calendars, eq(syncMappings.sourceCalendarId, calendars.id))
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(syncMappings.id, mappingId), isNull(syncMappings.deletedAt)));

  const owner = ownerRows[0];
  if (!owner || owner.accountUserId !== userId) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  // Build the set object with only provided fields
  const setValues: { name?: string | null; busyBlockType?: PatchBusyBlockType } = {};
  if (newName !== undefined) {
    setValues.name = newName;
  }
  // Note: changing busyBlockType does not rewrite existing busy blocks; it only affects new ones.
  if (newBusyBlockType !== undefined) {
    setValues.busyBlockType = newBusyBlockType;
  }

  await db
    .update(syncMappings)
    .set(setValues)
    .where(and(eq(syncMappings.id, mappingId), isNull(syncMappings.deletedAt)));

  const patchResponse: PatchMappingResponse = {
    id: mappingId,
    name: newName !== undefined ? newName : null,
    ...(newBusyBlockType !== undefined ? { busyBlockType: newBusyBlockType } : {}),
  };
  return c.json(patchResponse, 200);
});

/**
 * Atomically soft-deletes a single mapping owned by userId and enqueues cleanup.
 * Returns true when deleted, false when the mapping was not found / not owned / already deleted.
 */
async function softDeleteAndEnqueueCleanup(db: Db, mappingId: string, userId: string): Promise<boolean> {
  const ownerCalendarsSubquery = db
    .select({ id: calendars.id })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(eq(accounts.userId, userId));

  const updated = await db
    .update(syncMappings)
    .set({ deletedAt: new Date().toISOString() })
    .where(and(
      eq(syncMappings.id, mappingId),
      isNull(syncMappings.deletedAt),
      inArray(syncMappings.sourceCalendarId, ownerCalendarsSubquery),
    ))
    .returning({ id: syncMappings.id });

  if (updated.length === 0) {
    return false;
  }

  const redisUrl = process.env['REDIS_URL'] ?? '';
  const queue = getCleanupMappingQueue(redisUrl);
  try {
    await enqueueCleanupMapping(queue, mappingId, userId);
  }
  catch (err) {
    logger.warn({ err, mappingId }, 'cleanup enqueue failed after soft-delete; gap-fill will recover');
  }
  return true;
}

// POST /v1/sync-mappings/bulk-cleanup — requires auth
// NOTE: must stay registered BEFORE /:id/cleanup — static segment beats dynamic param in Hono.
syncMappingsRouter.post('/bulk-cleanup', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const rawBody: unknown = await c.req.json();
  const body = rawBody as { ids?: unknown };

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'ids must be a non-empty array', status: 400 } },
      400,
    );
  }

  const BULK_DELETE_MAX = 100;
  if (body.ids.length > BULK_DELETE_MAX) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: `ids array must not exceed ${BULK_DELETE_MAX} items`, status: 400 } },
      400,
    );
  }

  if (!(body.ids as unknown[]).every(id => typeof id === 'string')) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'all ids must be strings', status: 400 } },
      400,
    );
  }

  // Dedupe: eliminates DB-query amplification and prevents a duplicate id landing
  // in both `deleted` and `skipped` if the first call soft-deletes it.
  const ids = [...new Set(body.ids as string[])];
  const deleted: string[] = [];
  const skipped: string[] = [];

  for (const mappingId of ids) {
    const wasDeleted = await softDeleteAndEnqueueCleanup(db, mappingId, userId);
    if (wasDeleted) {
      deleted.push(mappingId);
    }
    else {
      skipped.push(mappingId);
    }
  }

  return c.json({ deleted, skipped }, 200);
});

// POST /v1/sync-mappings/:id/cleanup — requires auth
syncMappingsRouter.post('/:id/cleanup', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  const wasDeleted = await softDeleteAndEnqueueCleanup(db, mappingId, userId);
  if (!wasDeleted) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  return c.json({ message: 'Cleanup started. Busy blocks will be removed shortly.' }, 202);
});

// POST /v1/sync-mappings/:id/reset — requires auth
syncMappingsRouter.post('/:id/reset', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  // Fetch mapping scoped by ownership — returns nothing for missing, deleted, or not-owned rows.
  // Mirror of /pause and /unpause: uniform 404 for all three cases (no enumeration via 403).
  const ownerRows = await db
    .select({ id: syncMappings.id, accountUserId: accounts.userId })
    .from(syncMappings)
    .innerJoin(calendars, eq(syncMappings.sourceCalendarId, calendars.id))
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(syncMappings.id, mappingId), isNull(syncMappings.deletedAt)));

  const owner = ownerRows[0];
  if (!owner || owner.accountUserId !== userId) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  const redisUrl = process.env['REDIS_URL'] ?? '';
  const queue = getResetMappingQueue(redisUrl);
  await enqueueResetMapping(queue, mappingId, userId);

  return c.json({ message: 'Reset started. Busy blocks will be rebuilt shortly.' }, 202);
});

// POST /v1/sync-mappings/:id/repoint — requires auth
syncMappingsRouter.post('/:id/repoint', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  // Ownership check: fetch mapping with old source/dest/bidi and pause state
  const ownerRows = await db
    .select({
      id: syncMappings.id,
      accountUserId: accounts.userId,
      sourceCalendarId: syncMappings.sourceCalendarId,
      destinationCalendarId: syncMappings.destinationCalendarId,
      bidirectional: syncMappings.bidirectional,
      pausedReason: syncMappings.pausedReason,
    })
    .from(syncMappings)
    .innerJoin(calendars, eq(syncMappings.sourceCalendarId, calendars.id))
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(syncMappings.id, mappingId), isNull(syncMappings.deletedAt)));

  const owner = ownerRows[0];
  if (!owner || owner.accountUserId !== userId) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  // Reject repoint if the mapping is paused for a safety/permission reason that the user must
  // resolve first. Distinct code from CONFLICT (used below for the duplicate-calendar-pair
  // case, which also returns 409) so clients can tell the two causes apart and show an
  // accurate message for each — see MAPPING_PAUSED in errorHandler.ts.
  if (owner.pausedReason === 'safety_threshold' || owner.pausedReason === 'permission_lost') {
    return c.json(
      { error: { code: ErrorCode.MAPPING_PAUSED, message: 'Resolve the paused state before re-pointing this mapping', status: 409 } },
      409,
    );
  }

  const rawBody: unknown = await c.req.json();
  const body = rawBody as { sourceCalendarId?: unknown; destinationCalendarId?: unknown; bidirectional?: unknown };
  const newSourceCalendarId = typeof body.sourceCalendarId === 'string' ? body.sourceCalendarId : null;
  const newDestinationCalendarId = typeof body.destinationCalendarId === 'string' ? body.destinationCalendarId : null;
  const newBidirectional = body.bidirectional === true;

  if (!newSourceCalendarId || !newDestinationCalendarId) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'sourceCalendarId and destinationCalendarId are required', status: 400 } },
      400,
    );
  }

  // No-op: if the triple is unchanged, skip the enqueue
  if (
    newSourceCalendarId === owner.sourceCalendarId
    && newDestinationCalendarId === owner.destinationCalendarId
    && newBidirectional === owner.bidirectional
  ) {
    return c.json({ message: 'Mapping triple is unchanged; no repoint needed.' }, 200);
  }

  // Validate new calendar triple (excludes this mapping from duplicate checks)
  const validation = await validateMappingCalendars(db, userId, {
    sourceCalendarId: newSourceCalendarId,
    destinationCalendarId: newDestinationCalendarId,
    bidirectional: newBidirectional,
    excludeMappingId: mappingId,
  });
  if (!validation.ok) {
    return c.json(
      { error: { code: validation.code, message: validation.message, status: validation.status } },
      validation.status as never,
    );
  }

  // Pause the mapping so the sync engine skips it while the repoint job runs.
  const repo = createRepository(db);
  await repo.pauseSyncMapping(mappingId, 'user');

  // Enqueue the repoint job (worker does teardown + row-flip + token clears atomically).
  // On enqueue failure: revert the pause so the mapping is not left permanently paused.
  const redisUrl = process.env['REDIS_URL'] ?? '';
  const queue = getRepointMappingQueue(redisUrl);
  try {
    await enqueueRepointMapping(queue, {
      syncMappingId: mappingId,
      userId,
      oldSourceCalendarId: owner.sourceCalendarId,
      oldDestinationCalendarId: owner.destinationCalendarId,
      oldBidirectional: owner.bidirectional,
      newSourceCalendarId,
      newDestinationCalendarId,
      newBidirectional,
    });
  }
  catch (enqueueErr) {
    logger.error({ mappingId, err: enqueueErr }, 'Failed to enqueue repoint job; reverting pause');
    try {
      await repo.unpauseSyncMapping(mappingId);
    }
    catch (unPauseErr) {
      logger.error({ mappingId, err: unPauseErr }, 'Failed to revert pause after enqueue failure; mapping may be stuck paused');
    }
    return c.json(
      { error: { code: ErrorCode.SERVICE_UNAVAILABLE, message: 'Service temporarily unavailable; please try again', status: 503 } },
      503,
    );
  }

  return c.json({ message: 'Repoint started. Mapping will be updated shortly.' }, 202);
});

// POST /v1/sync-mappings/:id/pause — requires auth
syncMappingsRouter.post('/:id/pause', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  // Fetch mapping to check ownership and current pause state in one query
  const ownerRows = await db
    .select({ id: syncMappings.id, pausedAt: syncMappings.pausedAt, accountUserId: accounts.userId })
    .from(syncMappings)
    .innerJoin(calendars, eq(syncMappings.sourceCalendarId, calendars.id))
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(syncMappings.id, mappingId), isNull(syncMappings.deletedAt)));

  const owner = ownerRows[0];
  if (!owner || owner.accountUserId !== userId) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  // Idempotent: already paused → 200 no-op
  if (owner.pausedAt !== null) {
    return c.json({ message: 'Mapping is already paused.' }, 200);
  }

  const repo = createRepository(db);
  await repo.pauseSyncMapping(mappingId);
  logger.info({ userId, mappingId }, 'Sync mapping paused');

  return c.json({ message: 'Mapping paused.' }, 200);
});

// POST /v1/sync-mappings/:id/unpause — requires auth
syncMappingsRouter.post('/:id/unpause', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  // Fetch mapping to check ownership and current pause state in one query
  const ownerRows = await db
    .select({ id: syncMappings.id, pausedAt: syncMappings.pausedAt, accountUserId: accounts.userId })
    .from(syncMappings)
    .innerJoin(calendars, eq(syncMappings.sourceCalendarId, calendars.id))
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(syncMappings.id, mappingId), isNull(syncMappings.deletedAt)));

  const owner = ownerRows[0];
  if (!owner || owner.accountUserId !== userId) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  // Idempotent: already active → 200 no-op
  if (owner.pausedAt === null) {
    return c.json({ message: 'Mapping is already active.' }, 200);
  }

  const repo = createRepository(db);
  await repo.unpauseSyncMapping(mappingId);
  logger.info({ userId, mappingId }, 'Sync mapping unpaused');

  // Enqueue an immediate sync — best-effort; next poll cycle will pick it up if Redis is down.
  const redisUrl = process.env['REDIS_URL'] ?? '';
  const queue = getSyncQueue(redisUrl);
  try {
    await enqueueCalendarSync(queue, userId, { trigger: 'manual', priority: 1, requestId: c.get('requestId') });
  }
  catch (enqueueErr) {
    logger.warn({ userId, mappingId, err: enqueueErr }, 'Failed to enqueue sync after unpause; next poll will pick it up');
  }

  return c.json({ message: 'Mapping unpaused. Sync will run shortly.' }, 200);
});

async function verifyMappingOwner(
  db: Db,
  mappingId: string,
  userId: string,
): Promise<boolean> {
  const ownerRows = await db
    .select({ id: syncMappings.id, accountUserId: accounts.userId })
    .from(syncMappings)
    .innerJoin(calendars, eq(syncMappings.sourceCalendarId, calendars.id))
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(syncMappings.id, mappingId), isNull(syncMappings.deletedAt)));

  const owner = ownerRows[0];
  return !!owner && owner.accountUserId === userId;
}

// GET /v1/sync-mappings/:id/history — requires auth
syncMappingsRouter.get('/:id/history', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  // Verify ownership
  if (!(await verifyMappingOwner(db, mappingId, userId))) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  const limitRaw = parseInt(c.req.query('limit') ?? '50', 10);
  const limit = Number.isNaN(limitRaw) || limitRaw < 1 ? 50 : Math.min(limitRaw, 200);
  const offsetRaw = parseInt(c.req.query('offset') ?? '0', 10);
  const offset = Math.min(Number.isNaN(offsetRaw) || offsetRaw < 0 ? 0 : offsetRaw, 100_000);

  // Fetch limit+1 rows to determine hasMore without a COUNT query
  const rawEntries = await db
    .select({
      id: syncHistory.id,
      direction: syncHistory.direction,
      trigger: syncHistory.trigger,
      eventsProcessed: syncHistory.eventsProcessed,
      eventsCreated: syncHistory.eventsCreated,
      eventsUpdated: syncHistory.eventsUpdated,
      eventsDeleted: syncHistory.eventsDeleted,
      outcome: syncHistory.outcome,
      errorSummary: syncHistory.errorSummary,
      startedAt: syncHistory.startedAt,
      completedAt: syncHistory.completedAt,
    })
    .from(syncHistory)
    .where(eq(syncHistory.syncMappingId, mappingId))
    .orderBy(desc(syncHistory.startedAt))
    .limit(limit + 1)
    .offset(offset);

  const hasMore = rawEntries.length > limit;
  const entries = hasMore ? rawEntries.slice(0, limit) : rawEntries;

  const historyPayload: SyncHistoryResponse = {
    history: entries.map(e => ({
      id: e.id,
      direction: e.direction as 'forward' | 'reverse',
      trigger: e.trigger as 'webhook' | 'poll' | 'manual' | 'scheduled',
      eventsProcessed: e.eventsProcessed,
      eventsCreated: e.eventsCreated,
      eventsUpdated: e.eventsUpdated,
      eventsDeleted: e.eventsDeleted,
      outcome: e.outcome as SyncHistoryEntry['outcome'],
      errorSummary: e.errorSummary ?? null,
      startedAt: e.startedAt.toISOString(),
      completedAt: e.completedAt.toISOString(),
      durationMs: e.completedAt.getTime() - e.startedAt.getTime(),
    })),
    hasMore,
    offset,
  };
  return c.json(historyPayload);
});

// GET /v1/sync-mappings/:id/stats — requires auth
syncMappingsRouter.get('/:id/stats', async (c) => {
  const { userId } = c.get('user');
  const mappingId = c.req.param('id');
  const db = c.get('db');

  // Verify ownership
  if (!(await verifyMappingOwner(db, mappingId, userId))) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: 'Sync mapping not found', status: 404 } },
      404,
    );
  }

  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  // Aggregate counts for 7-day window
  const aggRows = await db
    .select({
      totalRuns: count(),
      successfulRuns: sql<number>`sum(case when ${syncHistory.outcome} = 'success' then 1 else 0 end)`,
    })
    .from(syncHistory)
    .where(and(
      eq(syncHistory.syncMappingId, mappingId),
      gte(syncHistory.startedAt, sevenDaysAgo),
    ));

  const agg = aggRows[0];
  const totalRuns = Number(agg?.totalRuns ?? 0);
  const successfulRuns = Number(agg?.successfulRuns ?? 0);
  const failedRuns = totalRuns - successfulRuns;
  const successRate
    = totalRuns === 0
      ? null
      : Math.round((successfulRuns / totalRuns) * 1000) / 10;

  // Most recent sync (regardless of 7-day window)
  const lastSyncRows = await db
    .select({ startedAt: syncHistory.startedAt })
    .from(syncHistory)
    .where(eq(syncHistory.syncMappingId, mappingId))
    .orderBy(desc(syncHistory.startedAt))
    .limit(1);

  const lastSyncAtRaw = lastSyncRows[0]?.startedAt ?? null;
  const lastSyncAt = lastSyncAtRaw ? lastSyncAtRaw.toISOString() : null;

  const statsPayload: MappingStatsResponse = {
    totalRuns,
    successfulRuns,
    failedRuns,
    successRate,
    lastSyncAt,
  };
  return c.json(statsPayload);
});

// ─── Sync status / trigger routes ─────────────────────────────────────────

export const syncRouter = new Hono<{ Variables: AppVariables }>();

// All /sync routes require authentication + active account
syncRouter.use('*', authMiddleware);
syncRouter.use('*', requireActive);

// GET /v1/sync/status — requires auth
syncRouter.get('/status', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  // Single query: calendars + accounts for this user (live accounts only)
  const calRows = await db
    .select({
      lastSyncedAt: calendars.lastSyncedAt,
      accountStatus: accounts.status,
      accountEmail: accounts.email,
    })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(accounts.userId, userId), isNull(accounts.deletedAt)));

  // Derive lastRunAt: most recent last_synced_at across all calendars
  let lastRunAt: string | null = null;
  for (const row of calRows) {
    if (row.lastSyncedAt) {
      if (!lastRunAt || row.lastSyncedAt > lastRunAt) {
        lastRunAt = row.lastSyncedAt;
      }
    }
  }

  // Accounts needing reauth (deduplicated by email)
  const reauthEmails = new Set<string>();
  for (const row of calRows) {
    if (row.accountStatus === 'needs_reauth' && row.accountEmail) {
      reauthEmails.add(row.accountEmail);
    }
  }

  // Count event links for this user's mappings (live accounts only)
  const userCalendarsSubquery = db
    .select({ id: calendars.id })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(accounts.userId, userId), isNull(accounts.deletedAt)));

  const userMappingsSubquery = db
    .select({ id: syncMappings.id })
    .from(syncMappings)
    .where(
      and(
        isNull(syncMappings.deletedAt),
        or(
          inArray(syncMappings.sourceCalendarId, userCalendarsSubquery),
          inArray(syncMappings.destinationCalendarId, userCalendarsSubquery),
        ),
      ),
    );

  const linkRows = await db
    .select({ id: eventLinks.id })
    .from(eventLinks)
    .where(inArray(eventLinks.syncMappingId, userMappingsSubquery));

  const syncStatusPayload: SyncStatusResponse = {
    lastRunAt,
    totalEventLinksCount: linkRows.length,
    accountsNeedingReauth: [...reauthEmails],
  };
  return c.json(syncStatusPayload);
});

// GET /v1/sync/activity — requires auth
syncRouter.get('/activity', async (c) => {
  const { userId } = c.get('user');
  const db = c.get('db');

  const limitRaw = parseInt(c.req.query('limit') ?? '50', 10);
  const limit = Number.isNaN(limitRaw) || limitRaw < 1 ? 50 : Math.min(limitRaw, 200);
  const offsetRaw = parseInt(c.req.query('offset') ?? '0', 10);
  const offset = Math.min(Number.isNaN(offsetRaw) || offsetRaw < 0 ? 0 : offsetRaw, 100_000);

  const srcCal = alias(calendars, 'src_cal');
  const dstCal = alias(calendars, 'dst_cal');
  const srcAcct = alias(accounts, 'src_acct');

  // Subquery: mapping IDs that belong to this user (non-deleted)
  const userMappingsSubquery = db
    .select({ id: syncMappings.id })
    .from(syncMappings)
    .innerJoin(srcCal, eq(syncMappings.sourceCalendarId, srcCal.id))
    .innerJoin(srcAcct, eq(srcCal.accountId, srcAcct.id))
    .where(and(
      eq(srcAcct.userId, userId),
      isNull(syncMappings.deletedAt),
      isNull(srcAcct.deletedAt),
    ));

  // Total count across all user's mappings
  const countRows = await db
    .select({ count: count() })
    .from(syncHistory)
    .where(inArray(syncHistory.syncMappingId, userMappingsSubquery));

  const total = Number(countRows[0]?.count ?? 0);

  // Fetch history entries joined with calendar names
  const entries = await db
    .select({
      id: syncHistory.id,
      syncMappingId: syncHistory.syncMappingId,
      direction: syncHistory.direction,
      trigger: syncHistory.trigger,
      eventsProcessed: syncHistory.eventsProcessed,
      eventsCreated: syncHistory.eventsCreated,
      eventsUpdated: syncHistory.eventsUpdated,
      eventsDeleted: syncHistory.eventsDeleted,
      outcome: syncHistory.outcome,
      errorSummary: syncHistory.errorSummary,
      startedAt: syncHistory.startedAt,
      completedAt: syncHistory.completedAt,
      srcName: srcCal.name,
      dstName: dstCal.name,
    })
    .from(syncHistory)
    .innerJoin(syncMappings, eq(syncHistory.syncMappingId, syncMappings.id))
    .innerJoin(srcCal, eq(syncMappings.sourceCalendarId, srcCal.id))
    .innerJoin(dstCal, eq(syncMappings.destinationCalendarId, dstCal.id))
    .innerJoin(srcAcct, eq(srcCal.accountId, srcAcct.id))
    .where(and(
      eq(srcAcct.userId, userId),
      isNull(syncMappings.deletedAt),
      isNull(srcAcct.deletedAt),
    ))
    .orderBy(desc(syncHistory.startedAt))
    .limit(limit)
    .offset(offset);

  const activityPayload: ActivityResponse = {
    activity: entries.map(e => ({
      id: e.id,
      mappingId: e.syncMappingId,
      sourceName: e.srcName,
      destName: e.dstName,
      direction: e.direction as 'forward' | 'reverse',
      trigger: e.trigger as 'webhook' | 'poll' | 'manual' | 'scheduled' | 'window_refresh',
      eventsProcessed: e.eventsProcessed,
      eventsCreated: e.eventsCreated,
      eventsUpdated: e.eventsUpdated,
      eventsDeleted: e.eventsDeleted,
      outcome: e.outcome as ActivityEntry['outcome'],
      errorSummary: e.errorSummary ?? null,
      startedAt: e.startedAt.toISOString(),
      completedAt: e.completedAt.toISOString(),
      durationMs: e.completedAt.getTime() - e.startedAt.getTime(),
    } satisfies ActivityEntry)),
    total,
  };
  return c.json(activityPayload);
});

// POST /v1/sync/trigger — requires auth, rate-limited to 1/min per user
syncRouter.post('/trigger', async (c) => {
  const { userId } = c.get('user');

  const redis = getRedis(requireRedisUrl());
  const rateLimitKey = `ratelimit:trigger:${userId}`;
  const result = await redis.set(rateLimitKey, '1', 'EX', 60, 'NX');
  if (result === null) {
    return c.json(
      { error: { code: ErrorCode.RATE_LIMITED, message: 'Sync trigger is rate-limited to once per minute', status: 429 } },
      429,
    );
  }

  const queue = getSyncQueue(process.env['REDIS_URL'] ?? '');
  await enqueueCalendarSync(queue, userId, { trigger: 'manual', priority: 1, requestId: c.get('requestId') });

  return c.body(null, 202);
});
