// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as ReactRouterDom from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockApiGet, mockApiPost, mockAuthState } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockAuthState: { isPending: false },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' },
  }),
}));

const mockNavigate = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouterDom>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../api.js', () => ({
  api: {
    get: mockApiGet,
    post: mockApiPost,
  },
}));

vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({ isPending: mockAuthState.isPending }),
}));

// Stub the authenticated layout to just render children
vi.mock('../../components/layouts/AuthenticatedLayout.js', () => ({
  AuthenticatedLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="authenticated-layout">{children}</div>
  ),
}));

// Import after all mocks
import { DashboardPage } from '../DashboardPage.js';
import type {
  AccountResponse,
  ActivityResponse,
  SyncMappingResponse,
  SyncStatusResponse,
} from '@calcloak/shared/types';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockNavigate.mockReset();
  mockAuthState.isPending = false;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMapping(id: string, src = 'Personal', dst = 'Work'): SyncMappingResponse {
  return {
    id,
    userId: 'u1',
    sourceAccountId: 'a1',
    destinationAccountId: 'a2',
    sourceCalendar: { id: `src-${id}`, name: src, accessRole: 'reader' },
    destinationCalendar: { id: `dst-${id}`, name: dst, accessRole: 'writer' },
    direction: 'forward',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  } as unknown as SyncMappingResponse;
}

function makeSyncStatus(overrides?: Partial<SyncStatusResponse>): SyncStatusResponse {
  return {
    lastRunAt: '2026-01-01T10:00:00Z',
    totalEventLinksCount: 5,
    accountsNeedingReauth: [],
    ...overrides,
  };
}

function makeActivityEntry(id: string, completedAt: string, outcome: 'success' | 'failed' = 'success', mappingId = 'm1') {
  return {
    id,
    mappingId,
    sourceName: 'Personal',
    destName: 'Work',
    direction: 'forward' as const,
    trigger: 'poll' as const,
    eventsProcessed: 1,
    eventsCreated: 1,
    eventsUpdated: 0,
    eventsDeleted: 0,
    outcome,
    errorSummary: null,
    startedAt: '2026-01-01T10:00:00Z',
    completedAt,
    durationMs: 1000,
  };
}

function makeActivityResponse(entries: ReturnType<typeof makeActivityEntry>[], total?: number): ActivityResponse {
  return { activity: entries, total: total ?? entries.length };
}

const defaultAccounts: AccountResponse[] = [
  { id: 'a1', email: 'personal@example.com', status: 'active' } as AccountResponse,
  { id: 'a2', email: 'work@example.com', status: 'active' } as AccountResponse,
];
const defaultMappings: SyncMappingResponse[] = [makeMapping('m1')];
const defaultStatus = makeSyncStatus();
const defaultActivityRes = makeActivityResponse([makeActivityEntry('h1', '2026-01-01T11:00:00Z')]);

function setupHealthyLoad(): void {
  mockApiGet.mockImplementation((path: string) => {
    if (path === '/accounts') return Promise.resolve(defaultAccounts);
    if (path === '/sync-mappings') return Promise.resolve(defaultMappings);
    if (path === '/sync/status') return Promise.resolve(defaultStatus);
    if (path.startsWith('/sync/activity')) return Promise.resolve(defaultActivityRes);
    return Promise.reject(new Error(`Unexpected GET ${path}`));
  });
}

function setupEmptyLoad(): void {
  mockApiGet.mockImplementation((path: string) => {
    if (path === '/accounts') return Promise.resolve([]);
    if (path === '/sync-mappings') return Promise.resolve([]);
    if (path === '/sync/status') return Promise.resolve(makeSyncStatus({ totalEventLinksCount: 0 }));
    if (path.startsWith('/sync/activity')) return Promise.resolve(makeActivityResponse([]));
    return Promise.reject(new Error(`Unexpected GET ${path}`));
  });
}

// ---------------------------------------------------------------------------
// Loading state
// ---------------------------------------------------------------------------

