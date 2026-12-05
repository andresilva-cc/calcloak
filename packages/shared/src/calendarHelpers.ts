/**
 * Derives `is_writable` for a Google calendar from its accessRole string.
 * Only 'owner' and 'writer' grant write access.
 */
export function deriveIsWritableGoogle(accessRole: string | null | undefined): boolean {
  return accessRole === 'owner' || accessRole === 'writer';
}

/**
 * Derives `is_writable` for a Microsoft calendar from the Graph API canEdit flag.
 */
export function deriveIsWritableMicrosoft(canEdit: boolean | null | undefined): boolean {
  return canEdit === true;
}

/**
 * Calendar kind values used in `calendar_kind` column.
 * - 'primary'     — the user's own main calendar
 * - 'secondary'   — a secondary calendar owned by the user
 * - 'group'       — a Google group calendar (shared within a domain)
 * - 'shared'      — a calendar shared to the user by another person (Microsoft)
 * - 'subscribed'  — a public or imported calendar the user has subscribed to
 * - 'holiday'     — a Google holiday calendar
 * - 'birthday'    — a Google contacts birthday calendar
 */
export type CalendarKind = 'primary' | 'secondary' | 'group' | 'shared' | 'subscribed' | 'holiday' | 'birthday';

/**
 * Derives `calendar_kind` for a Google calendar from its external ID.
 *
 * Google calendar ID patterns:
 *  - holiday#holiday@group.v.calendar.google.com → 'holiday'
 *  - #contacts@group.v.calendar.google.com       → 'birthday'
 *  - @group.calendar.google.com                  → 'group'
 *  - import.calendar.google.com or external feed → 'subscribed'
 *  - user's own email address (primary)          → 'primary'
 *  - anything else                               → 'secondary'
 *
 * @param externalId  The Google calendar external ID (item.id from calendarList)
 * @param accountEmail  The authenticated account email — used to detect primary calendar
 */
export function deriveCalendarKindGoogle(externalId: string, accountEmail: string): CalendarKind {
  if (externalId.includes('holiday@group.v.calendar.google.com')) {
    return 'holiday';
  }
  if (externalId.includes('#contacts@group.v.calendar.google.com')) {
    return 'birthday';
  }
  if (externalId.includes('@group.calendar.google.com')) {
    return 'group';
  }
  if (externalId.includes('import.calendar.google.com')) {
    return 'subscribed';
  }
  // External calendar feeds (iCal imports, other providers)
  if (!externalId.includes('@gmail.com') && !externalId.includes('@googlemail.com') && externalId.includes('@')) {
    const domain = externalId.split('@')[1] ?? '';
    if (domain.endsWith('.calendar.google.com') || domain === 'google.com') {
      // Other google-owned calendar types — treat as secondary
      return 'secondary';
    }
    // Non-Google domain — likely a subscribed/imported calendar
    return 'subscribed';
  }
  // User's primary calendar has externalId equal to their email address
  if (externalId === accountEmail) {
    return 'primary';
  }
  return 'secondary';
}

/**
 * Derives `calendar_kind` for a Microsoft calendar.
 *
 * Microsoft doesn't expose rich calendar-type metadata in the basic /calendars endpoint.
 * Use canEdit + owner to determine if shared vs. owned.
 *
 * @param calendarName  The calendar display name (used to detect default "Calendar")
 * @param canEdit       Whether the authenticated user can edit the calendar
 * @param isDefaultCalendar  True when this is the user's default calendar (isDefaultCalendar flag from Graph)
 */
export function deriveCalendarKindMicrosoft(
  calendarName: string,
  canEdit: boolean | null | undefined,
  isDefaultCalendar?: boolean,
): CalendarKind {
  if (isDefaultCalendar === true) {
    return 'primary';
  }
  if (canEdit === false) {
    return 'shared';
  }
  // Shared calendars added via delegation also have canEdit=true but we can't
  // easily distinguish them without additional Graph calls. Treat editable
  // calendars as secondary (owned by the user or delegated-write).
  const normalized = calendarName.trim().toLowerCase();
  if (normalized === 'calendar') {
    return 'primary';
  }
  return 'secondary';
}

/**
 * Trusted Microsoft Graph host used by this application.
 * National clouds (graph.microsoft.us, graph.microsoft.de) would need separate extension.
 */
const TRUSTED_GRAPH_HOST = 'graph.microsoft.com';

/**
 * Returns true when `url` is a safe Microsoft Graph pagination URL:
 * protocol must be https and host must be exactly graph.microsoft.com.
 * Returns false on parse failure.
 */
export function isTrustedGraphUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.host === TRUSTED_GRAPH_HOST;
  }
  catch {
    return false;
  }
}

/**
 * Throws when `url` is not a trusted Microsoft Graph URL.
 * Use before following any @odata.nextLink received from a response body.
 */
export function assertTrustedGraphUrl(url: string): void {
  if (!isTrustedGraphUrl(url)) {
    throw new Error(`Untrusted @odata.nextLink URL rejected (SSRF guard): ${url}`);
  }
}

const NO_SUBSCRIBE_KINDS: ReadonlySet<string> = new Set(['subscribed', 'holiday', 'birthday', 'group']);

/**
 * Returns true when a calendar should be polled on a windowed hourly schedule
 * instead of receiving webhook push notifications.
 * Equivalent to !shouldSubscribeWebhook(cal): read-only or a non-subscribe kind.
 */
export function isPollOnlySource(cal: {
  isWritable: boolean | null | undefined;
  calendarKind: string | null | undefined;
}): boolean {
  return !shouldSubscribeWebhook(cal);
}

/**
 * Returns true when a calendar should have a webhook subscription.
 * Providers 403 on public/subscribed/read-only calendars anyway; skip the attempt.
 */
export function shouldSubscribeWebhook(calendar: {
  isWritable: boolean | null | undefined;
  calendarKind: string | null | undefined;
}): boolean {
  if (calendar.isWritable === false) {
    return false;
  }
  if (calendar.calendarKind !== null && calendar.calendarKind !== undefined && NO_SUBSCRIBE_KINDS.has(calendar.calendarKind)) {
    return false;
  }
  return true;
}
