import { GaxiosError } from 'gaxios';
import type { calendar_v3 } from 'googleapis';
import type { OAuth2Client } from 'google-auth-library';
import { google } from 'googleapis';

import logger from '../lib/logger.js';
import { withRetry } from '../lib/retry.js';
import { EventTypeChangedError, NotFoundError, PermissionError, SyncTokenExpiredError } from './errors.js';
import type { CalendarEvent, CalendarInfo, CalendarProvider, CreateEventParams, ListEventsResult, TokensRefreshedCallback, UpdateEventParams } from './types.js';
import { deriveCalendarKindGoogle, deriveIsWritableGoogle } from '@calcloak/shared/calendarHelpers';

function mapEvent(event: calendar_v3.Schema$Event, includeDriftFields = false): CalendarEvent {
  const startDateTime = event.start?.dateTime;
  const startDate = event.start?.date;
  const endDateTime = event.end?.dateTime;
  const endDate = event.end?.date;

  const start: CalendarEvent['start']
    = startDateTime
      ? { dateTime: startDateTime }
      : { date: startDate ?? '' };

  const end: CalendarEvent['end']
    = endDateTime
      ? { dateTime: endDateTime }
      : { date: endDate ?? '' };

  const status = event.status === 'tentative'
    ? 'tentative' as const
    : event.status === 'cancelled'
      ? 'cancelled' as const
      : 'confirmed' as const;

  const transparency
    = event.transparency === 'transparent'
      ? 'transparent' as const
      : 'opaque' as const;

  const sourceEventId = event.extendedProperties?.private?.['calcloak_source_event_id'] ?? undefined;

  const base: CalendarEvent = {
    id: event.id ?? '',
    summary: event.summary ?? null,
    start,
    end,
    status,
    transparency,
    isCalcloakManaged: event.extendedProperties?.private?.['calcloak_managed'] === 'true',
    isRecurringParent: Array.isArray(event.recurrence) && event.recurrence.length > 0,
    recurringEventId: event.recurringEventId ?? undefined,
    sourceEventId,
  };

  if (includeDriftFields) {
    base.description = event.description ?? null;
    base.location = event.location ?? null;
    base.hasAttendees = Array.isArray(event.attendees) && event.attendees.length > 0;
    base.hasConferencing = event.conferenceData != null;
    base.colorId = event.colorId ?? null;
    // Busy blocks carry no reminders; a missing field is not treated as drift to avoid a revert loop.
    base.hasCustomReminders = event.reminders?.useDefault === true || (event.reminders?.overrides?.length ?? 0) > 0;
  }

  return base;
}

// Only what mapEvent reads (no drift fields): titles, descriptions, attendees, locations are never requested.
const SOURCE_EVENT_FIELDS = 'id,start(date,dateTime),end(date,dateTime),status,transparency,extendedProperties/private,recurrence,recurringEventId';
export const SOURCE_EVENTS_LIST_FIELDS = `items(${SOURCE_EVENT_FIELDS}),nextPageToken,nextSyncToken`;
export const SOURCE_INSTANCES_LIST_FIELDS = `items(${SOURCE_EVENT_FIELDS}),nextPageToken`;

function isGaxiosError(err: unknown): err is GaxiosError {
  return err instanceof GaxiosError;
}

export interface WatchChannelResult {
  channelId: string;
  resourceId: string | null;
  expiration: string | null;
}

export class GoogleCalendarProvider implements CalendarProvider {
  private calendar: calendar_v3.Calendar;
  private accountEmail: string;

