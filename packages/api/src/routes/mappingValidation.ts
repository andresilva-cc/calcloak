import { and, eq, isNull, ne } from 'drizzle-orm';

import type { getDb } from '@calcloak/shared/db';
import { accounts, calendars, syncMappings } from '@calcloak/shared/schema';

import { ErrorCode } from '../middleware/errorHandler.js';

type Db = ReturnType<typeof getDb>;

export interface CalendarRow {
  id: string;
  accountId: string;
  name: string;
  accessRole: string | null;
  isWritable: boolean | null;
  calendarKind: string | null;
  accountUserId: string;
  accountEmail: string;
  accountProvider: string;
}

type ValidationFailure = {
  ok: false;
  code: ErrorCode;
  message: string;
  status: number;
};

type ValidationSuccess = {
  ok: true;
  srcCal: CalendarRow;
  dstCal: CalendarRow;
};

export type ValidationResult = ValidationSuccess | ValidationFailure;

/**
 * Validates the calendar triple for a sync mapping (create or repoint).
 *
 * Checks:
 * - Source calendar exists, belongs to userId, not via soft-deleted account
 * - Destination calendar exists, belongs to userId, not via soft-deleted account
 * - src !== dst
 * - Source is not freeBusyReader
 * - Destination is writable
 * - Bidirectional requires source to also be writable
 * - No existing forward duplicate (excluding excludeMappingId when provided)
 * - No existing reverse duplicate (excluding excludeMappingId when provided)
 */
export async function validateMappingCalendars(
  db: Db,
  userId: string,
  params: {
    sourceCalendarId: string;
    destinationCalendarId: string;
    bidirectional: boolean;
    excludeMappingId?: string;
  },
): Promise<ValidationResult> {
  const { sourceCalendarId, destinationCalendarId, bidirectional, excludeMappingId } = params;

  // Validate source calendar exists and belongs to user (soft-deleted accounts excluded)
  const srcRows = await db
    .select({
      id: calendars.id,
      accountId: calendars.accountId,
      name: calendars.name,
      accessRole: calendars.accessRole,
      isWritable: calendars.isWritable,
      calendarKind: calendars.calendarKind,
      accountUserId: accounts.userId,
      accountEmail: accounts.email,
      accountProvider: accounts.provider,
    })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(calendars.id, sourceCalendarId), isNull(calendars.deletedAt), isNull(accounts.deletedAt)));

  const srcCal = srcRows[0];
  if (!srcCal) {
    return { ok: false, code: ErrorCode.NOT_FOUND, message: 'Source calendar not found', status: 404 };
  }
  if (srcCal.accountUserId !== userId) {
    return { ok: false, code: ErrorCode.FORBIDDEN, message: 'Access denied to source calendar', status: 403 };
  }

  // Validate destination calendar exists and belongs to user (soft-deleted accounts and calendars excluded)
  const dstRows = await db
    .select({
      id: calendars.id,
      accountId: calendars.accountId,
      name: calendars.name,
      accessRole: calendars.accessRole,
      isWritable: calendars.isWritable,
      calendarKind: calendars.calendarKind,
      accountUserId: accounts.userId,
      accountEmail: accounts.email,
      accountProvider: accounts.provider,
    })
    .from(calendars)
    .innerJoin(accounts, eq(calendars.accountId, accounts.id))
    .where(and(eq(calendars.id, destinationCalendarId), isNull(calendars.deletedAt), isNull(accounts.deletedAt)));

  const dstCal = dstRows[0];
  if (!dstCal) {
    return { ok: false, code: ErrorCode.NOT_FOUND, message: 'Destination calendar not found', status: 404 };
  }
  if (dstCal.accountUserId !== userId) {
    return { ok: false, code: ErrorCode.FORBIDDEN, message: 'Access denied to destination calendar', status: 403 };
  }

  // Source and destination must be different
  if (sourceCalendarId === destinationCalendarId) {
    return {
      ok: false,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Source and destination calendars must be different',
      status: 400,
    };
  }

  // Source calendar must grant at least event read access
  if (srcCal.accessRole === 'freeBusyReader') {
    return {
      ok: false,
      code: ErrorCode.SOURCE_CALENDAR_NO_EVENT_ACCESS,
      message: 'Source calendar only grants free/busy access. Event-level read access is required to sync.',
      status: 400,
    };
  }

  // Destination must be writable
  const dstWritable
    = dstCal.isWritable !== null && dstCal.isWritable !== undefined
      ? dstCal.isWritable
      : (dstCal.accessRole === 'owner' || dstCal.accessRole === 'writer');
  if (!dstWritable) {
    return {
      ok: false,
      code: ErrorCode.DESTINATION_CALENDAR_READ_ONLY,
      message: 'Destination calendar is read-only. Only calendars with owner or writer access can be used as destination.',
      status: 400,
    };
  }

  // Bidirectional sync requires both sides to be writable
  if (bidirectional) {
    const srcWritable
      = srcCal.isWritable !== null && srcCal.isWritable !== undefined
        ? srcCal.isWritable
        : (srcCal.accessRole === 'owner' || srcCal.accessRole === 'writer');
    if (!srcWritable) {
      return {
        ok: false,
        code: ErrorCode.BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS,
        message: 'Bidirectional sync requires both calendars to have write access.',
        status: 400,
      };
    }
  }

  // Check for forward duplicate (optionally excluding the mapping being repointed)
  const forwardConditions = [
    eq(syncMappings.sourceCalendarId, sourceCalendarId),
    eq(syncMappings.destinationCalendarId, destinationCalendarId),
    isNull(syncMappings.deletedAt),
  ];
  if (excludeMappingId) {
    forwardConditions.push(ne(syncMappings.id, excludeMappingId));
  }
  const existingRows = await db
    .select({ id: syncMappings.id })
    .from(syncMappings)
    .where(and(...forwardConditions));

  if (existingRows.length > 0) {
    return {
      ok: false,
      code: ErrorCode.CONFLICT,
      message: 'A sync mapping for this calendar pair already exists',
      status: 409,
    };
  }

  // Check for reverse-direction duplicate (optionally excluding the mapping being repointed)
  const reverseConditions = [
    eq(syncMappings.sourceCalendarId, destinationCalendarId),
    eq(syncMappings.destinationCalendarId, sourceCalendarId),
    isNull(syncMappings.deletedAt),
  ];
  if (excludeMappingId) {
    reverseConditions.push(ne(syncMappings.id, excludeMappingId));
  }
  const reverseRows = await db
    .select({ id: syncMappings.id, bidirectional: syncMappings.bidirectional })
    .from(syncMappings)
    .where(and(...reverseConditions));

  if (reverseRows.length > 0) {
    const reverseMapping = reverseRows[0];
    const message = reverseMapping?.bidirectional === true
      ? 'A bidirectional mapping already exists between these calendars that covers this direction.'
      : 'A mapping already exists in the opposite direction. Enable bidirectional sync on that mapping instead.';
    return { ok: false, code: ErrorCode.REVERSE_MAPPING_EXISTS, message, status: 409 };
  }

  return { ok: true, srcCal, dstCal };
}
