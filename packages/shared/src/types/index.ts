import type { Calendar, SyncMapping } from '../db/schema.js';

export { NOTIFICATION_DESCRIPTION_MAX_LEN, SYNC_MAPPING_NAME_MAX_LEN } from './api.js';

export type {
  CalendarResponse,
  CalendarsResponse,
  ReauthAccountRef,
  PatchMappingResponse,
  AccountResponse,
  MappingCalendar,
  SyncMappingResponse,
  MappingStatsResponse,
  SyncHistoryEntry,
  SyncHistoryResponse,
  SyncStatusResponse,
  NotificationResponse,
  NotificationsListResponse,
  UserResponse,
  ActivityEntry,
  ActivityResponse,
} from './api.js';

export interface TokensRefreshedCallback {
  (tokens: { accessToken: string; refreshToken: string; tokenExpiry: number }): void;
}

/** Normalized event representation (provider-agnostic). */
export interface CalendarEvent {
  id: string;
  summary: string | null;
  start: { dateTime: string } | { date: string };
  end: { dateTime: string } | { date: string };
  status: 'confirmed' | 'tentative' | 'cancelled';
  transparency: 'opaque' | 'transparent';
  /**
   * True if `extendedProperties.private.calcloak_managed === "true"`.
   * Pre-computed by the provider so the sync engine never inspects
   * raw extended properties directly.
   */
  isCalcloakManaged: boolean;
  /**
   * True if the event has a `recurrence` field (RRULE),
   * indicating it is the parent of a recurring series.
   */
  isRecurringParent: boolean;
  /** Set on instances of a recurring event; links back to the parent event. */
  recurringEventId?: string;
  /**
   * The source event ID embedded in the busy block's extended properties
   * (`calcloak_source_event_id`). Only populated for Calcloak-managed events.
   * Used for reconnect deduplication in initial sync.
   */
  sourceEventId?: string;
  // ---------------------------------------------------------------------------
  // Drift-detection fields — populated by listManagedEvents for Q1 revert logic.
  // Absent (undefined) on events returned by listEvents / listInstances where
  // the provider does not supply these fields.
  // ---------------------------------------------------------------------------
  /** Event description / body text. Non-null → drift (Busy template has none). */
  description?: string | null;
  /** Event location. Non-null → drift (Busy template has none). */
  location?: string | null;
  /** True when the event has one or more attendees. True → drift. */
  hasAttendees?: boolean;
  /** True when the event has a conferencing/meeting link. True → drift. */
  hasConferencing?: boolean;
  /** Provider colour id. Non-null → drift (Busy template uses calendar default). */
  colorId?: string | null;
  /** True when the event has non-default (custom) reminders. True → drift. */
  hasCustomReminders?: boolean;
  /** Microsoft-only categories list. Non-empty → drift. */
  msCategories?: string[];
}

export type BusyBlockType = 'default' | 'outOfOffice' | 'focusTime';

export interface CreateEventParams {
  calendarId: string;
  start: { dateTime: string } | { date: string };
  end: { dateTime: string } | { date: string };
  /** Source event ID to embed as `calcloak_source_event_id` extended property. */
  sourceEventId?: string;
  /** Google-only: eventType to set on the created busy block. */
  busyBlockType?: BusyBlockType;
}

export interface UpdateEventParams {
  calendarId: string;
  eventId: string;
  start: { dateTime: string } | { date: string };
  end: { dateTime: string } | { date: string };
  /** Whether the existing event (before this update) is all-day. */
  currentIsAllDay: boolean;
}

/**
 * Result of a list events request.
 *
 * During pagination, `nextSyncToken` is `null` on intermediate pages and only
 * present on the final page. Callers must persist `nextSyncToken` only after
 * consuming the last page (when `nextPageToken` is `null`).
 */
export interface ListEventsResult {
  events: CalendarEvent[];
  nextSyncToken: string | null;
  nextPageToken: string | null;
}

export interface CalendarInfo {
  externalId: string;
  name: string;
  accessRole: string | null;
  isWritable: boolean;
  calendarKind: string;
}

export interface CalendarProvider {
  /**
   * When true, listEvents drains all internal pagination pages itself and always
   * returns nextPageToken: null. The scheduler cannot partially stop via pageToken
   * and must use a date-chunk cursor instead (see runSubscribedSyncCycle MS path).
   * Absent/false for Google and any provider that supports external page cursors.
   */
  readonly pagesInternally?: boolean;

  /**
   * List all calendars accessible to the authenticated account.
   * Used by the calendar-refresh job to discover new calendars after initial connect.
   */
  listCalendars(): Promise<CalendarInfo[]>;

  /**
   * List events from a calendar.
   *
   * With `syncToken`: performs an incremental sync returning only events
   * changed since the token was issued. When `syncToken` is provided,
   * `singleEvents` must not be `true`.
   *
   * Without `syncToken`: performs a full/initial sync using `timeMin`,
   * `timeMax`, and `singleEvents` to scope the query.
   */
  listEvents(params: {
    calendarId: string;
    syncToken?: string;
    timeMin?: string;
    timeMax?: string;
    singleEvents?: boolean;
    pageToken?: string;
  }): Promise<ListEventsResult>;

  /** Expand instances of a recurring event within the given time window. */
  listInstances(params: {
    calendarId: string;
    recurringEventId: string;
    timeMin: string;
    timeMax: string;
  }): Promise<CalendarEvent[]>;

  /**
   * Create a busy block in the destination calendar.
   * Always sets `summary = "Busy"`, `transparency = "opaque"`,
   * and `extendedProperties.private.calcloak_managed = "true"`.
   *
   * @returns The created event's ID.
   */
  createBusyBlock(params: CreateEventParams): Promise<string>;

  /** Update an existing busy block's start and end times. */
  updateBusyBlock(params: UpdateEventParams): Promise<void>;

  /** Delete a busy block by event ID. */
  deleteBusyBlock(params: { calendarId: string; eventId: string }): Promise<void>;

  /** List all busy blocks created by Calcloak in a calendar (for cleanup). */
  listManagedEvents(params: { calendarId: string }): Promise<CalendarEvent[]>;

  /**
   * Cancel a provider-side webhook subscription.
   * - Google: stops the push channel identified by `externalSubscriptionId` (channelId) and `resourceId`.
   * - Microsoft: deletes the Graph subscription identified by `externalSubscriptionId`; `resourceId` is ignored.
   * 404 responses are treated as a no-op (subscription already gone).
   */
  unsubscribeWebhook(params: { externalSubscriptionId: string; resourceId: string | null }): Promise<void>;
}

export interface SyncResult {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  errors: number;
  /** Events reused via reconnect deduplication (not new creates). */
  reused: number;
  /**
   * Managed destination blocks that were recreated because they were
   * deleted by someone (Q1 restore-on-delete). Counts toward `created`
   * in sync history.
   */
  restored: number;
  /**
   * Managed destination blocks that were reverted because their content
   * drifted from the "Busy" template (Q1 revert-on-edit). Counts toward
   * `updated` in sync history.
   */
  reverted: number;
}

export interface SyncMappingWithCalendars extends SyncMapping {
  sourceCalendar: Calendar;
  destinationCalendar: Calendar;
}