  constructor(auth: OAuth2Client, onTokensRefreshed?: TokensRefreshedCallback, accountEmail?: string) {
    this.calendar = google.calendar({ version: 'v3', auth });
    this.accountEmail = accountEmail ?? '';

    if (onTokensRefreshed) {
      auth.on('tokens', (tokens) => {
        if (tokens.access_token) {
          // Persist on every tokens event carrying a new access_token.
          // tokens.refresh_token is only present on rotation — fall back to the
          // current credentials on the client when no new refresh_token is provided.
          const refreshToken
            = tokens.refresh_token
              ?? auth.credentials.refresh_token
              ?? undefined;

          if (!refreshToken) {
            logger.warn('Google tokens event: no refresh_token available; skipping persist');
            return;
          }

          if (tokens.refresh_token) {
            logger.info('Google refresh token rotated via tokens event — persisting new token');
          }

          onTokensRefreshed({
            accessToken: tokens.access_token,
            refreshToken,
            tokenExpiry: tokens.expiry_date
              ? Math.floor(tokens.expiry_date / 1000)
              : Math.floor(Date.now() / 1000 + 3600),
          });
        }
      });
    }
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const allCalendars: CalendarInfo[] = [];
    let pageToken: string | undefined;

    do {
      const res = await withRetry(() => this.calendar.calendarList.list({ pageToken }), 3, 1000);
      for (const item of res.data.items ?? []) {
        if (typeof item.id === 'string') {
          const accessRole = item.accessRole ?? null;
          allCalendars.push({
            externalId: item.id,
            name: item.summary ?? '(no name)',
            accessRole,
            isWritable: deriveIsWritableGoogle(accessRole),
            calendarKind: deriveCalendarKindGoogle(item.id, this.accountEmail),
          });
        }
      }
      pageToken = res.data.nextPageToken ?? undefined;
    }
    while (pageToken);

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
    try {
      const res = await withRetry(() => this.calendar.events.list({
        calendarId: params.calendarId,
        syncToken: params.syncToken ?? undefined,
        timeMin: params.syncToken ? undefined : params.timeMin,
        timeMax: params.syncToken ? undefined : params.timeMax,
        singleEvents: params.syncToken ? undefined : params.singleEvents,
        pageToken: params.pageToken ?? undefined,
        fields: SOURCE_EVENTS_LIST_FIELDS,
      }), 3, 1000);

      const events = (res.data.items ?? []).map(e => mapEvent(e));

      return {
        events,
        nextSyncToken: res.data.nextSyncToken ?? null,
        nextPageToken: res.data.nextPageToken ?? null,
      };
    }
    catch (err) {
      if (isGaxiosError(err) && err.status === 403) {
        // Google returns HTTP 403 for BOTH permission denial AND quota/rate-limit errors.
        // Quota errors must NOT become PermissionError — they are transient, not structural.
        const errData = err.response?.data as Record<string, unknown> | undefined;
        const errObj = typeof errData?.['error'] === 'object' && errData['error'] !== null
          ? errData['error'] as { errors?: Array<{ reason?: unknown }> }
          : null;
        const reason: unknown = errObj?.errors?.[0]?.reason;
        const isQuota = reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded';
        if (!isQuota) {
          throw new PermissionError(params.calendarId);
        }
        // Quota/rate-limit: re-throw raw so it is treated as a transient error (no strike).
        throw err;
      }
      if (isGaxiosError(err) && err.status === 404) {
        throw new NotFoundError(params.calendarId);
      }
      if (isGaxiosError(err) && err.status === 410) {
        throw new SyncTokenExpiredError(params.calendarId);
      }
      throw err;
    }
  }

  async listInstances(params: {
    calendarId: string;
    recurringEventId: string;
    timeMin: string;
    timeMax: string;
  }): Promise<CalendarEvent[]> {
    try {
      const allEvents: CalendarEvent[] = [];
      let pageToken: string | undefined;

      do {
        const res = await withRetry(() => this.calendar.events.instances({
          calendarId: params.calendarId,
          eventId: params.recurringEventId,
          timeMin: params.timeMin,
          timeMax: params.timeMax,
          pageToken,
          fields: SOURCE_INSTANCES_LIST_FIELDS,
        }), 3, 1000);

        const events = (res.data.items ?? []).map(e => mapEvent(e));
        allEvents.push(...events);

        pageToken = res.data.nextPageToken ?? undefined;
      }
      while (pageToken);

      return allEvents;
    }
    catch (err) {
      logger.error({ method: 'listInstances', calendarId: params.calendarId, recurringEventId: params.recurringEventId, err }, 'Failed to list instances');
      throw err;
    }
  }

