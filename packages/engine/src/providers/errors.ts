/**
 * Thrown in two places:
 *  1. listEvents — source calendar returns HTTP 404. Propagates to scheduler strike logic,
 *     which soft-deletes the calendar and pauses the mapping('source_deleted').
 *  2. updateBusyBlock — destination event no longer exists (HTTP 404). The engine catches
 *     this and recreates the block; it never escapes to the scheduler.
 *
 * resourceId carries the id that triggered the 404 (calendar id or event id).
 * The scheduler uses it to identify WHICH calendar failed (important for bidirectional mappings
 * where the reverse direction's source is the destinationCalendar).
 */
export class NotFoundError extends Error {
  readonly resourceId: string;

  constructor(resourceId: string) {
    super(`Not found: ${resourceId}`);
    this.name = 'NotFoundError';
    this.resourceId = resourceId;
  }
}

/**
 * Thrown by listEvents when the source calendar returns HTTP 403 for a genuine permission
 * reason (permission revoked / unshared / insufficientPermissions).
 * NOT thrown for quota/rate-limit 403s (those propagate as raw GaxiosError).
 * NOT thrown from destination paths (updateBusyBlock, createBusyBlock, deleteBusyBlock).
 *
 * resourceId carries the calendar id that returned the 403.
 * The scheduler uses it to identify the failing calendar (for bidirectional attribution).
 * Strike counter → pause(permission_lost); no soft-delete.
 */
export class PermissionError extends Error {
  readonly resourceId: string;

  constructor(calendarId: string) {
    super(`Permission denied for calendar: ${calendarId}`);
    this.name = 'PermissionError';
    this.resourceId = calendarId;
  }
}

export class SyncTokenExpiredError extends Error {
  constructor(calendarId: string) {
    super(`Sync token expired for calendar: ${calendarId}`);
    this.name = 'SyncTokenExpiredError';
  }
}

/** Structured error thrown when the Microsoft access token is invalid/expired. */
export class TokenExpiredError extends Error {
  readonly status = 401;

  constructor() {
    super('Microsoft access token expired or invalid');
    this.name = 'TokenExpiredError';
  }
}

export class EventTypeChangedError extends Error {
  constructor(eventId: string) {
    super(`Event type changed (all-day <-> timed) for event: ${eventId}`);
    this.name = 'EventTypeChangedError';
  }
}

/**
 * Thrown by runDirectionalSync ONLY on the delta path (syncToken !== null) when
 * listEvents fails with a retryable provider error (5xx / network). Carries the
 * delta source calendar id and direction so the scheduler can increment the
 * per-calendar delta-failure counter and self-heal the deltaLink at threshold.
 *
 * NOT thrown for: 410 (SyncTokenExpiredError), 404 (NotFoundError), 403
 * (PermissionError), 429 (rate_limited), auth errors — those have their own handlers.
 */
export class DeltaSyncFailedError extends Error {
  readonly calendarId: string;
  readonly direction: 'forward' | 'reverse';
  override readonly cause: unknown;

  constructor(calendarId: string, direction: 'forward' | 'reverse', cause: unknown) {
    super(`Delta sync failed for calendar ${calendarId} (${direction})`);
    this.name = 'DeltaSyncFailedError';
    this.calendarId = calendarId;
    this.direction = direction;
    this.cause = cause;
  }
}
