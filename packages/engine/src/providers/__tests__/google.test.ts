import { GaxiosError } from 'gaxios';
import type { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock googleapis before importing the provider
vi.mock('googleapis', () => {
  const mockInsert = vi.fn();
  const mockList = vi.fn();
  const mockPatch = vi.fn();
  const mockDelete = vi.fn();
  const mockChannelsStop = vi.fn();
  const mockInstances = vi.fn();
  return {
    google: {
      calendar: () => ({
        events: {
          insert: mockInsert,
          list: mockList,
          patch: mockPatch,
          delete: mockDelete,
          instances: mockInstances,
        },
        channels: {
          stop: mockChannelsStop,
        },
      }),
    },
    __mockInsert: mockInsert,
    __mockList: mockList,
    __mockPatch: mockPatch,
    __mockDelete: mockDelete,
    __mockChannelsStop: mockChannelsStop,
    __mockInstances: mockInstances,
  };
});

vi.mock('../../lib/retry.js', () => ({
  withRetry: vi.fn().mockImplementation((fn: () => Promise<unknown>) => fn()),
}));

const { GoogleCalendarProvider } = await import('../google.js');
const googlapisMod = await import('googleapis') as unknown as {
  __mockInsert: ReturnType<typeof vi.fn>;
  __mockList: ReturnType<typeof vi.fn>;
  __mockPatch: ReturnType<typeof vi.fn>;
  __mockDelete: ReturnType<typeof vi.fn>;
  __mockChannelsStop: ReturnType<typeof vi.fn>;
  __mockInstances: ReturnType<typeof vi.fn>;
};
const mockInsert = googlapisMod.__mockInsert;
const mockList = googlapisMod.__mockList;
const mockPatch = googlapisMod.__mockPatch;
const mockDelete = googlapisMod.__mockDelete;
const mockChannelsStop = googlapisMod.__mockChannelsStop;
const mockInstances = googlapisMod.__mockInstances;

function makeOAuth2Client() {
  return { on: vi.fn() } as unknown as OAuth2Client;
}

describe('GoogleCalendarProvider', () => {
  let provider: InstanceType<typeof GoogleCalendarProvider>;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new GoogleCalendarProvider(makeOAuth2Client());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ─── createBusyBlock — calcloak_source_event_id ───────────────────────────────

  describe('createBusyBlock() — calcloak_source_event_id', () => {
    it('writes calcloak_source_event_id in extendedProperties when sourceEventId is provided', async () => {
      mockInsert.mockResolvedValueOnce({ data: { id: 'new-evt-id' } });

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
        sourceEventId: 'src-event-xyz',
      });

      expect(mockInsert).toHaveBeenCalledOnce();
      const callArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: { extendedProperties: { private: Record<string, string> } } }]>)[0]?.[0];
      const privateProps = callArg?.requestBody?.extendedProperties?.private;
      expect(privateProps).toBeDefined();
      expect(privateProps!['calcloak_managed']).toBe('true');
      expect(privateProps!['calcloak_source_event_id']).toBe('src-event-xyz');
    });

    it('does not write calcloak_source_event_id when sourceEventId is absent', async () => {
      mockInsert.mockResolvedValueOnce({ data: { id: 'new-evt-id' } });

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });

      const callArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: { extendedProperties: { private: Record<string, string> } } }]>)[0]?.[0];
      const privateProps = callArg?.requestBody?.extendedProperties?.private;
      expect(privateProps).toBeDefined();
      expect(privateProps!['calcloak_managed']).toBe('true');
      expect(privateProps!['calcloak_source_event_id']).toBeUndefined();
    });
  });

  // ─── createBusyBlock — busyBlockType / eventType ─────────────────────────────

  describe('createBusyBlock() — busyBlockType / eventType', () => {
    it('sets eventType=outOfOffice and outOfOfficeProperties when busyBlockType=outOfOffice', async () => {
      mockInsert.mockResolvedValueOnce({ data: { id: 'ooo-evt-id' } });

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
        busyBlockType: 'outOfOffice',
      });

      const callArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: Record<string, unknown> }]>)[0]?.[0];
      expect(callArg?.requestBody?.['eventType']).toBe('outOfOffice');
      expect(callArg?.requestBody?.['outOfOfficeProperties']).toEqual({ autoDeclineMode: 'declineNone' });
      expect(callArg?.requestBody?.['focusTimeProperties']).toBeUndefined();
    });

    it('sets eventType=focusTime and focusTimeProperties when busyBlockType=focusTime', async () => {
      mockInsert.mockResolvedValueOnce({ data: { id: 'focus-evt-id' } });

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
        busyBlockType: 'focusTime',
      });

      const callArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: Record<string, unknown> }]>)[0]?.[0];
      expect(callArg?.requestBody?.['eventType']).toBe('focusTime');
      expect(callArg?.requestBody?.['focusTimeProperties']).toEqual({ autoDeclineMode: 'declineNone' });
      expect(callArg?.requestBody?.['outOfOfficeProperties']).toBeUndefined();
    });

    it('does not set eventType when busyBlockType=default', async () => {
      mockInsert.mockResolvedValueOnce({ data: { id: 'default-evt-id' } });

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
        busyBlockType: 'default',
      });

      const callArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: Record<string, unknown> }]>)[0]?.[0];
      expect(callArg?.requestBody?.['eventType']).toBeUndefined();
    });

    it('does not set eventType when busyBlockType is absent', async () => {
      mockInsert.mockResolvedValueOnce({ data: { id: 'no-type-evt-id' } });

      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });

      const callArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: Record<string, unknown> }]>)[0]?.[0];
      expect(callArg?.requestBody?.['eventType']).toBeUndefined();
    });

    it('falls back to default block on 400 with eventType-unsupported reason when busyBlockType=outOfOffice', async () => {
      const gaxErr = new GaxiosError('Bad Request', {});
      gaxErr.status = 400;
      gaxErr.response = { data: { error: { message: 'Invalid value for: eventType', errors: [{ reason: 'invalidEventType' }] } } } as typeof gaxErr.response;
      mockInsert
        .mockRejectedValueOnce(gaxErr)
        .mockResolvedValueOnce({ data: { id: 'fallback-evt-id' } });

      const result = await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
        busyBlockType: 'outOfOffice',
      });

      expect(result).toBe('fallback-evt-id');
      expect(mockInsert).toHaveBeenCalledTimes(2);
      // Second call must not have eventType
      const secondCallArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: Record<string, unknown> }]>)[1]?.[0];
      expect(secondCallArg?.requestBody?.['eventType']).toBeUndefined();
    });

    it('does NOT fall back on 400 whose error is unrelated to eventType — rethrows without second insert', async () => {
      const gaxErr = new GaxiosError('Bad Request', {});
      gaxErr.status = 400;
      gaxErr.response = { data: { error: { message: 'The requested identifier does not exist.', errors: [{ reason: 'notFound' }] } } } as typeof gaxErr.response;
      mockInsert.mockRejectedValueOnce(gaxErr);

      await expect(
        provider.createBusyBlock({
          calendarId: 'cal-1',
          start: { dateTime: '2026-03-15T09:00:00Z' },
          end: { dateTime: '2026-03-15T10:00:00Z' },
          busyBlockType: 'outOfOffice',
        }),
      ).rejects.toBeInstanceOf(GaxiosError);

      expect(mockInsert).toHaveBeenCalledTimes(1);
    });

    it('does NOT fall back on 403 — rethrows', async () => {
      const gaxErr = new GaxiosError('Forbidden', {});
      gaxErr.status = 403;
      mockInsert.mockRejectedValueOnce(gaxErr);

      await expect(
        provider.createBusyBlock({
          calendarId: 'cal-1',
          start: { dateTime: '2026-03-15T09:00:00Z' },
          end: { dateTime: '2026-03-15T10:00:00Z' },
          busyBlockType: 'outOfOffice',
        }),
      ).rejects.toBeInstanceOf(GaxiosError);

      expect(mockInsert).toHaveBeenCalledTimes(1);
    });

    it('does NOT fall back on 429 — rethrows', async () => {
      const gaxErr = new GaxiosError('Too Many Requests', {});
      gaxErr.status = 429;
      mockInsert.mockRejectedValueOnce(gaxErr);

      await expect(
        provider.createBusyBlock({
          calendarId: 'cal-1',
          start: { dateTime: '2026-03-15T09:00:00Z' },
          end: { dateTime: '2026-03-15T10:00:00Z' },
          busyBlockType: 'focusTime',
        }),
      ).rejects.toBeInstanceOf(GaxiosError);

      expect(mockInsert).toHaveBeenCalledTimes(1);
    });

    it('does NOT fall back when busyBlockType=default and 400 occurs — rethrows', async () => {
      const gaxErr = new GaxiosError('Bad Request', {});
      gaxErr.status = 400;
      mockInsert.mockRejectedValueOnce(gaxErr);

      await expect(
        provider.createBusyBlock({
          calendarId: 'cal-1',
          start: { dateTime: '2026-03-15T09:00:00Z' },
          end: { dateTime: '2026-03-15T10:00:00Z' },
          busyBlockType: 'default',
        }),
      ).rejects.toBeInstanceOf(GaxiosError);

      expect(mockInsert).toHaveBeenCalledTimes(1);
    });
  });

  // ─── unsubscribeWebhook ──────────────────────────────────────────────────────

  // ─── listEvents — 403/404 error classification ────────────────────────────

  describe('source event field allowlist', () => {
    // Hard-coded on purpose: widening what Calcloak reads from source calendars must be a
    // deliberate change to these expectations (and to the Privacy Policy), never a side effect.
    const EXPECTED_EVENT_FIELDS = 'id,start(date,dateTime),end(date,dateTime),status,transparency,extendedProperties/private,recurrence,recurringEventId';
    const PERSONAL_FIELDS = ['summary', 'description', 'attendees', 'location', 'organizer', 'creator', 'conferenceData', 'attachments'];

    it('listEvents requests only the fields sync reads, plus paging and sync tokens', async () => {
      mockList.mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'tok' } });

      await provider.listEvents({ calendarId: 'cal-1', timeMin: '2026-01-01T00:00:00Z', timeMax: '2026-02-01T00:00:00Z', singleEvents: false });

      const args = mockList.mock.calls[0]![0] as { fields?: string };
      expect(args.fields).toBe(`items(${EXPECTED_EVENT_FIELDS}),nextPageToken,nextSyncToken`);
      for (const field of PERSONAL_FIELDS) {
        expect(args.fields).not.toContain(field);
      }
    });

    it('listEvents keeps the field restriction on incremental (syncToken) calls', async () => {
      mockList.mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'tok2' } });

      const result = await provider.listEvents({ calendarId: 'cal-1', syncToken: 'tok' });

      const args = mockList.mock.calls[0]![0] as { fields?: string };
      expect(args.fields).toBe(`items(${EXPECTED_EVENT_FIELDS}),nextPageToken,nextSyncToken`);
      expect(result.nextSyncToken).toBe('tok2');
    });

    it('listInstances requests only the fields sync reads, plus the page token', async () => {
      mockInstances.mockResolvedValueOnce({ data: { items: [] } });

      await provider.listInstances({ calendarId: 'cal-1', recurringEventId: 'rec-1', timeMin: '2026-01-01T00:00:00Z', timeMax: '2026-02-01T00:00:00Z' });

      const args = mockInstances.mock.calls[0]![0] as { fields?: string };
      expect(args.fields).toBe(`items(${EXPECTED_EVENT_FIELDS}),nextPageToken`);
      for (const field of PERSONAL_FIELDS) {
        expect(args.fields).not.toContain(field);
      }
    });

    it('still maps managed-block markers from the restricted extendedProperties', async () => {
      mockList.mockResolvedValueOnce({
        data: {
          items: [{
            id: 'evt-1',
            start: { dateTime: '2026-01-05T10:00:00Z' },
            end: { dateTime: '2026-01-05T11:00:00Z' },
            status: 'confirmed',
            extendedProperties: { private: { calcloak_managed: 'true', calcloak_source_event_id: 'src-1' } },
          }],
        },
      });

      const result = await provider.listEvents({ calendarId: 'cal-1' });

      expect(result.events[0]).toMatchObject({ id: 'evt-1', isCalcloakManaged: true, sourceEventId: 'src-1', summary: null });
    });
  });

  describe('listEvents() — 403 / 404 classification', () => {
    it('throws PermissionError when listEvents returns HTTP 403', async () => {
      const err = new GaxiosError('Forbidden', {});
      err.status = 403;
      mockList.mockRejectedValueOnce(err);

      const { PermissionError: PE } = await import('../errors.js');
      await expect(
        provider.listEvents({ calendarId: 'cal-1' }),
      ).rejects.toBeInstanceOf(PE);
    });

    it('throws NotFoundError when listEvents returns HTTP 404', async () => {
      const err = new GaxiosError('Not Found', {});
      err.status = 404;
      mockList.mockRejectedValueOnce(err);

      const { NotFoundError: NE } = await import('../errors.js');
      await expect(
        provider.listEvents({ calendarId: 'cal-1' }),
      ).rejects.toBeInstanceOf(NE);
    });

    it('does NOT throw PermissionError from updateBusyBlock on 403 — propagates raw GaxiosError', async () => {
      // updateBusyBlock is destination-only and has no 403 classification; it rethrows the raw error.
      const gaxErr = new GaxiosError('Forbidden', {});
      gaxErr.status = 403;
      mockPatch.mockRejectedValueOnce(gaxErr);

      const { PermissionError: PE } = await import('../errors.js');
      await expect(
        provider.updateBusyBlock({
          calendarId: 'cal-dst',
          eventId: 'evt-1',
          start: { dateTime: '2026-03-15T09:00:00Z' },
          end: { dateTime: '2026-03-15T10:00:00Z' },
          currentIsAllDay: false,
        }),
      ).rejects.toSatisfy((e: unknown) => !(e instanceof PE) && e instanceof GaxiosError);
    });

    it('does NOT throw PermissionError from listEvents on 403 with quota reason — propagates raw GaxiosError', async () => {
      // Google quota 403 must not become PermissionError (transient, not structural)
      const quotaErr = new GaxiosError('Quota Exceeded', {});
      quotaErr.status = 403;
      (quotaErr as unknown as { response: unknown }).response = {
        data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
      };
      mockList.mockRejectedValueOnce(quotaErr);

      const { PermissionError: PE } = await import('../errors.js');
      await expect(
        provider.listEvents({ calendarId: 'cal-1' }),
      ).rejects.toSatisfy((e: unknown) => !(e instanceof PE) && e instanceof GaxiosError);
    });

    it('DOES throw PermissionError from listEvents on 403 with a non-quota reason', async () => {
      const permErr = new GaxiosError('Forbidden', {});
      permErr.status = 403;
      (permErr as unknown as { response: unknown }).response = {
        data: { error: { errors: [{ reason: 'insufficientPermissions' }] } },
      };
      mockList.mockRejectedValueOnce(permErr);

      const { PermissionError: PE } = await import('../errors.js');
      await expect(
        provider.listEvents({ calendarId: 'cal-1' }),
      ).rejects.toBeInstanceOf(PE);
    });

    it('DOES throw PermissionError from listEvents on 403 with no reason (absent error object)', async () => {
      const permErr = new GaxiosError('Forbidden', {});
      permErr.status = 403;
      // no response.data.error set
      mockList.mockRejectedValueOnce(permErr);

      const { PermissionError: PE } = await import('../errors.js');
      await expect(
        provider.listEvents({ calendarId: 'cal-1' }),
      ).rejects.toBeInstanceOf(PE);
    });
  });

  describe('unsubscribeWebhook()', () => {
    it('calls channels.stop with externalSubscriptionId and resourceId', async () => {
      mockChannelsStop.mockResolvedValueOnce({ data: {} });

      await provider.unsubscribeWebhook({ externalSubscriptionId: 'ch-123', resourceId: 'res-456' });

      expect(mockChannelsStop).toHaveBeenCalledOnce();
      const callArg = (mockChannelsStop.mock.calls as unknown as Array<[{ requestBody: { id: string; resourceId: string } }]>)[0]?.[0];
      expect(callArg?.requestBody?.id).toBe('ch-123');
      expect(callArg?.requestBody?.resourceId).toBe('res-456');
    });

    it('resolves without throwing when channels.stop rejects with a 404 GaxiosError', async () => {
      const err = new GaxiosError('Not Found', {});
      err.status = 404;
      mockChannelsStop.mockRejectedValueOnce(err);

      await expect(provider.unsubscribeWebhook({ externalSubscriptionId: 'ch-gone', resourceId: null })).resolves.toBeUndefined();
    });

    it('re-throws when channels.stop rejects with a non-404 GaxiosError', async () => {
      const err = new GaxiosError('Internal Server Error', {});
      err.status = 500;
      mockChannelsStop.mockRejectedValueOnce(err);

      await expect(provider.unsubscribeWebhook({ externalSubscriptionId: 'ch-err', resourceId: null })).rejects.toThrow(GaxiosError);
    });
  });

  // ─── mapEvent — calcloak_source_event_id read-back ────────────────────────────

  describe('listManagedEvents() — sourceEventId read-back', () => {
    it('reads calcloak_source_event_id from extendedProperties into sourceEventId', async () => {
      mockList.mockResolvedValueOnce({
        data: {
          items: [
            {
              id: 'managed-1',
              extendedProperties: {
                private: {
                  calcloak_managed: 'true',
                  calcloak_source_event_id: 'original-src-event-id',
                },
              },
            },
          ],
          nextPageToken: null,
        },
      });

      const result = await provider.listManagedEvents({ calendarId: 'cal-1' });

      expect(result).toHaveLength(1);
      expect(result[0]!.sourceEventId).toBe('original-src-event-id');
    });

    it('returns sourceEventId=undefined when calcloak_source_event_id is absent', async () => {
      mockList.mockResolvedValueOnce({
        data: {
          items: [
            {
              id: 'managed-2',
              extendedProperties: {
                private: {
                  calcloak_managed: 'true',
                },
              },
            },
          ],
          nextPageToken: null,
        },
      });

      const result = await provider.listManagedEvents({ calendarId: 'cal-1' });

      expect(result).toHaveLength(1);
      expect(result[0]!.sourceEventId).toBeUndefined();
    });
  });

  describe('busy block reminders', () => {
    it('creates busy blocks with no reminders', async () => {
      mockInsert.mockResolvedValueOnce({ data: { id: 'new-evt-id' } });
      await provider.createBusyBlock({
        calendarId: 'cal-1',
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });
      const callArg = (mockInsert.mock.calls as unknown as Array<[{ requestBody: { reminders: unknown } }]>)[0]?.[0];
      expect(callArg?.requestBody.reminders).toEqual({ useDefault: false, overrides: [] });
    });

    it('clears reminders when reverting a busy block', async () => {
      mockPatch.mockResolvedValueOnce({ data: {} });
      await provider.updateBusyBlock({
        calendarId: 'cal-1',
        eventId: 'evt-1',
        currentIsAllDay: false,
        start: { dateTime: '2026-03-15T09:00:00Z' },
        end: { dateTime: '2026-03-15T10:00:00Z' },
      });
      const callArg = (mockPatch.mock.calls as unknown as Array<[{ requestBody: { reminders: unknown } }]>)[0]?.[0];
      expect(callArg?.requestBody.reminders).toEqual({ useDefault: false, overrides: [] });
    });

    it.each([
      [{ useDefault: true }, true],
      [{ useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] }, true],
      [{ useDefault: false }, false],
      [undefined, false],
    ])('flags reminders %j as drift: %s', async (reminders, expected) => {
      mockList.mockResolvedValueOnce({
        data: {
          items: [{ id: 'managed-1', reminders, extendedProperties: { private: { calcloak_managed: 'true' } } }],
          nextPageToken: null,
        },
      });
      const [event] = await provider.listManagedEvents({ calendarId: 'cal-1' });
      expect(event!.hasCustomReminders).toBe(expected);
    });
  });

  // ─── deleteBusyBlock ─────────────────────────────────────────────────────────

  describe('deleteBusyBlock()', () => {
    it('resolves without throwing on 404 (already deleted)', async () => {
      const err = new GaxiosError('Not Found', {});
      err.status = 404;
      mockDelete.mockRejectedValueOnce(err);

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).resolves.toBeUndefined();
    });

    it('resolves without throwing on 410 Gone (resource has been deleted)', async () => {
      const err = new GaxiosError('Gone', {});
      err.status = 410;
      mockDelete.mockRejectedValueOnce(err);

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).resolves.toBeUndefined();
    });

    it('re-throws on 500', async () => {
      const err = new GaxiosError('Internal Server Error', {});
      err.status = 500;
      mockDelete.mockRejectedValueOnce(err);

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).rejects.toThrow(GaxiosError);
    });

    it('re-throws on 403', async () => {
      const err = new GaxiosError('Forbidden', {});
      err.status = 403;
      mockDelete.mockRejectedValueOnce(err);

      await expect(provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' })).rejects.toThrow(GaxiosError);
    });
  });
});
