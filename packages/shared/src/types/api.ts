/** Maximum length for a notification description, enforced at every write path. */
export const NOTIFICATION_DESCRIPTION_MAX_LEN = 500;

/** Maximum length for a sync mapping name, enforced at every write path. */
export const SYNC_MAPPING_NAME_MAX_LEN = 100;

/** Calendar as returned by GET /v1/calendars. */
export interface CalendarResponse {
  id: string;
  accountId: string;
  externalId: string;
  name: string;
  accessRole: string | null;
  isWritable: boolean | null;
  calendarKind: string | null;
  provider: string;
  accountEmail: string;
}

/** Account stub included in GET /v1/calendars when an account needs reauth. */
export interface ReauthAccountRef {
  id: string;
  provider: string;
}

/** Response body from GET /v1/calendars. */
export interface CalendarsResponse {
  calendars: CalendarResponse[];
  reauthAccounts: ReauthAccountRef[];
}

/** Response body from PATCH /v1/sync-mappings/:id. */
export interface PatchMappingResponse {
  id: string;
  name: string | null;
  busyBlockType?: 'default' | 'outOfOffice' | 'focusTime';
}

/** Account as returned by GET /v1/accounts. */
export interface AccountResponse {
  id: string;
  provider: string;
  email: string;
  status: string;
  createdAt: string;
  calendarCount: number;
}

/** Embedded calendar reference inside a sync mapping. */
export interface MappingCalendar {
  id: string;
  name: string;
  accountEmail: string;
  provider: string;
  /** Owning account id — used to precisely target the reconnect identity guard. */
  accountId: string;
}

/** Sync mapping as returned by GET /v1/sync-mappings. */
export interface SyncMappingResponse {
  id: string;
  name: string | null;
  sourceCalendar: MappingCalendar;
  destinationCalendar: MappingCalendar;
  bidirectional: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
  pausedAt: string | null;
  /** Why the mapping was paused. Null when active or when reason is unknown (pre-migration rows). */
  pausedReason: 'user' | 'safety_threshold' | 'permission_lost' | 'source_deleted' | null;
  /** Type of Google Calendar event to create for busy blocks. Default: 'default'. */
  busyBlockType: 'default' | 'outOfOffice' | 'focusTime';
}

/** Stats for a single mapping: GET /v1/sync-mappings/:id/stats. */
export interface MappingStatsResponse {
  totalRuns: number;
  successfulRuns: number;
  failedRuns: number;
  successRate: number | null;
  lastSyncAt: string | null;
}

/** Single entry from GET /v1/sync-mappings/:id/history. */
export interface SyncHistoryEntry {
  id: string;
  direction: 'forward' | 'reverse';
  trigger: 'webhook' | 'poll' | 'manual' | 'scheduled' | 'window_refresh';
  eventsProcessed: number;
  eventsCreated: number;
  eventsUpdated: number;
  eventsDeleted: number;
  outcome: 'success' | 'failed';
  errorSummary: string | null;
  startedAt: string;
  completedAt: string;
  durationMs: number;
}

/** Response body from GET /v1/sync-mappings/:id/history. */
export interface SyncHistoryResponse {
  history: SyncHistoryEntry[];
  hasMore: boolean;
  offset: number;
}

/** Response body from GET /v1/sync/status. */
export interface SyncStatusResponse {
  lastRunAt: string | null;
  totalEventLinksCount: number;
  accountsNeedingReauth: string[];
}

/** Single notification item. */
export interface NotificationResponse {
  id: string;
  severity: 'error' | 'warning' | 'info';
  title: string;
  description: string;
  actionLabel: string | null;
  actionUrl: string | null;
  params: Record<string, string> | null;
  readAt: string | null;
  createdAt: string;
}

/** Response body from GET /v1/notifications. */
export interface NotificationsListResponse {
  notifications: NotificationResponse[];
  unreadCount: number;
  hasMore: boolean;
  offset: number;
}

/** User profile as returned by GET /v1/users/me. */
export interface UserResponse {
  id: string;
  email: string;
  displayName: string | null;
  locale: string | null;
  role: string;
  status: string;
  emailVerified: boolean;
  createdAt: string;
}

/**
 * Single entry from GET /v1/sync/activity — extends SyncHistoryEntry with
 * mapping context so the frontend can render without per-mapping correlation.
 */
export interface ActivityEntry extends SyncHistoryEntry {
  mappingId: string;
  sourceName: string;
  destName: string;
}

/** Response body from GET /v1/sync/activity. */
export interface ActivityResponse {
  activity: ActivityEntry[];
  total: number;
}