  async createBusyBlock(params: CreateEventParams): Promise<string> {
    const start: calendar_v3.Schema$EventDateTime
      = 'date' in params.start
        ? { date: params.start.date }
        : { dateTime: params.start.dateTime };

    const end: calendar_v3.Schema$EventDateTime
      = 'date' in params.end
        ? { date: params.end.date }
        : { dateTime: params.end.dateTime };

    const privateProps: Record<string, string> = {
      calcloak_managed: 'true',
    };
    if (params.sourceEventId) {
      privateProps['calcloak_source_event_id'] = params.sourceEventId;
    }

    const busyBlockType = params.busyBlockType ?? 'default';

    const buildRequestBody = (typed: boolean): calendar_v3.Schema$Event => {
      const base: calendar_v3.Schema$Event = {
        summary: 'Busy',
        transparency: 'opaque',
        start,
        end,
        // No reminders: the source calendar already alerts, and a reminder lets clients like Calendar.app write a deleted block back.
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: privateProps },
      };
      if (typed && busyBlockType === 'outOfOffice') {
        base.eventType = 'outOfOffice';
        base.outOfOfficeProperties = { autoDeclineMode: 'declineNone' };
      }
      else if (typed && busyBlockType === 'focusTime') {
        base.eventType = 'focusTime';
        base.focusTimeProperties = { autoDeclineMode: 'declineNone' };
      }
      return base;
    };

