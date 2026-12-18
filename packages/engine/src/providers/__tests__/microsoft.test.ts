import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TokensRefreshedCallback } from '../types.js';

// We mock withRetry to verify it's called for 429, and to make tests fast.
// But we also need the real implementation for most tests.
const mockWithRetry = vi.fn();
vi.mock('../../lib/retry.js', () => ({
  withRetry: mockWithRetry,
}));

// Import after vi.mock so the mock is in place
const { MicrosoftCalendarProvider } = await import('../microsoft.js');

const MANAGED_PROPERTY_ID = 'String {9c138124-b088-4893-84a6-fd6b475c6e0f} Name calcloak_managed';

/** Build a minimal Microsoft Graph event object. */
function makeGraphEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'evt-1',
    subject: 'Team Meeting',
    isAllDay: false,
    isCancelled: false,
    type: 'singleInstance',
    seriesMasterId: null,
    showAs: 'busy',
    responseStatus: { response: 'accepted' },
    start: { dateTime: '2026-03-10T14:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-03-10T15:00:00.0000000', timeZone: 'UTC' },
    singleValueExtendedProperties: null,
    ...overrides,
  };
}

/** Make a mock fetch response returning a JSON body. */
function mockJsonResponse(body: unknown, status = 200): Record<string, unknown> {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

/** Make a no-body mock fetch response (e.g. 204 No Content). */
function mockNoBodyResponse(status: number): Record<string, unknown> {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(null),
  };
}

