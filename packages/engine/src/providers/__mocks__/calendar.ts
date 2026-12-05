import { vi } from 'vitest';

import type { CalendarProvider } from '../types.js';

export type MockCalendarProvider = {
  [K in keyof CalendarProvider]: ReturnType<typeof vi.fn>;
};

export function createMockCalendarProvider(): MockCalendarProvider {
  return {
    listCalendars: vi.fn().mockResolvedValue([]),
    listEvents: vi.fn().mockResolvedValue({
      events: [],
      nextSyncToken: null,
      nextPageToken: null,
    }),
    listInstances: vi.fn().mockResolvedValue([]),
    createBusyBlock: vi.fn().mockResolvedValue('mock-destination-event-id'),
    updateBusyBlock: vi.fn().mockResolvedValue(undefined),
    deleteBusyBlock: vi.fn().mockResolvedValue(undefined),
    listManagedEvents: vi.fn().mockResolvedValue([]),
    unsubscribeWebhook: vi.fn().mockResolvedValue(undefined),
  };
}