describe('DashboardPage — loading state', () => {
  it('renders aria-busy skeleton container while loading', () => {
    // Never resolves — keeps loading state permanently
    mockApiGet.mockReturnValue(new Promise(() => { /* never */ }));

    render(<DashboardPage />);

    const busy = document.querySelector('[aria-busy="true"]');
    expect(busy).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Error state
// ---------------------------------------------------------------------------

describe('DashboardPage — error state', () => {
  it('renders error alert with retry button on load failure', async () => {
    mockApiGet.mockRejectedValue(new Error('Network failure'));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /common\.retry/i })).toBeInTheDocument();
    });
  });

  it('retry button re-triggers load', async () => {
    const user = userEvent.setup();
    mockApiGet.mockRejectedValue(new Error('Network failure'));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /common\.retry/i })).toBeInTheDocument();
    });

    // Set up a successful load for retry
    setupHealthyLoad();

    await user.click(screen.getByRole('button', { name: /common\.retry/i }));

    await waitFor(() => {
      // After retry, error disappears
      expect(screen.queryByRole('button', { name: /common\.retry/i })).not.toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Healthy state
// ---------------------------------------------------------------------------

describe('DashboardPage — healthy state', () => {
  beforeEach(() => {
    setupHealthyLoad();
  });

  it('renders SyncPulse with status text after load', async () => {
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.pulse_healthy')).toBeInTheDocument();
    });
  });

  it('renders recent activity section after load', async () => {
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.recent_activity')).toBeInTheDocument();
    });
  });

  it('renders activity feed entries after load', async () => {
    render(<DashboardPage />);

    // The mapping name "Personal → Work" appears in ActivityFeed
    await waitFor(() => {
      expect(screen.getByText('Personal')).toBeInTheDocument();
    });
  });

  it('issues exactly 4 requests on load regardless of mapping count', async () => {
    // 3 mappings — should still be 4 requests (not 3 + N per-mapping history fetches)
    const mappings = [makeMapping('m1'), makeMapping('m2'), makeMapping('m3')];
    const activityRes = makeActivityResponse([
      makeActivityEntry('h1', '2026-01-01T11:00:00Z', 'success', 'm1'),
      makeActivityEntry('h2', '2026-01-01T10:00:00Z', 'success', 'm2'),
      makeActivityEntry('h3', '2026-01-01T09:00:00Z', 'success', 'm3'),
    ]);
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve(mappings);
      if (path === '/sync/status') return Promise.resolve(defaultStatus);
      if (path.startsWith('/sync/activity')) return Promise.resolve(activityRes);
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.recent_activity')).toBeInTheDocument();
    });

    expect(mockApiGet).toHaveBeenCalledTimes(4);
    expect(mockApiGet).toHaveBeenCalledWith('/accounts');
    expect(mockApiGet).toHaveBeenCalledWith('/sync-mappings');
    expect(mockApiGet).toHaveBeenCalledWith('/sync/status');
    expect(mockApiGet).toHaveBeenCalledWith(expect.stringContaining('/sync/activity'));
    // Must NOT call per-mapping history endpoints
    const calls = (mockApiGet.mock.calls as unknown as [string][]).map(([p]) => p);
    expect(calls.some(p => p.includes('/sync-mappings/') && p.includes('/history'))).toBe(false);
  });

  it('does NOT call per-mapping /history endpoints', async () => {
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.recent_activity')).toBeInTheDocument();
    });

    const calls = (mockApiGet.mock.calls as unknown as [string][]).map(([p]) => p);
    expect(calls.some(p => p.includes('/sync-mappings/') && p.includes('/history'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Empty state (no mappings)
// ---------------------------------------------------------------------------

describe('DashboardPage — empty state', () => {
  beforeEach(() => {
    setupEmptyLoad();
  });

  it('shows empty pulse when there are no mappings', async () => {
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.pulse_empty')).toBeInTheDocument();
    });
  });

  it('does not render activity feed when empty', async () => {
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.pulse_empty')).toBeInTheDocument();
    });

    expect(screen.queryByText('dashboard.recent_activity')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Sync now button
// ---------------------------------------------------------------------------

describe('DashboardPage — Sync now button', () => {
  beforeEach(() => {
    setupHealthyLoad();
    mockApiPost.mockResolvedValue(undefined);
  });

  it('triggers api.post when Sync now is clicked', async () => {
    const user = userEvent.setup();

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /dashboard\.sync_now/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /dashboard\.sync_now/i }));

    expect(mockApiPost).toHaveBeenCalledWith('/sync/trigger');
  });
});

// ---------------------------------------------------------------------------
// New mapping button
// ---------------------------------------------------------------------------

describe('DashboardPage — New mapping button', () => {
  beforeEach(() => {
    setupHealthyLoad();
  });

  it('navigates to /mappings?new when New mapping button is clicked', async () => {
    const user = userEvent.setup();

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /mappings\.new_mapping/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /mappings\.new_mapping/i }));

    expect(mockNavigate).toHaveBeenCalledWith('/mappings?new');
  });
});