describe('MicrosoftCalendarProvider', () => {
  let provider: InstanceType<typeof MicrosoftCalendarProvider>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // Make withRetry pass through by default
    mockWithRetry.mockImplementation((fn: () => Promise<unknown>) => fn());

    provider = new MicrosoftCalendarProvider('test-access-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  // ─── listEvents without syncToken ───────────────────────────────────────────

  describe('listEvents() without syncToken', () => {
    it('calls calendarView/delta endpoint with startDateTime/endDateTime and Prefer header', async () => {
      const graphEvent = makeGraphEvent();
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          'value': [graphEvent],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/calendarView/delta?$deltatoken=abc',
        }),
      );

      await provider.listEvents({
        calendarId: 'cal-1',
        timeMin: '2026-03-01T00:00:00Z',
        timeMax: '2026-03-31T00:00:00Z',
        singleEvents: true,
      });

      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain('graph.microsoft.com');
      expect(url).toContain('cal-1');
      expect(url).toContain('calendarView/delta');
      expect(url).toContain('startDateTime=');
      expect(url).toContain('endDateTime=');
      expect((options.headers as Record<string, string>)['Prefer']).toContain('outlook.timezone="UTC"');
    });

    it('does not send $select to calendarView/delta (Graph does not support it there)', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse({ value: [] }));

      await provider.listEvents({ calendarId: 'cal-1', timeMin: '2026-03-01T00:00:00Z', timeMax: '2026-03-31T00:00:00Z' });

      const [url] = fetchMock.mock.calls[0] as [string, unknown];
      expect(url).not.toContain('$select');
    });

    it('maps Graph event fields to CalendarEvent correctly', async () => {
      const graphEvent = makeGraphEvent({
        id: 'evt-abc',
        subject: 'Weekly Standup',
        isAllDay: false,
        isCancelled: false,
        showAs: 'busy',
        responseStatus: { response: 'accepted' },
        start: { dateTime: '2026-03-15T09:00:00.0000000', timeZone: 'UTC' },
        end: { dateTime: '2026-03-15T09:30:00.0000000', timeZone: 'UTC' },
        type: 'singleInstance',
        seriesMasterId: null,
        singleValueExtendedProperties: null,
      });

      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      const event = result.events[0];

      expect(event).toBeDefined();
      expect(event!.id).toBe('evt-abc');
      expect(event!.summary).toBe('Weekly Standup');
      expect(event!.start).toEqual({ dateTime: '2026-03-15T09:00:00.000Z' });
      expect(event!.end).toEqual({ dateTime: '2026-03-15T09:30:00.000Z' });
      expect(event!.status).toBe('confirmed');
      expect(event!.transparency).toBe('opaque');
      expect(event!.isCalcloakManaged).toBe(false);
      expect(event!.isRecurringParent).toBe(false);
      expect(event!.recurringEventId).toBeUndefined();
    });

    it('maps all-day events using date field', async () => {
      const graphEvent = makeGraphEvent({
        isAllDay: true,
        start: { dateTime: '2026-03-20T00:00:00.0000000', timeZone: 'UTC', date: '2026-03-20' },
        end: { dateTime: '2026-03-21T00:00:00.0000000', timeZone: 'UTC', date: '2026-03-21' },
      });

      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      const event = result.events[0];

      expect(event).toBeDefined();
      expect(event!.start).toEqual({ date: '2026-03-20' });
      expect(event!.end).toEqual({ date: '2026-03-21' });
    });

    it('maps isCancelled to status=cancelled', async () => {
      const graphEvent = makeGraphEvent({ isCancelled: true });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.status).toBe('cancelled');
    });

    it('maps tentativelyAccepted responseStatus to status=tentative', async () => {
      const graphEvent = makeGraphEvent({ responseStatus: { response: 'tentativelyAccepted' } });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.status).toBe('tentative');
    });

    it('maps showAs=free to transparency=transparent', async () => {
      const graphEvent = makeGraphEvent({ showAs: 'free' });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.transparency).toBe('transparent');
    });

    it('maps seriesMaster type to isRecurringParent=true', async () => {
      const graphEvent = makeGraphEvent({ type: 'seriesMaster' });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.isRecurringParent).toBe(true);
    });

    it('maps singleInstance type to isRecurringParent=false', async () => {
      const graphEvent = makeGraphEvent({ type: 'singleInstance' });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.isRecurringParent).toBe(false);
    });

    it('maps recurringEventId from seriesMasterId', async () => {
      const graphEvent = makeGraphEvent({ seriesMasterId: 'parent-evt-id', type: 'occurrence' });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.recurringEventId).toBe('parent-evt-id');
    });
  });

  // ─── listEvents pagination ───────────────────────────────────────────────────

  describe('listEvents() pagination', () => {
    it('follows @odata.nextLink until no next link', async () => {
      const evt1 = makeGraphEvent({ id: 'evt-page1' });
      const evt2 = makeGraphEvent({ id: 'evt-page2' });

      fetchMock
        .mockResolvedValueOnce(
          mockJsonResponse({
            'value': [evt1],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events?$skiptoken=page2',
          }),
        )
        .mockResolvedValueOnce(
          mockJsonResponse({
            'value': [evt2],
            '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=final',
          }),
        );

      const result = await provider.listEvents({ calendarId: 'cal-1' });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.events).toHaveLength(2);
      expect(result.events[0]!.id).toBe('evt-page1');
      expect(result.events[1]!.id).toBe('evt-page2');
    });

    it('returns nextPageToken=null on final page and nextSyncToken=deltaLink', async () => {
      const evt = makeGraphEvent();
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          'value': [evt],
          '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=final',
        }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });

      expect(result.nextPageToken).toBeNull();
      expect(result.nextSyncToken).toBe('https://graph.microsoft.com/delta?token=final');
    });

    it('second page call follows nextLink directly', async () => {
      const evt1 = makeGraphEvent({ id: 'p1' });
      const evt2 = makeGraphEvent({ id: 'p2' });
      const nextLink = 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events?$skiptoken=page2';

      fetchMock
        .mockResolvedValueOnce(
          mockJsonResponse({
            'value': [evt1],
            '@odata.nextLink': nextLink,
          }),
        )
        .mockResolvedValueOnce(
          mockJsonResponse({
            'value': [evt2],
            '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=final',
          }),
        );

      await provider.listEvents({ calendarId: 'cal-1' });

      const secondCallUrl = (fetchMock.mock.calls[1] as [string, unknown])[0];
      expect(secondCallUrl).toBe(nextLink);
    });

    it('throws and does not fetch evil URL when @odata.nextLink points off-origin', async () => {
      const evilUrl = 'https://evil.com/steal?token=x';
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          'value': [makeGraphEvent({ id: 'evt-1' })],
          '@odata.nextLink': evilUrl,
        }),
      );

      await expect(provider.listEvents({ calendarId: 'cal-1' })).rejects.toThrow('Untrusted @odata.nextLink URL rejected');
      expect(fetchMock).toHaveBeenCalledOnce();
      const calledUrls = (fetchMock.mock.calls as [string, unknown][][]).map(c => c[0]);
      expect(calledUrls.every(u => !u?.includes('evil.com'))).toBe(true);
    });
  });

  // ─── listEvents with syncToken (delta URL) ──────────────────────────────────

  describe('listEvents() with syncToken', () => {
    it('calls the delta URL directly without extra params', async () => {
      const deltaUrl = 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/delta?$deltatoken=abc123';
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [], '@odata.deltaLink': deltaUrl }),
      );

      await provider.listEvents({ calendarId: 'cal-1', syncToken: deltaUrl });

      const [calledUrl] = fetchMock.mock.calls[0] as [string, unknown];
      expect(calledUrl).toBe(deltaUrl);
    });

    it('throws and does not fetch evil URL when syncToken (deltaLink) points off-origin', async () => {
      const evilSyncToken = 'https://evil.com/capture';

      await expect(provider.listEvents({ calendarId: 'cal-1', syncToken: evilSyncToken })).rejects.toThrow('Untrusted @odata.nextLink URL rejected');
      expect(fetchMock).not.toHaveBeenCalled();
      const calledUrls = (fetchMock.mock.calls as [string, unknown][][]).map(c => c[0]);
      expect(calledUrls.every(u => !u?.includes('evil.com'))).toBe(true);
    });
  });

  // ─── isCalcloakManaged ────────────────────────────────────────────────────────

  describe('isCalcloakManaged', () => {
    it('is true when event has the calcloak_managed extended property', async () => {
      const graphEvent = makeGraphEvent({
        singleValueExtendedProperties: [
          { id: MANAGED_PROPERTY_ID, value: 'true' },
        ],
      });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.isCalcloakManaged).toBe(true);
    });

    it('is false when event has no extended properties', async () => {
      const graphEvent = makeGraphEvent({ singleValueExtendedProperties: null });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.isCalcloakManaged).toBe(false);
    });

    it('is false when extended property has wrong value', async () => {
      const graphEvent = makeGraphEvent({
        singleValueExtendedProperties: [
          { id: MANAGED_PROPERTY_ID, value: 'false' },
        ],
      });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [graphEvent], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      const result = await provider.listEvents({ calendarId: 'cal-1' });
      expect(result.events[0]!.isCalcloakManaged).toBe(false);
    });
  });

  // ─── listInstances ───────────────────────────────────────────────────────────

  describe('listInstances()', () => {
    it('calls the instances endpoint with correct URL and time params', async () => {
      const instance = makeGraphEvent({ id: 'instance-1', type: 'occurrence' });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ value: [instance] }),
      );

      const result = await provider.listInstances({
        calendarId: 'cal-1',
        recurringEventId: 'evt-recur',
        timeMin: '2026-03-01T00:00:00Z',
        timeMax: '2026-03-31T00:00:00Z',
      });

      expect(fetchMock).toHaveBeenCalledOnce();
      const [url] = fetchMock.mock.calls[0] as [string, unknown];
      expect(url).toContain('cal-1');
      expect(url).toContain('evt-recur');
      expect(url).toContain('instances');
      expect(url).toContain('startDateTime');
      expect(url).toContain('endDateTime');
      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('instance-1');
    });

    it('requests only the event properties sync reads via $select', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse({ value: [] }));

      await provider.listInstances({
        calendarId: 'cal-1',
        recurringEventId: 'evt-recur',
        timeMin: '2026-03-01T00:00:00Z',
        timeMax: '2026-03-31T00:00:00Z',
      });

      const [url] = fetchMock.mock.calls[0] as [string, unknown];
      const select = new URL(url).searchParams.get('$select');
      // Hard-coded on purpose: widening what Calcloak reads from source calendars must be deliberate.
      expect(select).toBe('id,isAllDay,isCancelled,type,seriesMasterId,showAs,responseStatus,start,end');
      for (const field of ['subject', 'body', 'bodyPreview', 'attendees', 'location', 'organizer', 'onlineMeeting']) {
        expect(select!.split(',')).not.toContain(field);
      }
    });

    it('throws and does not fetch evil URL when @odata.nextLink points off-origin', async () => {
      const evilUrl = 'https://evil.com/steal?token=x';
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          'value': [makeGraphEvent({ id: 'inst-1', type: 'occurrence' })],
          '@odata.nextLink': evilUrl,
        }),
      );

      await expect(provider.listInstances({
        calendarId: 'cal-1',
        recurringEventId: 'evt-recur',
        timeMin: '2026-03-01T00:00:00Z',
        timeMax: '2026-03-31T00:00:00Z',
      })).rejects.toThrow('Untrusted @odata.nextLink URL rejected');
      expect(fetchMock).toHaveBeenCalledOnce();
      const calledUrls = (fetchMock.mock.calls as [string, unknown][][]).map(c => c[0]);
      expect(calledUrls.every(u => !u?.includes('evil.com'))).toBe(true);
    });
  });

  // ─── listCalendars ───────────────────────────────────────────────────────────

  describe('listCalendars()', () => {
    it('returns calendars from a single page', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          value: [{ id: 'cal-a', name: 'Work', canEdit: true, isDefaultCalendar: true }],
        }),
      );

      const result = await provider.listCalendars();

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(result).toHaveLength(1);
      expect(result[0]!.externalId).toBe('cal-a');
    });

    it('follows valid graph.microsoft.com @odata.nextLink across pages', async () => {
      fetchMock
        .mockResolvedValueOnce(
          mockJsonResponse({
            'value': [{ id: 'cal-p1', name: 'Page1Cal', canEdit: true }],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=pg2',
          }),
        )
        .mockResolvedValueOnce(
          mockJsonResponse({
            value: [{ id: 'cal-p2', name: 'Page2Cal', canEdit: false }],
          }),
        );

      const result = await provider.listCalendars();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result).toHaveLength(2);
    });

    it('throws and does not fetch evil URL when @odata.nextLink points off-origin', async () => {
      const evilUrl = 'https://evil.com/steal?token=x';
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          'value': [{ id: 'cal-a', name: 'Work', canEdit: true }],
          '@odata.nextLink': evilUrl,
        }),
      );

      await expect(provider.listCalendars()).rejects.toThrow('Untrusted @odata.nextLink URL rejected');
      expect(fetchMock).toHaveBeenCalledOnce();
      const calledUrls = (fetchMock.mock.calls as [string, unknown][][]).map(c => c[0]);
      expect(calledUrls.every(u => !u?.includes('evil.com'))).toBe(true);
    });
  });

  // ─── createBusyBlock ─────────────────────────────────────────────────────────

  describe('createBusyBlock()', () => {
    it('POSTs timed event with correct body and returns event id', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ id: 'new-evt-id', subject: 'Busy' }, 201),
      );

      const id = await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });

      expect(id).toBe('new-evt-id');
      expect(fetchMock).toHaveBeenCalledOnce();

      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain('cal-1');
      const body = JSON.parse(options.body as string) as Record<string, unknown>;
      expect(body['subject']).toBe('Busy');
      expect(body['showAs']).toBe('busy');
      expect(body['isAllDay']).toBe(false);
      expect((body['start'] as Record<string, string>)['dateTime']).toBe('2026-03-15T09:00:00Z');
      expect((body['start'] as Record<string, string>)['timeZone']).toBe('UTC');
      expect((body['end'] as Record<string, string>)['dateTime']).toBe('2026-03-15T10:00:00Z');
      const props = body['singleValueExtendedProperties'] as Array<Record<string, string>>;
      expect(props).toHaveLength(1);
      expect(props[0]!['id']).toBe(MANAGED_PROPERTY_ID);
      expect(props[0]!['value']).toBe('true');
    });

    it('POSTs all-day event with isAllDay=true and date fields', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ id: 'allday-evt-id' }, 201),
      );

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { date: '2026-03-20' },
        end: { date: '2026-03-21' },
      });

      const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(options.body as string) as Record<string, unknown>;
      expect(body['isAllDay']).toBe(true);
      expect((body['start'] as Record<string, string>)['date']).toBe('2026-03-20');
      expect((body['end'] as Record<string, string>)['date']).toBe('2026-03-21');
      expect(body['start']).not.toHaveProperty('dateTime');
    });

    it('writes calcloak_source_event_id as a second extended property when sourceEventId is provided', async () => {
      const SOURCE_PROP_ID = 'String {9c138124-b088-4893-84a6-fd6b475c6e0f} Name calcloak_source_event_id';
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ id: 'new-evt-id' }, 201),
      );

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
        sourceEventId: 'src-event-abc',
      });

      const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(options.body as string) as Record<string, unknown>;
      const props = body['singleValueExtendedProperties'] as Array<Record<string, string>>;
      expect(props).toHaveLength(2);
      const sourceProp = props.find(p => p['id'] === SOURCE_PROP_ID);
      expect(sourceProp).toBeDefined();
      expect(sourceProp!['value']).toBe('src-event-abc');
    });

    it('does not write calcloak_source_event_id when sourceEventId is absent', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ id: 'new-evt-id' }, 201),
      );

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });

      const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(options.body as string) as Record<string, unknown>;
      const props = body['singleValueExtendedProperties'] as Array<Record<string, string>>;
      expect(props).toHaveLength(1);
      expect(props[0]!['id']).toBe(MANAGED_PROPERTY_ID);
    });
  });

  // ─── updateBusyBlock ─────────────────────────────────────────────────────────

  describe('updateBusyBlock()', () => {
    it('PATCHes the event with updated times', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse({ id: 'evt-1' }));

      await provider.updateBusyBlock({
        calendarId: 'cal-1',
        eventId: 'evt-1',
        start: { dateTime: '2026-03-15T10:00:00Z' },
        end: { dateTime: '2026-03-15T11:00:00Z' },
        currentIsAllDay: false,
      });

      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain('evt-1');
      expect((options.method as string).toUpperCase()).toBe('PATCH');
    });

    it('throws EventTypeChangedError when all-day/timed format changes (timed to all-day)', async () => {
      const { EventTypeChangedError } = await import('../errors.js');

      await expect(
        provider.updateBusyBlock({
          calendarId: 'cal-1',
          eventId: 'evt-1',
          start: { date: '2026-03-20' },
          end: { date: '2026-03-21' },
          currentIsAllDay: false,
        }),
      ).rejects.toBeInstanceOf(EventTypeChangedError);

      // No HTTP calls — error is thrown before any API call
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws EventTypeChangedError when format changes (all-day to timed)', async () => {
      const { EventTypeChangedError } = await import('../errors.js');

      await expect(
        provider.updateBusyBlock({
          calendarId: 'cal-1',
          eventId: 'evt-1',
          start: { dateTime: '2026-03-20T09:00:00Z' },
          end: { dateTime: '2026-03-20T10:00:00Z' },
          currentIsAllDay: true,
        }),
      ).rejects.toBeInstanceOf(EventTypeChangedError);

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ─── deleteBusyBlock ─────────────────────────────────────────────────────────

  describe('deleteBusyBlock()', () => {
    it('sends DELETE and resolves on 204', async () => {
      fetchMock.mockResolvedValueOnce(mockNoBodyResponse(204));

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).resolves.toBeUndefined();

      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain('evt-1');
      expect((options.method as string).toUpperCase()).toBe('DELETE');
    });

    it('resolves without error on 404 (already deleted)', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'ErrorItemNotFound' } }, 404),
      );

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).resolves.toBeUndefined();
    });

    it('resolves without error on 410 Gone (resource already deleted)', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'ErrorItemNotFound' } }, 410),
      );

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).resolves.toBeUndefined();
    });

    it('throws GraphHttpError on 500', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { message: 'Internal Server Error' } }, 500),
      );

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).rejects.toThrow('Graph deleteBusyBlock error 500');
    });

    it('throws GraphHttpError on 403 (permission denied)', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { message: 'Access denied.' } }, 403),
      );

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).rejects.toThrow('Graph deleteBusyBlock error 403');
    });
  });

  // ─── listManagedEvents ────────────────────────────────────────────────────────

  describe('listManagedEvents()', () => {
    it('returns only events with calcloak_managed extended property', async () => {
      const managedEvt = makeGraphEvent({
        id: 'managed-1',
        singleValueExtendedProperties: [
          { id: MANAGED_PROPERTY_ID, value: 'true' },
        ],
      });
      const normalEvt = makeGraphEvent({ id: 'normal-1', singleValueExtendedProperties: null });

      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ value: [managedEvt, normalEvt] }),
      );

      const result = await provider.listManagedEvents({ calendarId: 'cal-1' });

      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('managed-1');
      expect(result[0]!.isCalcloakManaged).toBe(true);
    });

    it('includes $expand=singleValueExtendedProperties with both property IDs in the request', async () => {
      const SOURCE_PROP_ID = 'String {9c138124-b088-4893-84a6-fd6b475c6e0f} Name calcloak_source_event_id';
      fetchMock.mockResolvedValueOnce(mockJsonResponse({ value: [] }));

      await provider.listManagedEvents({ calendarId: 'cal-1' });

      const [url] = fetchMock.mock.calls[0] as [string, unknown];
      expect(url).toContain('expand');
      expect(url).toContain('singleValueExtendedProperties');
      const decoded = decodeURIComponent(url);
      expect(decoded).toContain(MANAGED_PROPERTY_ID);
      expect(decoded).toContain(SOURCE_PROP_ID);
    });

    it('reads calcloak_source_event_id from extended properties into sourceEventId', async () => {
      const SOURCE_PROP_ID = 'String {9c138124-b088-4893-84a6-fd6b475c6e0f} Name calcloak_source_event_id';
      const managedEvt = makeGraphEvent({
        id: 'managed-1',
        singleValueExtendedProperties: [
          { id: MANAGED_PROPERTY_ID, value: 'true' },
          { id: SOURCE_PROP_ID, value: 'original-src-event-id' },
        ],
      });

      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ value: [managedEvt] }),
      );

      const result = await provider.listManagedEvents({ calendarId: 'cal-1' });

      expect(result).toHaveLength(1);
      expect(result[0]!.sourceEventId).toBe('original-src-event-id');
    });

    it('returns sourceEventId=undefined when calcloak_source_event_id property is absent', async () => {
      const managedEvt = makeGraphEvent({
        id: 'managed-2',
        singleValueExtendedProperties: [
          { id: MANAGED_PROPERTY_ID, value: 'true' },
        ],
      });

      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ value: [managedEvt] }),
      );

      const result = await provider.listManagedEvents({ calendarId: 'cal-1' });

      expect(result).toHaveLength(1);
      expect(result[0]!.sourceEventId).toBeUndefined();
    });

    it('throws and does not fetch evil URL when @odata.nextLink points off-origin', async () => {
      const evilUrl = 'https://evil.com/steal?token=x';
      const managedEvt = makeGraphEvent({
        id: 'managed-3',
        singleValueExtendedProperties: [{ id: MANAGED_PROPERTY_ID, value: 'true' }],
      });
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({
          'value': [managedEvt],
          '@odata.nextLink': evilUrl,
        }),
      );

      await expect(provider.listManagedEvents({ calendarId: 'cal-1' })).rejects.toThrow('Untrusted @odata.nextLink URL rejected');
      expect(fetchMock).toHaveBeenCalledOnce();
      const calledUrls = (fetchMock.mock.calls as [string, unknown][][]).map(c => c[0]);
      expect(calledUrls.every(u => !u?.includes('evil.com'))).toBe(true);
    });
  });

  // ─── error handling ───────────────────────────────────────────────────────────

  describe('error handling', () => {
    it('throws a structured token error on 401', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse(
          { error: { code: 'InvalidAuthenticationToken', message: 'Access token expired.' } },
          401,
        ),
      );

      await expect(provider.listEvents({ calendarId: 'cal-1' })).rejects.toMatchObject({
        name: 'TokenExpiredError',
      });
    });

    it('throws PermissionError on 403 from listEvents (source path)', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'AccessDenied', message: 'Access denied.' } }, 403),
      );

      const { PermissionError } = await import('../errors.js');
      await expect(provider.listEvents({ calendarId: 'cal-1' })).rejects.toBeInstanceOf(PermissionError);
    });

    it('throws NotFoundError on 404 from listEvents (source calendar gone)', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'ResourceNotFound', message: 'Not found.' } }, 404),
      );

      const { NotFoundError } = await import('../errors.js');
      await expect(provider.listEvents({ calendarId: 'cal-1' })).rejects.toBeInstanceOf(NotFoundError);
    });

    it('throws SyncTokenExpiredError on 410 delta response', async () => {
      const deltaUrl = 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/delta?$deltatoken=expired';
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'SyncStateNotFound' } }, 410),
      );

      const { SyncTokenExpiredError } = await import('../errors.js');
      await expect(
        provider.listEvents({ calendarId: 'cal-1', syncToken: deltaUrl }),
      ).rejects.toBeInstanceOf(SyncTokenExpiredError);
    });

    it('wraps listEvents with withRetry for 429 handling', async () => {
      // withRetry is mocked — verify it is called
      mockWithRetry.mockImplementation((fn: () => Promise<unknown>) => fn());
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ 'value': [], '@odata.deltaLink': 'https://graph.microsoft.com/delta?token=x' }),
      );

      await provider.listEvents({ calendarId: 'cal-1' });
      expect(mockWithRetry).toHaveBeenCalled();
    });

    it('wraps createBusyBlock with withRetry', async () => {
      mockWithRetry.mockImplementation((fn: () => Promise<unknown>) => fn());
      fetchMock.mockResolvedValueOnce(mockJsonResponse({ id: 'new-evt' }, 201));

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });

      expect(mockWithRetry).toHaveBeenCalled();
    });
  });

  // ─── reauthorizeSubscription ──────────────────────────────────────────────

  describe('reauthorizeSubscription()', () => {
    it('sends POST to /subscriptions/{id}/reauthorize', async () => {
      fetchMock.mockResolvedValueOnce(mockNoBodyResponse(202));

      await provider.reauthorizeSubscription('sub-abc123');

      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://graph.microsoft.com/v1.0/subscriptions/sub-abc123/reauthorize');
      expect((options.method as string).toUpperCase()).toBe('POST');
    });

    it('resolves on 200', async () => {
      fetchMock.mockResolvedValueOnce(mockNoBodyResponse(200));
      await expect(provider.reauthorizeSubscription('sub-xyz')).resolves.toBeUndefined();
    });

    it('throws on non-OK response', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { message: 'Not found' } }, 404),
      );
      await expect(provider.reauthorizeSubscription('sub-bad')).rejects.toThrow();
    });

    it('wraps the call with withRetry', async () => {
      mockWithRetry.mockImplementation((fn: () => Promise<unknown>) => fn());
      fetchMock.mockResolvedValueOnce(mockNoBodyResponse(202));

      await provider.reauthorizeSubscription('sub-retry-test');

      expect(mockWithRetry).toHaveBeenCalled();
    });
  });

  // ─── TokensRefreshedCallback moved to types.ts ──────────────────────────────

  describe('TokensRefreshedCallback in types.ts', () => {
    it('is exported from types.ts', () => {
      // If TokensRefreshedCallback is not in types.ts, this import will fail at type-check time.
      // We test structural presence by using it as a type annotation:
      const cb: TokensRefreshedCallback = () => undefined;
      expect(typeof cb).toBe('function');
    });
  });

  // ─── deleteGraphSubscription (WB13) ──────────────────────────────────────────

  describe('deleteGraphSubscription()', () => {
    it('sends DELETE to the correct subscription URL', async () => {
      fetchMock.mockResolvedValueOnce(mockNoBodyResponse(204));

      await provider.deleteGraphSubscription('sub-to-delete');

      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://graph.microsoft.com/v1.0/subscriptions/sub-to-delete');
      expect((options.method as string).toUpperCase()).toBe('DELETE');
    });

    it('treats 404 as a no-op (already gone)', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'ResourceNotFound' } }, 404),
      );

      await expect(provider.deleteGraphSubscription('sub-already-gone')).resolves.toBeUndefined();
    });

    it('throws on non-404 error responses', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { message: 'Internal error' } }, 500),
      );

      await expect(provider.deleteGraphSubscription('sub-bad')).rejects.toThrow();
    });

    it('wraps the call with withRetry', async () => {
      mockWithRetry.mockImplementation((fn: () => Promise<unknown>) => fn());
      fetchMock.mockResolvedValueOnce(mockNoBodyResponse(204));

      await provider.deleteGraphSubscription('sub-retry-test');

      expect(mockWithRetry).toHaveBeenCalled();
    });
  });

  // ─── unsubscribeWebhook (WB13) ────────────────────────────────────────────────

  describe('unsubscribeWebhook()', () => {
    it('delegates to deleteGraphSubscription using externalSubscriptionId', async () => {
      fetchMock.mockResolvedValueOnce(mockNoBodyResponse(204));

      await provider.unsubscribeWebhook({ externalSubscriptionId: 'sub-123', resourceId: null });

      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain('sub-123');
    });

    it('treats 404 as a no-op (already gone)', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'ResourceNotFound' } }, 404),
      );

      await expect(
        provider.unsubscribeWebhook({ externalSubscriptionId: 'sub-gone', resourceId: null }),
      ).resolves.toBeUndefined();
    });
  });

  // covers scenario O.10 — GraphHttpError.retryAfter population
  describe('GraphHttpError.retryAfter propagation', () => {
    /** Build a mock fetch Response with a Retry-After header. */
    function mockResponseWithRetryAfter(status: number, retryAfter: string): Record<string, unknown> {
      return {
        ok: false,
        status,
        headers: {
          get: (name: string) => name.toLowerCase() === 'retry-after' ? retryAfter : null,
        },
        json: () => Promise.resolve({ error: { message: 'Too Many Requests' } }),
      };
    }

    it('listEvents — 429 with Retry-After header produces GraphHttpError with retryAfter set', async () => {
      fetchMock.mockResolvedValueOnce(mockResponseWithRetryAfter(429, '5'));

      // mockWithRetry passes through, so handleGraphResponse will throw
      let caughtErr: unknown;
      try {
        await provider.listEvents({ calendarId: 'cal-1' });
      }
      catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeInstanceOf(Error);
      expect((caughtErr as Record<string, unknown>)['retryAfter']).toBe('5');
    });

    it('createBusyBlock — 429 with Retry-After header produces GraphHttpError with retryAfter set', async () => {
      fetchMock.mockResolvedValueOnce(mockResponseWithRetryAfter(429, '10'));

      let caughtErr: unknown;
      try {
        await provider.createBusyBlock({
          calendarId: 'cal-1',
          start: { dateTime: '2026-03-10T14:00:00.000Z' },
          end: { dateTime: '2026-03-10T15:00:00.000Z' },
        });
      }
      catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeInstanceOf(Error);
      expect((caughtErr as Record<string, unknown>)['retryAfter']).toBe('10');
    });

    it('updateBusyBlock — 429 with Retry-After header produces GraphHttpError with retryAfter set', async () => {
      fetchMock.mockResolvedValueOnce(mockResponseWithRetryAfter(429, '3'));

      let caughtErr: unknown;
      try {
        await provider.updateBusyBlock({
          calendarId: 'cal-1',
          eventId: 'evt-1',
          start: { dateTime: '2026-03-10T14:00:00.000Z' },
          end: { dateTime: '2026-03-10T15:00:00.000Z' },
          currentIsAllDay: false,
        });
      }
      catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeInstanceOf(Error);
      expect((caughtErr as Record<string, unknown>)['retryAfter']).toBe('3');
    });

    it('deleteBusyBlock — 429 with Retry-After header produces GraphHttpError with retryAfter set', async () => {
      fetchMock.mockResolvedValueOnce(mockResponseWithRetryAfter(429, '1'));

      let caughtErr: unknown;
      try {
        await provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' });
      }
      catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeInstanceOf(Error);
      expect((caughtErr as Record<string, unknown>)['retryAfter']).toBe('1');
    });

    it('429 response WITHOUT Retry-After leaves retryAfter undefined on the error', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: () => null },
        json: () => Promise.resolve({ error: { message: 'Too Many Requests' } }),
      });

      let caughtErr: unknown;
      try {
        await provider.listEvents({ calendarId: 'cal-1' });
      }
      catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeInstanceOf(Error);
      expect((caughtErr as Record<string, unknown>)['retryAfter']).toBeUndefined();
    });
  });

  describe('busy block reminders', () => {
    it('creates busy blocks with reminders off', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse({ id: 'new-evt-id' }, 201));
      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });
      const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(options.body as string) as Record<string, unknown>;
      expect(body['isReminderOn']).toBe(false);
      expect(body).not.toHaveProperty('reminderMinutesBeforeStart');
    });

    it.each([
      [true, true],
      [false, false],
    ])('flags isReminderOn=%s as drift: %s', async (isReminderOn, expected) => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse({
        value: [{
          id: 'managed-1',
          isReminderOn,
          start: { dateTime: '2026-03-15T09:00:00', timeZone: 'UTC' },
          end: { dateTime: '2026-03-15T10:00:00', timeZone: 'UTC' },
          singleValueExtendedProperties: [{ id: MANAGED_PROPERTY_ID, value: 'true' }],
        }],
      }));
      const [event] = await provider.listManagedEvents({ calendarId: 'cal-1' });
      expect(event!.hasCustomReminders).toBe(expected);
    });
  });
});
