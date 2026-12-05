/**
 * Edge cases for MicrosoftCalendarProvider: pagination, error types, delete logging and
 * block-type changes. Complements microsoft.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockWithRetry = vi.fn();
vi.mock('../../lib/retry.js', () => ({
  withRetry: mockWithRetry,
}));

const { MicrosoftCalendarProvider } = await import('../microsoft.js');

function makeGraphEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'evt-1',
    subject: 'Meeting',
    isAllDay: false,
    isCancelled: false,
    type: 'occurrence',
    seriesMasterId: 'parent-id',
    showAs: 'busy',
    responseStatus: { response: 'accepted' },
    start: { dateTime: '2026-03-10T14:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-03-10T15:00:00.0000000', timeZone: 'UTC' },
    singleValueExtendedProperties: null,
    ...overrides,
  };
}

function mockJsonResponse(body: unknown, status = 200): Record<string, unknown> {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

describe('MicrosoftCalendarProvider — edge cases', () => {
  let provider: InstanceType<typeof MicrosoftCalendarProvider>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockWithRetry.mockImplementation((fn: () => Promise<unknown>) => fn());
    provider = new MicrosoftCalendarProvider('test-access-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  // ─── listInstances pagination ─────────────────────────────────────

  describe('listInstances() pagination', () => {
    it('follows @odata.nextLink until no next link and returns all instances', async () => {
      const inst1 = makeGraphEvent({ id: 'inst-page1' });
      const inst2 = makeGraphEvent({ id: 'inst-page2' });

      fetchMock
        .mockResolvedValueOnce(
          mockJsonResponse({
            'value': [inst1],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/parent-id/instances?$skiptoken=page2',
          }),
        )
        .mockResolvedValueOnce(
          mockJsonResponse({
            value: [inst2],
          }),
        );

      const result = await provider.listInstances({
        calendarId: 'cal-1',
        recurringEventId: 'parent-id',
        timeMin: '2026-03-01T00:00:00Z',
        timeMax: '2026-03-31T00:00:00Z',
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result).toHaveLength(2);
      expect(result[0]!.id).toBe('inst-page1');
      expect(result[1]!.id).toBe('inst-page2');
    });

    it('uses the @odata.nextLink URL for the second page call', async () => {
      const inst1 = makeGraphEvent({ id: 'inst-1' });
      const inst2 = makeGraphEvent({ id: 'inst-2' });
      const nextLink = 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/parent-id/instances?$skiptoken=page2';

      fetchMock
        .mockResolvedValueOnce(mockJsonResponse({ 'value': [inst1], '@odata.nextLink': nextLink }))
        .mockResolvedValueOnce(mockJsonResponse({ value: [inst2] }));

      await provider.listInstances({
        calendarId: 'cal-1',
        recurringEventId: 'parent-id',
        timeMin: '2026-03-01T00:00:00Z',
        timeMax: '2026-03-31T00:00:00Z',
      });

      const secondCallUrl = (fetchMock.mock.calls[1] as [string, unknown])[0];
      expect(secondCallUrl).toBe(nextLink);
    });

    it('returns single-page results unchanged', async () => {
      const inst1 = makeGraphEvent({ id: 'inst-solo' });
      fetchMock.mockResolvedValueOnce(mockJsonResponse({ value: [inst1] }));

      const result = await provider.listInstances({
        calendarId: 'cal-1',
        recurringEventId: 'parent-id',
        timeMin: '2026-03-01T00:00:00Z',
        timeMax: '2026-03-31T00:00:00Z',
      });

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('inst-solo');
    });
  });

  // ─── TokenExpiredError in errors.ts ────────────────────────────────

  describe('TokenExpiredError in errors.ts', () => {
    it('is exported from src/providers/errors.ts', async () => {
      const errors = await import('../errors.js');
      expect(typeof errors.TokenExpiredError).toBe('function');
    });

    it('is exported from src/providers/index.ts', async () => {
      const barrel = await import('../index.js');
      expect(typeof (barrel as Record<string, unknown>)['TokenExpiredError']).toBe('function');
    });

    it('is thrown as the same class from both the barrel and the provider', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse(
          { error: { code: 'InvalidAuthenticationToken' } },
          401,
        ),
      );

      const { TokenExpiredError } = await import('../errors.js');
      await expect(provider.listEvents({ calendarId: 'cal-1' })).rejects.toBeInstanceOf(TokenExpiredError);
    });
  });

  // ─── deleteBusyBlock error logging ─────────────────────────────────

  describe('deleteBusyBlock() error logging', () => {
    it('throws when Graph returns a non-404 error', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'GeneralException' } }, 500),
      );

      await expect(
        provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' }),
      ).rejects.toMatchObject({ name: 'GraphHttpError' });
    });

    it('throws TokenExpiredError on 401', async () => {
      fetchMock.mockResolvedValueOnce(
        mockJsonResponse({ error: { code: 'InvalidAuthenticationToken' } }, 401),
      );

      const { TokenExpiredError } = await import('../errors.js');
      await expect(
        provider.deleteBusyBlock({ calendarId: 'cal-1', eventId: 'evt-1' }),
      ).rejects.toBeInstanceOf(TokenExpiredError);
    });
  });

  // ─── updateBusyBlock type-change throws EventTypeChangedError ────────

  describe('updateBusyBlock() type-change safety net', () => {
    it('throws EventTypeChangedError on type change (timed to all-day) — consistent with Google', async () => {
      const { EventTypeChangedError } = await import('../errors.js');

      await expect(
        provider.updateBusyBlock({
          calendarId: 'cal-1',
          eventId: 'evt-old',
          start: { date: '2026-03-20' },
          end: { date: '2026-03-21' },
          currentIsAllDay: false,
        }),
      ).rejects.toBeInstanceOf(EventTypeChangedError);

      // No HTTP calls — updateBusyBlock throws before making any request.
      // This is a defensive safety net; the engine takes the delete+create path
      // for type changes rather than relying on updateBusyBlock to detect them.
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