    try {
      const res = await withRetry(() => this.calendar.events.insert({
        calendarId: params.calendarId,
        requestBody: buildRequestBody(true),
      }), 3, 1000);

      const eventId = res.data.id;
      if (!eventId) {
        throw new Error('Google API did not return an event ID after insert');
      }

      return eventId;
    }
    catch (err) {
      // Graceful fallback: if the calendar/account does not support the requested
      // eventType (e.g. free Gmail, non-Workspace plan), Google returns HTTP 400
      // with a reason/message indicating the eventType field is invalid.
      // Only fall back for that specific signal — all other 400s are re-thrown.
      if (isGaxiosError(err) && err.status === 400 && busyBlockType !== 'default') {
        const errData = err.response?.data as Record<string, unknown> | undefined;
        const errObj = typeof errData?.['error'] === 'object' && errData['error'] !== null
          ? errData['error'] as { errors?: Array<{ reason?: unknown }>; message?: unknown }
          : null;
        const reason: unknown = errObj?.errors?.[0]?.reason;
        const message: unknown = errObj?.message;
        const isEventTypeUnsupported
          = (typeof reason === 'string' && reason.toLowerCase().includes('eventtype'))
            || (typeof message === 'string' && message.toLowerCase().includes('eventtype'));

        if (isEventTypeUnsupported) {
          logger.warn(
            { calendarId: params.calendarId, requestedType: busyBlockType },
            'busy-block eventType unsupported; fell back to default',
          );
          try {
            const fallbackRes = await withRetry(() => this.calendar.events.insert({
              calendarId: params.calendarId,
              requestBody: buildRequestBody(false),
            }), 3, 1000);

            const fallbackEventId = fallbackRes.data.id;
            if (!fallbackEventId) {
              throw new Error('Google API did not return an event ID after fallback insert');
            }

            return fallbackEventId;
          }
          catch (fallbackErr) {
            logger.error({ method: 'createBusyBlock', calendarId: params.calendarId, err: fallbackErr }, 'Failed to create busy block (fallback)');
            throw fallbackErr;
          }
        }
      }

      logger.error({ method: 'createBusyBlock', calendarId: params.calendarId, err }, 'Failed to create busy block');
      throw err;
    }
  }

  async updateBusyBlock(params: UpdateEventParams): Promise<void> {
    const newIsAllDay = 'date' in params.start;

    if (params.currentIsAllDay !== newIsAllDay) {
      throw new EventTypeChangedError(params.eventId);
    }

    try {
      const start: calendar_v3.Schema$EventDateTime
        = 'date' in params.start
          ? { date: params.start.date }
          : { dateTime: params.start.dateTime };

      const end: calendar_v3.Schema$EventDateTime
        = 'date' in params.end
          ? { date: params.end.date }
          : { dateTime: params.end.dateTime };

      // Full overwrite of all managed fields — ensures a tampered block is restored
      // to byte-equivalent state with a freshly-created busy block (Q1 revert logic).
      // NOTE: do NOT add eventType here — Google returns HTTP 400 when eventType is patched.
      await withRetry(() => this.calendar.events.patch({
        calendarId: params.calendarId,
        eventId: params.eventId,
        // conferenceDataVersion=0 signals "no conference" and removes any existing link
        conferenceDataVersion: 0,
        requestBody: {
          summary: 'Busy',
          transparency: 'opaque',
          start,
          end,
          // Explicitly clear optional fields that a user might have added
          description: null,
          location: null,
          attendees: [],
          colorId: null,
          reminders: { useDefault: false, overrides: [] },
        },
      }), 3, 1000);
    }
    catch (err) {
      if (isGaxiosError(err) && err.status === 404) {
        throw new NotFoundError(params.eventId);
      }
      logger.error({ method: 'updateBusyBlock', calendarId: params.calendarId, eventId: params.eventId, err }, 'Failed to update busy block');
      throw err;
    }
  }

  async deleteBusyBlock(params: { calendarId: string; eventId: string }): Promise<void> {
    try {
      await withRetry(() => this.calendar.events.delete({
        calendarId: params.calendarId,
        eventId: params.eventId,
      }), 3, 1000);
    }
    catch (err) {
      if (isGaxiosError(err) && (err.status === 404 || err.status === 410)) {
        logger.warn({ calendarId: params.calendarId, eventId: params.eventId }, 'Event already deleted');
        return;
      }
      throw err;
    }
  }

  async watchCalendar(params: {
    calendarId: string;
    channelId: string;
    callbackUrl: string;
    expiration: number;
    token?: string;
  }): Promise<WatchChannelResult> {
    const res = await withRetry(() => this.calendar.events.watch({
      calendarId: params.calendarId,
      requestBody: {
        type: 'web_hook',
        address: params.callbackUrl,
        id: params.channelId,
        expiration: String(params.expiration),
        ...(params.token ? { token: params.token } : {}),
      },
    }), 3, 1000);

    return {
      channelId: res.data.id ?? params.channelId,
      resourceId: res.data.resourceId ?? null,
      expiration: res.data.expiration ?? null,
    };
  }

  async stopChannel(params: { channelId: string; resourceId: string | null }): Promise<void> {
    await withRetry(() => this.calendar.channels.stop({
      requestBody: {
        id: params.channelId,
        resourceId: params.resourceId ?? undefined,
      },
    }), 3, 1000);
  }

  async unsubscribeWebhook(params: { externalSubscriptionId: string; resourceId: string | null }): Promise<void> {
    try {
      await this.stopChannel({ channelId: params.externalSubscriptionId, resourceId: params.resourceId });
    }
    catch (err) {
      if (err instanceof GaxiosError && err.status === 404) {
        return; // already gone — no-op
      }
      throw err;
    }
  }

  async listManagedEvents(params: { calendarId: string }): Promise<CalendarEvent[]> {
    try {
      const allEvents: CalendarEvent[] = [];
      let pageToken: string | undefined;

      do {
        const res = await withRetry(() => this.calendar.events.list({
          calendarId: params.calendarId,
          privateExtendedProperty: ['calcloak_managed=true'],
          // Request extra fields needed for Q1 drift detection
          fields: 'items(id,summary,start,end,status,transparency,extendedProperties,description,location,attendees,conferenceData,colorId,reminders,recurrence,recurringEventId),nextPageToken',
          pageToken,
        }), 3, 1000);

        const events = (res.data.items ?? []).map(e => mapEvent(e, true));
        for (const event of events) {
          if (event.isCalcloakManaged) {
            allEvents.push(event);
          }
        }

        pageToken = res.data.nextPageToken ?? undefined;
      }
      while (pageToken);

      return allEvents;
    }
    catch (err) {
      logger.error({ method: 'listManagedEvents', calendarId: params.calendarId, err }, 'Failed to list managed events');
      throw err;
    }
  }
}