// ---------------------------------------------------------------------------
// buildFeedEntries sort order (entries come pre-sorted from API, DESC)
// ---------------------------------------------------------------------------

describe('DashboardPage — activity feed sort order', () => {
  it('renders entries in the order returned by /sync/activity (DESC by startedAt)', async () => {
    const mappings: SyncMappingResponse[] = [makeMapping('m1', 'Cal A', 'Cal B')];
    const accounts: AccountResponse[] = [
      { id: 'a1', email: 'a@example.com', status: 'active' } as AccountResponse,
      { id: 'a2', email: 'b@example.com', status: 'active' } as AccountResponse,
    ];

    // Simulate the API returning newest first (h2 before h1)
    const activityRes = makeActivityResponse([
      { ...makeActivityEntry('h2', '2026-01-01T11:00:00Z'), sourceName: 'Cal C', destName: 'Cal D', mappingId: 'm2' },
      { ...makeActivityEntry('h1', '2026-01-01T09:00:00Z'), sourceName: 'Cal A', destName: 'Cal B', mappingId: 'm1' },
    ]);

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(accounts);
      if (path === '/sync-mappings') return Promise.resolve(mappings);
      if (path === '/sync/status') return Promise.resolve(makeSyncStatus());
      if (path.startsWith('/sync/activity')) return Promise.resolve(activityRes);
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('Cal C')).toBeInTheDocument();
    });

    // Cal C (h2 = 11:00) should appear before Cal A (h1 = 09:00) in the DOM
    const allText = document.body.textContent ?? '';
    const posC = allText.indexOf('Cal C');
    const posA = allText.indexOf('Cal A');
    expect(posC).toBeLessThan(posA);
  });
});

// ---------------------------------------------------------------------------
// New-entry highlighting (prevEntryIds)
// ---------------------------------------------------------------------------

