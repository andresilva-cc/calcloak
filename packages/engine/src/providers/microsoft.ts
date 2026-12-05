import logger from '../lib/logger.js';
import { withRetry } from '../lib/retry.js';
import { EventTypeChangedError, NotFoundError, PermissionError, SyncTokenExpiredError, TokenExpiredError } from './errors.js';
import type {
  CalendarEvent,
  CalendarInfo,
  CalendarProvider,
  CreateEventParams,
  ListEventsResult,
  UpdateEventParams,
} from './types.js';
import { assertTrustedGraphUrl, deriveCalendarKindMicrosoft, deriveIsWritableMicrosoft } from '@calcloak/shared/calendarHelpers';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me';

/**
 * Stable GUID for the Calcloak single-value extended property.
 * Must be the same across all environments — never generate at runtime.
 */
const MANAGED_PROPERTY_ID = 'String {9c138124-b088-4893-84a6-fd6b475c6e0f} Name calcloak_managed';

/**
 * Stable GUID for the source event ID extended property used for reconnect deduplication.
 * Must be the same across all environments — never generate at runtime.
 */
const SOURCE_EVENT_ID_PROPERTY = 'String {9c138124-b088-4893-84a6-fd6b475c6e0f} Name calcloak_source_event_id';

/** Structured error for other non-OK HTTP responses from Graph. */
class GraphHttpError extends Error {
  readonly status: number;
  /** Value of the Retry-After response header, if present. Used by withRetry. */
  readonly retryAfter?: string;

  constructor(status: number, message: string, retryAfter?: string | null) {
    super(message);
    this.name = 'GraphHttpError';
    this.status = status;
    if (retryAfter) {
      this.retryAfter = retryAfter;
    }
  }
}

interface GraphEvent {
  'id': string;
  'subject'?: string | null;
  'isAllDay'?: boolean;
  'isCancelled'?: boolean;
  'type'?: string;
  'seriesMasterId'?: string | null;
  'showAs'?: string;
  'responseStatus'?: { response: string };
  'start'?: { dateTime?: string; timeZone?: string; date?: string };
  'end'?: { dateTime?: string; timeZone?: string; date?: string };
  'singleValueExtendedProperties'?: Array<{ id: string; value: string }> | null;
  /** Present on delta tombstone entries (removed/deleted events). */
  '@removed'?: { reason: string };
  // Drift-detection fields — only present when fetched via listManagedEvents
  'body'?: { contentType?: string; content?: string } | null;
  'location'?: { displayName?: string } | null;
  'attendees'?: Array<unknown> | null;
  'onlineMeeting'?: Record<string, unknown> | null;
  'colorCategory'?: string | null;
  'isReminderOn'?: boolean;
  'reminderMinutesBeforeStart'?: number | null;
  'categories'?: string[] | null;
}