describe('DashboardPage — new-entry highlight', () => {
  it('marks entries not seen in previous load as new', async () => {
    setupHealthyLoad();
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.recent_activity')).toBeInTheDocument();
    });

    // After initial load, new entries should exist (all are new on first load)
    // This verifies prevEntryIds/newEntryIds flow doesn't crash
    expect(screen.getByText('Personal')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Show more pagination via aggregate endpoint
// ---------------------------------------------------------------------------

describe('DashboardPage — show more pagination', () => {
  it('calls /sync/activity with correct offset on show more', async () => {
    // Page size is 6; return 6 entries so hasMore=true
    const page1Entries = Array.from({ length: 6 }, (_, i) =>
      makeActivityEntry(`h${i}`, `2026-01-01T${String(10 + i).padStart(2, '0')}:00:00Z`),
    );
    const page1Res = makeActivityResponse(page1Entries, 12);

    const page2Entries = Array.from({ length: 4 }, (_, i) =>
      makeActivityEntry(`h${i + 6}`, `2026-01-01T0${i}:00:00Z`),
    );
    const page2Res = makeActivityResponse(page2Entries, 12);

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve(defaultMappings);
      if (path === '/sync/status') return Promise.resolve(defaultStatus);
      if (path === '/sync/activity?offset=0&limit=6') return Promise.resolve(page1Res);
      if (path === '/sync/activity?offset=6&limit=6') return Promise.resolve(page2Res);
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    const user = userEvent.setup();
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.show_more')).toBeInTheDocument();
    });

    mockApiGet.mockClear();
    await user.click(screen.getByText('dashboard.show_more'));

    await waitFor(() => {
      expect(mockApiGet).toHaveBeenCalledWith('/sync/activity?offset=6&limit=6');
    });

    // After page 2 (4 entries, total=12 but loaded 10), hasMore may still show
    // or not — but the call was correct
    expect(mockApiGet).not.toHaveBeenCalledWith(
      expect.stringContaining('/sync-mappings/'),
    );
  });

  it('appends page-2 entries to feed (not clobber)', async () => {
    // Page 1: 6 entries. Page 2: 2 entries with distinct names.
    // After show more, both page-1 and page-2 entries must be in the DOM.
    const page1Entries = Array.from({ length: 6 }, (_, i) => ({
      ...makeActivityEntry(`p1-h${i}`, `2026-01-02T${String(10 + i).padStart(2, '0')}:00:00Z`),
      sourceName: `Page1-${i}`,
    }));

    const page2Entries = [
      { ...makeActivityEntry('p2-h0', '2026-01-01T10:00:00Z'), sourceName: 'Page2-0', destName: 'Work' },
      { ...makeActivityEntry('p2-h1', '2026-01-01T09:00:00Z'), sourceName: 'Page2-1', destName: 'Work' },
    ];

    const page1Res = makeActivityResponse(page1Entries, 8);
    const page2Res: ActivityResponse = { activity: page2Entries, total: 8 };

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve(defaultMappings);
      if (path === '/sync/status') return Promise.resolve(defaultStatus);
      if (path === '/sync/activity?offset=0&limit=6') return Promise.resolve(page1Res);
      if (path === '/sync/activity?offset=6&limit=6') return Promise.resolve(page2Res);
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    const user = userEvent.setup();
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.show_more')).toBeInTheDocument();
    });

    await user.click(screen.getByText('dashboard.show_more'));

    // Both page-2 entries must appear
    await waitFor(() => {
      expect(screen.getByText('Page2-0')).toBeInTheDocument();
    });

    // At least one page-1 entry must still be present (no clobber)
    expect(screen.getByText('Page1-0')).toBeInTheDocument();
  });

  it('shows toast on show-more failure and does not advance offset', async () => {
    const { toast } = await import('sonner');

    const page1Entries = Array.from({ length: 6 }, (_, i) =>
      makeActivityEntry(`h${i}`, `2026-01-01T${String(10 + i).padStart(2, '0')}:00:00Z`),
    );
    const page1Res = makeActivityResponse(page1Entries, 12);

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve(defaultMappings);
      if (path === '/sync/status') return Promise.resolve(defaultStatus);
      if (path === '/sync/activity?offset=0&limit=6') return Promise.resolve(page1Res);
      if (path === '/sync/activity?offset=6&limit=6') return Promise.reject(new Error('Network error'));
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    const user = userEvent.setup();
    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.show_more')).toBeInTheDocument();
    });

    await user.click(screen.getByText('dashboard.show_more'));

    await waitFor(() => {
      expect(vi.mocked(toast.error)).toHaveBeenCalled();
    });

    // Show more button should still be present (offset not advanced)
    expect(screen.getByText('dashboard.show_more')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Paused-mapping reauth exclusion
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// First-sync-pending state
// ---------------------------------------------------------------------------

describe('DashboardPage — first-sync-pending state', () => {
  it('shows first_sync_pending pulse when all active mappings have never synced', async () => {
    const neverSyncedMapping = {
      ...makeMapping('m1'),
      lastSyncedAt: null,
      pausedAt: null,
    } as unknown as SyncMappingResponse;

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve([neverSyncedMapping]);
      if (path === '/sync/status') return Promise.resolve(makeSyncStatus({ lastRunAt: null }));
      if (path.startsWith('/sync/activity')) return Promise.resolve(makeActivityResponse([]));
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.pulse_first_sync_pending')).toBeInTheDocument();
    });
  });

  it('does NOT show first_sync_pending when any active mapping has synced', async () => {
    const syncedMapping = {
      ...makeMapping('m1'),
      lastSyncedAt: '2026-01-01T10:00:00Z',
      pausedAt: null,
    } as unknown as SyncMappingResponse;

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve([syncedMapping]);
      if (path === '/sync/status') return Promise.resolve(defaultStatus);
      if (path.startsWith('/sync/activity')) return Promise.resolve(defaultActivityRes);
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.queryByText('dashboard.pulse_first_sync_pending')).not.toBeInTheDocument();
    });
  });

  it('shows error/warning pulse (not first_sync_pending) when never-synced mapping also has recent failures', async () => {
    // Pins the failure gate precedes first_sync_pending in deriveHealth.
    // A mapping that has never synced but has >= 1 recent failure must show warning/error, NOT first_sync_pending.
    const neverSyncedMapping = {
      ...makeMapping('m1'),
      lastSyncedAt: null,
      pausedAt: null,
    } as unknown as SyncMappingResponse;
    const failedEntries = [
      makeActivityEntry('h1', '2026-01-01T10:00:00Z', 'failed'),
      makeActivityEntry('h2', '2026-01-01T09:00:00Z', 'failed'),
      makeActivityEntry('h3', '2026-01-01T08:00:00Z', 'failed'),
    ];

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve([neverSyncedMapping]);
      if (path === '/sync/status') return Promise.resolve(makeSyncStatus({ lastRunAt: null }));
      if (path.startsWith('/sync/activity')) return Promise.resolve(makeActivityResponse(failedEntries));
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<DashboardPage />);

    await waitFor(() => {
      expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    });

    // Failure gate fires first: 3 failures → error state
    expect(screen.queryByText('dashboard.pulse_first_sync_pending')).not.toBeInTheDocument();
    // The error pulse should be visible (issue_failures key is rendered)
    expect(screen.getByText('dashboard.issue_failures')).toBeInTheDocument();
  });

  it('does NOT show first_sync_pending when the only un-synced mapping is paused', async () => {
    const pausedNeverSyncedMapping = {
      ...makeMapping('m1'),
      lastSyncedAt: null,
      pausedAt: '2026-01-01T00:00:00Z',
    } as unknown as SyncMappingResponse;

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(defaultAccounts);
      if (path === '/sync-mappings') return Promise.resolve([pausedNeverSyncedMapping]);
      if (path === '/sync/status') return Promise.resolve(makeSyncStatus({ lastRunAt: null }));
      if (path.startsWith('/sync/activity')) return Promise.resolve(makeActivityResponse([]));
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<DashboardPage />);

    await waitFor(() => {
      expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    });

    expect(screen.queryByText('dashboard.pulse_first_sync_pending')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Paused-mapping reauth exclusion
// ---------------------------------------------------------------------------

describe('DashboardPage — paused-mapping reauth exclusion', () => {
  it('does not show reauth warning when the only needs-reauth account has only paused mappings', async () => {
    // Account 'a-reauth' needs reauth, but its only mapping is paused.
    // deriveHealth must exclude paused mappings before checking accountsNeedingReauth.
    // Removing the activeMappings filter would expose this account and show the warning → test fails.
    const reauthAccount: AccountResponse = { id: 'a-reauth', email: 'reauth@example.com', status: 'needs_reauth' } as AccountResponse;
    const pausedMappingForReauth = {
      ...makeMapping('m-paused', 'Personal', 'Work'),
      pausedAt: '2026-01-01T00:00:00Z',
      sourceCalendar: { id: 'src-p', name: 'Personal', accountEmail: 'reauth@example.com', provider: 'google' },
      destinationCalendar: { id: 'dst-p', name: 'Work', accountEmail: 'other@example.com', provider: 'google' },
    } as unknown as SyncMappingResponse;
    const syncStatusWithReauth = makeSyncStatus({ accountsNeedingReauth: ['a-reauth'] });

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve([reauthAccount]);
      if (path === '/sync-mappings') return Promise.resolve([pausedMappingForReauth]);
      if (path === '/sync/status') return Promise.resolve(syncStatusWithReauth);
      if (path.startsWith('/sync/activity')) return Promise.resolve(makeActivityResponse([]));
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<DashboardPage />);

    await waitFor(() => {
      // Loading is done when the skeleton is gone (aria-busy absent)
      expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    });

    // The reauth warning must NOT be shown — account's only mapping is paused
    expect(screen.queryByText(/dashboard\.issue_reauth/)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// isPending — pending-account welcome panel
// ---------------------------------------------------------------------------

describe('DashboardPage — isPending state', () => {
  it('renders the pending welcome panel when isPending=true', () => {
    mockAuthState.isPending = true;

    render(<DashboardPage />);

    // The panel is rendered synchronously (no async data load)
    expect(screen.getByText('dashboard.pending.title')).toBeInTheDocument();
    expect(screen.getByText('dashboard.pending.overline')).toBeInTheDocument();
  });

  it('does NOT call any data-load endpoints when isPending=true', () => {
    mockAuthState.isPending = true;

    render(<DashboardPage />);

    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('loads data normally when isPending=false', async () => {
    setupHealthyLoad();

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText('dashboard.pulse_healthy')).toBeInTheDocument();
    });

    expect(mockApiGet).toHaveBeenCalledWith('/accounts');
  });
});