interface GraphListResponse {
  'value': GraphEvent[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

interface GraphCalendar {
  id: string;
  name: string;
  canEdit?: boolean;
  isDefaultCalendar?: boolean;
}

interface GraphCalendarListResponse {
  'value': GraphCalendar[];
  '@odata.nextLink'?: string;
}

/**
 * Microsoft Graph with `Prefer: outlook.timezone="UTC"` returns datetimes in
 * .NET format (e.g. "2026-03-11T18:38:57.5270000") — no "Z" suffix, up to 7
 * fractional-second digits. Normalize to standard UTC ISO 8601 so downstream
 * providers (e.g. Google Calendar API) accept the value.
 */
function normalizeGraphDateTime(dt: string): string {
  if (!dt) return dt;
  // Already has a timezone designator — just re-serialize for consistent format
  if (dt.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(dt)) {
    return new Date(dt).toISOString();
  }
  // No timezone — Graph returned UTC without the "Z"; treat as UTC
  return new Date(`${dt}Z`).toISOString();
}

function mapGraphEvent(event: GraphEvent, includeDriftFields = false): CalendarEvent {
  // Delta tombstone: removed/deleted event with no start/end/responseStatus
  if (event['@removed'] || !event.start || !event.end) {
    return {
      id: event.id,
      summary: event.subject ?? null,
      start: { dateTime: '' },
      end: { dateTime: '' },
      status: 'cancelled',
      transparency: 'opaque',
      isCalcloakManaged: false,
      isRecurringParent: false,
      recurringEventId: undefined,
    };
  }

  const isAllDay = event.isAllDay === true;

  // When Prefer: outlook.timezone="UTC" is set, Graph returns all-day events as
  // dateTime ("2026-03-16T00:00:00.0000000") rather than date ("2026-03-16").
  // Extract the date portion in that case.
  const start: CalendarEvent['start']
    = isAllDay
      ? { date: event.start.date ?? (event.start.dateTime?.slice(0, 10) ?? '') }
      : { dateTime: normalizeGraphDateTime(event.start.dateTime ?? '') };

  const end: CalendarEvent['end']
    = isAllDay
      ? { date: event.end.date ?? (event.end.dateTime?.slice(0, 10) ?? '') }
      : { dateTime: normalizeGraphDateTime(event.end.dateTime ?? '') };

  const status
    = event.isCancelled
      ? 'cancelled' as const
      : event.responseStatus?.response === 'tentativelyAccepted'
        ? 'tentative' as const
        : 'confirmed' as const;

  const transparency
    = event.showAs === 'free'
      ? 'transparent' as const
      : 'opaque' as const;

  const props = event.singleValueExtendedProperties;
  const isCalcloakManaged
    = Array.isArray(props)
      && props.some(p => p.id === MANAGED_PROPERTY_ID && p.value === 'true');

  const sourceEventIdProp = Array.isArray(props)
    ? props.find(p => p.id === SOURCE_EVENT_ID_PROPERTY)
    : undefined;
  const sourceEventId = sourceEventIdProp?.value ?? undefined;

  const isRecurringParent = event.type === 'seriesMaster';
  const recurringEventId = event.seriesMasterId ?? undefined;

  const base: CalendarEvent = {
    id: event.id,
    summary: event.subject ?? null,
    start,
    end,
    status,
    transparency,
    isCalcloakManaged,
    isRecurringParent,
    recurringEventId,
    sourceEventId,
  };

  if (includeDriftFields) {
    const bodyContent = event.body?.content;
    base.description = typeof bodyContent === 'string' && bodyContent.length > 0
      ? bodyContent
      : null;
    const locationName = event.location?.displayName;
    base.location = typeof locationName === 'string' && locationName.length > 0
      ? locationName
      : null;
    base.hasAttendees = Array.isArray(event.attendees) && event.attendees.length > 0;
    base.hasConferencing = event.onlineMeeting != null;
    // MS uses categories for color; colorId is not a standard Graph field
    base.colorId = event.colorCategory ?? null;
    // MS reminder: if isReminderOn=true and reminderMinutesBeforeStart !== 15 (Graph default)
    base.hasCustomReminders = event.isReminderOn === true && event.reminderMinutesBeforeStart !== 15;
    base.msCategories = Array.isArray(event.categories) ? event.categories : [];
  }

  return base;
}

// Only what mapGraphEvent reads; usable on /instances only, since calendarView/delta doesn't support $select.
export const SOURCE_INSTANCES_SELECT = 'id,isAllDay,isCancelled,type,seriesMasterId,showAs,responseStatus,start,end';

async function handleGraphResponse(res: Response, calendarId: string, isDeltaCall: boolean): Promise<GraphListResponse> {
  if (res.ok) {
    return res.json() as Promise<GraphListResponse>;
  }

  if (res.status === 401) {
    throw new TokenExpiredError();
  }

  if (res.status === 403) {
    // MS Graph uses 429 for rate-limits and 403 exclusively for permission denial — unlike
    // Google which overloads 403 for both. No quota-reason check needed here.
    throw new PermissionError(calendarId);
  }

  if (res.status === 404) {
    throw new NotFoundError(calendarId);
  }

  if (res.status === 410 && isDeltaCall) {
    throw new SyncTokenExpiredError(calendarId);
  }

  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  const errorObj = typeof body['error'] === 'object' && body['error'] !== null
    ? body['error'] as Record<string, unknown>
    : null;
  const message = typeof errorObj?.['message'] === 'string' ? errorObj['message'] : res.statusText;
  throw new GraphHttpError(res.status, `Graph API error ${res.status}: ${message}`, res.headers?.get?.('retry-after') ?? null);
}

export class MicrosoftCalendarProvider implements CalendarProvider {
  readonly pagesInternally = true as const;

  constructor(
    private readonly accessToken: string,
  ) {}

  private get authHeaders(): Record<string, string> {
    return {
      'Authorization': `Bearer ${this.accessToken}`,
      'Content-Type': 'application/json',
      'Prefer': 'outlook.timezone="UTC", odata.maxpagesize=250',
    };
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const allCalendars: CalendarInfo[] = [];
    let currentUrl: string | undefined = `${GRAPH_BASE}/calendars`;

    while (currentUrl) {
      const url: string = currentUrl;
      const data: GraphCalendarListResponse = await withRetry(async () => {
        const res = await fetch(url, { headers: this.authHeaders });
        if (!res.ok) {
          if (res.status === 401) {
            throw new TokenExpiredError();
          }
          throw new Error(`Failed to fetch Microsoft calendars: HTTP ${String(res.status)}`);
        }
        return res.json() as Promise<GraphCalendarListResponse>;
      }, 3, 1000);

      for (const cal of data.value) {
        allCalendars.push({
          externalId: cal.id,
          name: cal.name,
          accessRole: cal.canEdit === true ? 'writer' : 'reader',
          isWritable: deriveIsWritableMicrosoft(cal.canEdit),
          calendarKind: deriveCalendarKindMicrosoft(cal.name, cal.canEdit, cal.isDefaultCalendar),
        });
      }

      if (data['@odata.nextLink']) {
        assertTrustedGraphUrl(data['@odata.nextLink']);
        currentUrl = data['@odata.nextLink'];
      }
      else {
        currentUrl = undefined;
      }
    }

    return allCalendars;
  }

  async listEvents(params: {
    calendarId: string;
    syncToken?: string;
    timeMin?: string;
    timeMax?: string;
    singleEvents?: boolean;
    pageToken?: string;
  }): Promise<ListEventsResult> {
    const isDeltaCall = params.syncToken !== undefined;
    const allEvents: CalendarEvent[] = [];
    let nextSyncToken: string | null = null;

    // Determine the initial URL
    let currentUrl: string;
    if (isDeltaCall) {
      // syncToken for Microsoft IS the full delta URL — validate before fetching with credentials
      assertTrustedGraphUrl(params.syncToken!);
      currentUrl = params.syncToken!;
    }
    else {
      // Use calendarView/delta — accepts startDateTime/endDateTime directly and returns @odata.deltaLink.
      // Note: delta endpoints don't support $select, $filter or $expand, so singleValueExtendedProperties
      // are not expanded here; isCalcloakManaged defaults to false for all events, which is correct
      // for Microsoft-as-source (Calcloak never writes to source calendars).
      const queryParams: string[] = [];
      if (params.timeMin) {
        queryParams.push(`startDateTime=${encodeURIComponent(params.timeMin)}`);
      }
      if (params.timeMax) {
        queryParams.push(`endDateTime=${encodeURIComponent(params.timeMax)}`);
      }
      const query = queryParams.length > 0 ? `?${queryParams.join('&')}` : '';

      currentUrl = `${GRAPH_BASE}/calendars/${encodeURIComponent(params.calendarId)}/calendarView/delta${query}`;
    }

    // Paginate following @odata.nextLink
    while (currentUrl) {
      const url = currentUrl;
      const data = await withRetry(async () => {
        const res = await fetch(url, { headers: this.authHeaders });
        return handleGraphResponse(res, params.calendarId, isDeltaCall);
      }, 3, 1000);

      const events = (data.value ?? []).map(e => mapGraphEvent(e));
      allEvents.push(...events);

      if (data['@odata.nextLink']) {
        assertTrustedGraphUrl(data['@odata.nextLink']);
        currentUrl = data['@odata.nextLink'];
        // Still paginating — no sync token yet
      }
      else if (data['@odata.deltaLink']) {
        assertTrustedGraphUrl(data['@odata.deltaLink']);
        nextSyncToken = data['@odata.deltaLink'];
        break;
      }
      else {
        break;
      }
    }

    return {
      events: allEvents,
      nextSyncToken,
      nextPageToken: null,
    };
  }

  async listInstances(params: {
    calendarId: string;
    recurringEventId: string;
    timeMin: string;
    timeMax: string;
  }): Promise<CalendarEvent[]> {
    const initialUrl
      = `${GRAPH_BASE}/calendars/${encodeURIComponent(params.calendarId)}/events/${encodeURIComponent(params.recurringEventId)}/instances`
        + `?startDateTime=${encodeURIComponent(params.timeMin)}&endDateTime=${encodeURIComponent(params.timeMax)}`
        + `&$select=${SOURCE_INSTANCES_SELECT}`;

    try {
      const allInstances: CalendarEvent[] = [];
      let currentUrl: string | undefined = initialUrl;

      while (currentUrl) {
        const pageUrl: string = currentUrl;
        const data: GraphListResponse = await withRetry(async () => {
          const res = await fetch(pageUrl, { headers: this.authHeaders });
          return handleGraphResponse(res, params.calendarId, false);
        }, 3, 1000);

        allInstances.push(...(data.value ?? []).map(e => mapGraphEvent(e)));
        if (data['@odata.nextLink']) {
          assertTrustedGraphUrl(data['@odata.nextLink']);
          currentUrl = data['@odata.nextLink'];
        }
        else {
          currentUrl = undefined;
        }
      }

      return allInstances;
    }
    catch (err) {
      logger.error({ method: 'listInstances', calendarId: params.calendarId, recurringEventId: params.recurringEventId, err }, 'Failed to list instances');
      throw err;
    }
  }

  async createBusyBlock(params: CreateEventParams): Promise<string> {
    // eventType (OOO/focusTime) is Google-only; the busyBlockType param is intentionally ignored here.
    const isAllDay = 'date' in params.start;

    const start = isAllDay
      ? { date: (params.start as { date: string }).date }
      : { dateTime: (params.start as { dateTime: string }).dateTime, timeZone: 'UTC' };

    const end = isAllDay
      ? { date: (params.end as { date: string }).date }
      : { dateTime: (params.end as { dateTime: string }).dateTime, timeZone: 'UTC' };

    const extendedProps: Array<{ id: string; value: string }> = [
      { id: MANAGED_PROPERTY_ID, value: 'true' },
    ];
    if (params.sourceEventId) {
      extendedProps.push({ id: SOURCE_EVENT_ID_PROPERTY, value: params.sourceEventId });
    }

    // All fields that hasDrift checks must be set to their clean-state values here.
    // See hasDrift() in engine.ts for the canonical field list. If a field is added
    // to hasDrift, it MUST also be set here and in updateBusyBlock.
    const body = {
      subject: 'Busy',
      showAs: 'busy',
      isAllDay,
      start,
      end,
      // Explicit clean-state values — prevents Graph defaults from reading back as drift
      body: { contentType: 'text', content: '' },
      location: { displayName: '' },
      attendees: [],
      isReminderOn: true,
      reminderMinutesBeforeStart: 15,
      categories: [],
      colorCategory: null,
      isOnlineMeeting: false,
      singleValueExtendedProperties: extendedProps,
    };

    const url = `${GRAPH_BASE}/calendars/${encodeURIComponent(params.calendarId)}/events`;

    try {
      const data = await withRetry(async () => {
        const res = await fetch(url, {
          method: 'POST',
          headers: this.authHeaders,
          body: JSON.stringify(body),
        });

        if (!res.ok) {
          if (res.status === 401) {
            throw new TokenExpiredError();
          }
          const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
          throw new GraphHttpError(res.status, `Graph createBusyBlock error ${res.status}: ${JSON.stringify(errBody)}`, res.headers?.get?.('retry-after') ?? null);
        }

        return res.json() as Promise<{ id: string }>;
      }, 3, 1000);

      if (!data.id) {
        throw new Error('Microsoft Graph did not return an event ID after create');
      }

      return data.id;
    }
    catch (err) {
      logger.error({ method: 'createBusyBlock', calendarId: params.calendarId, err }, 'Failed to create busy block');
      throw err;
    }
  }

  async updateBusyBlock(params: UpdateEventParams): Promise<void> {
    const newIsAllDay = 'date' in params.start;

    // Type-change (all-day ↔ timed) is handled by the engine before updateBusyBlock is called.
    // Throw EventTypeChangedError as a safety net (matches Google provider behaviour).
    if (params.currentIsAllDay !== newIsAllDay) {
      throw new EventTypeChangedError(params.eventId);
    }

    const start = newIsAllDay
      ? { date: (params.start as { date: string }).date }
      : { dateTime: (params.start as { dateTime: string }).dateTime, timeZone: 'UTC' };

    const end = newIsAllDay
      ? { date: (params.end as { date: string }).date }
      : { dateTime: (params.end as { dateTime: string }).dateTime, timeZone: 'UTC' };

    // Full overwrite of all managed fields — ensures a tampered block is restored
    // to byte-equivalent state with a freshly-created busy block (Q1 revert logic).
    // All fields that hasDrift() checks must be present here so omitted fields do
    // not persist via PATCH's partial-update semantics. See hasDrift() in engine.ts.
    const body = {
      subject: 'Busy',
      showAs: 'busy',
      start,
      end,
      // Explicitly clear optional fields that a user might have added
      body: { contentType: 'text', content: '' },
      location: { displayName: '' },
      attendees: [],
      isReminderOn: true,
      reminderMinutesBeforeStart: 15,
      categories: [],
      colorCategory: null,
      isOnlineMeeting: false,
    };
    const url = `${GRAPH_BASE}/calendars/${encodeURIComponent(params.calendarId)}/events/${encodeURIComponent(params.eventId)}`;

    try {
      await withRetry(async () => {
        const res = await fetch(url, {
          method: 'PATCH',
          headers: this.authHeaders,
          body: JSON.stringify(body),
        });

        if (res.status === 404) {
          throw new NotFoundError(params.eventId);
        }

        if (!res.ok) {
          if (res.status === 401) {
            throw new TokenExpiredError();
          }
          throw new GraphHttpError(res.status, `Graph updateBusyBlock error ${res.status}`, res.headers?.get?.('retry-after') ?? null);
        }
      }, 3, 1000);
    }
    catch (err) {
      if (err instanceof NotFoundError) {
        throw err;
      }
      logger.error({ method: 'updateBusyBlock', calendarId: params.calendarId, eventId: params.eventId, err }, 'Failed to update busy block');
      throw err;
    }
  }

  async deleteBusyBlock(params: { calendarId: string; eventId: string }): Promise<void> {
    const url = `${GRAPH_BASE}/calendars/${encodeURIComponent(params.calendarId)}/events/${encodeURIComponent(params.eventId)}`;

    try {
      await withRetry(async () => {
        const res = await fetch(url, {
          method: 'DELETE',
          headers: this.authHeaders,
        });

        if (res.status === 404 || res.status === 410) {
          logger.warn({ calendarId: params.calendarId, eventId: params.eventId }, 'Event already deleted');
          return;
        }

        if (!res.ok) {
          if (res.status === 401) {
            throw new TokenExpiredError();
          }
          throw new GraphHttpError(res.status, `Graph deleteBusyBlock error ${res.status}`, res.headers?.get?.('retry-after') ?? null);
        }
      }, 3, 1000);
    }
    catch (err) {
      logger.error({ method: 'deleteBusyBlock', calendarId: params.calendarId, eventId: params.eventId, err }, 'Failed to delete busy block');
      throw err;
    }
  }

  async createGraphSubscription(params: {
    notificationUrl: string;
    lifecycleNotificationUrl?: string;
    resource: string;
    expirationDateTime: string;
    clientState?: string;
  }): Promise<{ id: string; expirationDateTime: string }> {
    const body = {
      changeType: 'created,updated,deleted',
      notificationUrl: params.notificationUrl,
      ...(params.lifecycleNotificationUrl ? { lifecycleNotificationUrl: params.lifecycleNotificationUrl } : {}),
      resource: params.resource,
      expirationDateTime: params.expirationDateTime,
      ...(params.clientState ? { clientState: params.clientState } : {}),
    };

    return withRetry(async () => {
      const res = await fetch('https://graph.microsoft.com/v1.0/subscriptions', {
        method: 'POST',
        headers: this.authHeaders,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
        throw new GraphHttpError(res.status, `Graph createGraphSubscription error ${String(res.status)}: ${JSON.stringify(errBody)}`);
      }

      return res.json() as Promise<{ id: string; expirationDateTime: string }>;
    }, 3, 1000);
  }

  async renewGraphSubscription(params: {
    subscriptionId: string;
    expirationDateTime: string;
    clientState?: string;
  }): Promise<{ expirationDateTime: string }> {
    return withRetry(async () => {
      const res = await fetch(`https://graph.microsoft.com/v1.0/subscriptions/${params.subscriptionId}`, {
        method: 'PATCH',
        headers: this.authHeaders,
        body: JSON.stringify({
          expirationDateTime: params.expirationDateTime,
          ...(params.clientState ? { clientState: params.clientState } : {}),
        }),
      });

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
        throw new GraphHttpError(res.status, `Graph renewGraphSubscription error ${String(res.status)}: ${JSON.stringify(errBody)}`);
      }

      return res.json() as Promise<{ expirationDateTime: string }>;
    }, 3, 1000);
  }

  async reauthorizeSubscription(subscriptionId: string): Promise<void> {
    await withRetry(async () => {
      const res = await fetch(`https://graph.microsoft.com/v1.0/subscriptions/${subscriptionId}/reauthorize`, {
        method: 'POST',
        headers: this.authHeaders,
      });

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
        throw new GraphHttpError(res.status, `Graph reauthorizeSubscription error ${String(res.status)}: ${JSON.stringify(errBody)}`);
      }
    }, 3, 1000);
  }

  async deleteGraphSubscription(subscriptionId: string): Promise<void> {
    await withRetry(async () => {
      const res = await fetch(`https://graph.microsoft.com/v1.0/subscriptions/${subscriptionId}`, {
        method: 'DELETE',
        headers: this.authHeaders,
      });

      // 404 means already gone — treat as success
      if (!res.ok && res.status !== 404) {
        const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
        throw new GraphHttpError(res.status, `Graph deleteGraphSubscription error ${String(res.status)}: ${JSON.stringify(errBody)}`);
      }
    }, 3, 1000);
  }

  async unsubscribeWebhook(params: { externalSubscriptionId: string; resourceId: string | null }): Promise<void> {
    await this.deleteGraphSubscription(params.externalSubscriptionId);
  }

  async listManagedEvents(params: { calendarId: string }): Promise<CalendarEvent[]> {
    const filterVal = `singleValueExtendedProperties/Any(ep: ep/id eq '${MANAGED_PROPERTY_ID}' and ep/value eq 'true')`;
    // Expand extended properties AND include drift-detection fields in the response
    const expandVal = `singleValueExtendedProperties($filter=id eq '${MANAGED_PROPERTY_ID}' or id eq '${SOURCE_EVENT_ID_PROPERTY}')`;
    const selectVal = 'id,subject,isAllDay,isCancelled,type,seriesMasterId,showAs,responseStatus,start,end,body,location,attendees,onlineMeeting,colorCategory,isReminderOn,reminderMinutesBeforeStart,categories,singleValueExtendedProperties';

    const url
      = `${GRAPH_BASE}/calendars/${encodeURIComponent(params.calendarId)}/events`
        + `?$filter=${encodeURIComponent(filterVal)}&$expand=${encodeURIComponent(expandVal)}&$select=${encodeURIComponent(selectVal)}`;

    try {
      const allEvents: CalendarEvent[] = [];
      let currentUrl: string | undefined = url;

      while (currentUrl) {
        const pageUrl: string = currentUrl;
        const data: GraphListResponse = await withRetry(async () => {
          const res = await fetch(pageUrl, { headers: this.authHeaders });
          return handleGraphResponse(res, params.calendarId, false);
        }, 3, 1000);

        const events = (data.value ?? []).map(e => mapGraphEvent(e, true));
        for (const event of events) {
          if (event.isCalcloakManaged) {
            allEvents.push(event);
          }
        }

        if (data['@odata.nextLink']) {
          assertTrustedGraphUrl(data['@odata.nextLink']);
          currentUrl = data['@odata.nextLink'];
        }
        else {
          currentUrl = undefined;
        }
      }

      return allEvents;
    }
    catch (err) {
      logger.error({ method: 'listManagedEvents', calendarId: params.calendarId, err }, 'Failed to list managed events');
      throw err;
    }
  }
}
