// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as ReactRouterDom from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('date-fns', () => ({
  formatDistanceToNow: () => '2 hours ago',
  formatDistance: () => '14 days',
}));

vi.mock('date-fns/locale', () => ({
  enUS: {},
  ptBR: {},
}));

const { mockApiGet, mockApiPost, mockApiPatch, mappingsAuthState } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockApiPatch: vi.fn(),
  mappingsAuthState: { isPending: false },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts !== undefined) {
        return `${key}:${JSON.stringify(opts)}`;
      }
      return key;
    },
    i18n: { language: 'en-US' },
  }),
}));

const mockNavigate = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouterDom>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
    useLocation: () => ({ pathname: '/mappings', search: '', hash: '', state: null, key: 'default' }),
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
  };
});

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('../../api.js', () => ({
  api: {
    get: mockApiGet,
    post: mockApiPost,
    patch: mockApiPatch,
    delete: vi.fn(),
  },
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    constructor(message: string, status: number, code?: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
}));

vi.mock('../../components/layouts/AuthenticatedLayout.js', () => ({
  AuthenticatedLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="authenticated-layout">{children}</div>
  ),
}));

vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({
    token: 'test-token',
    isAuthenticated: true,
    userEmail: 'test@example.com',
    status: mappingsAuthState.isPending ? 'pending_invite' : 'active',
    isPending: mappingsAuthState.isPending,
    login: vi.fn(),
    logout: vi.fn(),
    refetchMe: vi.fn().mockResolvedValue(undefined),
  }),
}));

import { MappingsPage } from '../MappingsPage.js';
import { ApiError } from '../../api.js';
import { SYNC_MAPPING_NAME_MAX_LEN } from '@calcloak/shared/types';
import type { CalendarResponse, SyncMappingResponse } from '@calcloak/shared/types';

// jsdom doesn't implement scrollIntoView — Radix Select calls it on mount to scroll to the
// selected item, which otherwise throws an unhandled rejection in every test that opens it.
beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockApiPatch.mockReset();
  localStorage.clear();
  mappingsAuthState.isPending = false;
});

// Radix Select doesn't open via a plain pointer click in jsdom (no PointerEvent capture
// support), so open it via keyboard focus + Enter instead.
async function selectBusyBlockType(user: ReturnType<typeof userEvent.setup>, optionKey: string): Promise<void> {
  const trigger = screen.getByTestId('edit-busy-block-type-select');
  trigger.focus();
  await user.keyboard('{Enter}');
  await user.click(await screen.findByText(optionKey));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCal(overrides: Partial<CalendarResponse> & { id: string; name: string }): CalendarResponse {
  return {
    accountId: 'a1',
    externalId: overrides.id,
    accessRole: 'reader',
    isWritable: null,
    calendarKind: null,
    provider: 'google',
    accountEmail: 'personal@example.com',
    ...overrides,
  };
}

const srcCal = makeCal({ id: 'cal-src', name: 'Personal Calendar' });
const dstCal = makeCal({ id: 'cal-dst', name: 'Work Calendar', accessRole: 'owner', accountEmail: 'work@example.com' });

function setupLoad(
  calendars: CalendarResponse[] = [srcCal, dstCal],
  mappings: SyncMappingResponse[] = [],
  accounts: Array<{ id: string; email: string; status: string; provider: string }> = [],
): void {
  mockApiGet.mockImplementation((path: string) => {
    if (path === '/sync-mappings') return Promise.resolve(mappings);
    if (path === '/calendars') return Promise.resolve({ calendars, reauthAccounts: [] });
    if (path === '/accounts') return Promise.resolve(accounts.map(a => ({
      ...a,
      createdAt: '2024-01-01',
      calendarCount: 2,
    })));
    return Promise.reject(new Error(`Unexpected GET ${path}`));
  });
}

async function openKebabMenu(): Promise<void> {
  const kebab = screen.getByRole('button', {
    name: /mappings\.more_actions_aria/i,
  });
  await userEvent.click(kebab);
  await waitFor(() => {
    expect(kebab).toHaveAttribute('aria-expanded', 'true');
  });
  // Radix DropdownMenuItem accessible name comes from aria-label (mappings.edit_aria:...)
  await waitFor(() => {
    expect(screen.getByRole('menuitem', { name: /mappings\.edit_aria/i })).toBeInTheDocument();
  });
}

async function openEditDialog(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await screen.findByText('Personal Calendar');
  await openKebabMenu();
  await user.click(screen.getByRole('menuitem', { name: /mappings\.edit_aria/i }));
  await screen.findByText('mappings.edit_title');
}

async function openNewMappingDialog(): Promise<void> {
  await waitFor(() => {
    expect(screen.getAllByText('mappings.new_mapping').length).toBeGreaterThan(0);
  });
  // Click the first "New Mapping" button (header button)
  await userEvent.click(screen.getAllByText('mappings.new_mapping')[0]!);
}

async function getSourceTrigger(): Promise<HTMLElement> {
  // Dialog body renders async; wait for title
  await screen.findByText('mappings.new_mapping_title');
  // Both popovers have aria-haspopup="listbox"; source is the first one
  const triggers = document.querySelectorAll<HTMLElement>('[aria-haspopup="listbox"]');
  const trigger = triggers[0];
  if (trigger === undefined) throw new Error('source popover trigger not found');
  return trigger;
}

async function openSourcePopover(): Promise<void> {
  const trigger = await getSourceTrigger();
  await userEvent.click(trigger);
}

async function getDestTrigger(): Promise<HTMLElement> {
  await screen.findByText('mappings.new_mapping_title');
  const triggers = document.querySelectorAll<HTMLElement>('[aria-haspopup="listbox"]');
  const trigger = triggers[1];
  if (trigger === undefined) throw new Error('dest popover trigger not found');
  return trigger;
}

async function openDestPopover(): Promise<void> {
  const trigger = await getDestTrigger();
  await userEvent.click(trigger);
}

// ---------------------------------------------------------------------------
// Source popover: no listbox/option roles
// ---------------------------------------------------------------------------

describe('MappingsPage — source popover ARIA', () => {
  it('does not expose role="listbox" after opening source popover', async () => {
    setupLoad();
    render(<MappingsPage />);

    await openNewMappingDialog();
    await openSourcePopover();

    await waitFor(() => {
      expect(screen.getByText('Personal Calendar')).toBeInTheDocument();
    });

    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('does not expose role="option" on source calendar buttons', async () => {
    setupLoad();
    render(<MappingsPage />);

    await openNewMappingDialog();
    await openSourcePopover();

    await waitFor(() => {
      expect(screen.getByText('Personal Calendar')).toBeInTheDocument();
    });

    expect(screen.queryByRole('option')).toBeNull();
  });

  it('sets aria-current on selected source calendar button after selection', async () => {
    setupLoad();
    render(<MappingsPage />);

    await openNewMappingDialog();
    await openSourcePopover();

    const calButton = await screen.findByText('Personal Calendar');
    await userEvent.click(calButton);

    // Popover closes, re-open to check aria-current
    await openSourcePopover();

    // After re-opening: trigger shows "Personal Calendar" AND the list also has it.
    // Find the option button inside the popover (the one with aria-current).
    await waitFor(() => {
      const btns = screen.getAllByText('Personal Calendar').map(el => el.closest('button'));
      const withAriaCurrent = btns.find(b => b?.getAttribute('aria-current') === 'true');
      expect(withAriaCurrent).not.toBeUndefined();
    });
  });

  it('does not set aria-current on unselected source calendar buttons', async () => {
    const extraCal = makeCal({ id: 'cal-extra', name: 'Other Calendar' });
    setupLoad([srcCal, extraCal, dstCal]);
    render(<MappingsPage />);

    await openNewMappingDialog();
    await openSourcePopover();

    const calButton = await screen.findByText('Personal Calendar');
    await userEvent.click(calButton);

    await openSourcePopover();

    const otherBtn = (await screen.findByText('Other Calendar')).closest('button');
    // aria-current should not be set (undefined renders as no attribute)
    expect(otherBtn).not.toHaveAttribute('aria-current');
  });
});

// ---------------------------------------------------------------------------
// Source popover: selecting a calendar updates the trigger label
// ---------------------------------------------------------------------------

describe('MappingsPage — source calendar selection', () => {
  it('updates trigger label after selecting a source calendar', async () => {
    setupLoad();
    render(<MappingsPage />);

    await openNewMappingDialog();
    await openSourcePopover();

    const calButton = await screen.findByText('Personal Calendar');
    await userEvent.click(calButton);

    // After selection the popover should close and trigger shows the name
    await waitFor(() => {
      expect(screen.queryByText('mappings.source_placeholder')).toBeNull();
    });
    expect(screen.getByText('Personal Calendar')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Destination popover: multi-select checkboxes still work (confirming no regression)
// ---------------------------------------------------------------------------

describe('MappingsPage — destination popover multi-select', () => {
  it('toggles a destination calendar checkbox', async () => {
    // Use two writable cals so no single-dest pre-selection fires
    const dstCal2 = makeCal({ id: 'cal-dst2', name: 'Work Calendar 2', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, dstCal2]);
    render(<MappingsPage />);

    await openNewMappingDialog();
    await openDestPopover();

    const checkbox = await screen.findByRole('checkbox', { name: /^Work Calendar$/i });
    expect(checkbox).not.toBeChecked();

    await userEvent.click(checkbox);
    expect(checkbox).toBeChecked();
  });

  it('destination popover does not use role="listbox"', async () => {
    // Use two writable cals so no pre-selection (avoids badge duplication of 'Work Calendar')
    const dstCal2 = makeCal({ id: 'cal-dst2', name: 'Work Calendar 2', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, dstCal2]);
    render(<MappingsPage />);

    await openNewMappingDialog();
    await openDestPopover();

    await waitFor(() => {
      expect(screen.getByText('Work Calendar')).toBeInTheDocument();
    });

    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Reauth indicators on mapping rows
// ---------------------------------------------------------------------------

const brokenAccount = { id: 'acc-broken', email: 'personal@example.com', status: 'needs_reauth', provider: 'google' };
const healthyAccount = { id: 'acc-ok', email: 'work@example.com', status: 'active', provider: 'google' };

const mappingWithBrokenSrc: SyncMappingResponse = {
  id: 'map-1',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: null,
  pausedReason: null,
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: brokenAccount.id },
  destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: healthyAccount.id },
};

const mappingAllHealthy: SyncMappingResponse = {
  id: 'map-2',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: null,
  pausedReason: null,
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src2', name: 'Personal Calendar 2', accountEmail: 'work@example.com', provider: 'google', accountId: healthyAccount.id },
  destinationCalendar: { id: 'cal-dst2', name: 'Work Calendar 2', accountEmail: 'work@example.com', provider: 'google', accountId: healthyAccount.id },
};

describe('MappingsPage — reauth indicators', () => {
  it('shows reauth badge when source account needs_reauth', async () => {
    setupLoad([srcCal, dstCal], [mappingWithBrokenSrc], [brokenAccount, healthyAccount]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByText('mappings.account_needs_reauth')).toBeInTheDocument();
  });

  it('shows reconnect button when source account needs_reauth', async () => {
    setupLoad([srcCal, dstCal], [mappingWithBrokenSrc], [brokenAccount, healthyAccount]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByRole('button', { name: /mappings\.reconnect/i })).toBeInTheDocument();
  });

  it('does not show reauth badge when all accounts are healthy', async () => {
    setupLoad([srcCal, dstCal], [mappingAllHealthy], [healthyAccount]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar 2');
    expect(screen.queryByText('mappings.account_needs_reauth')).not.toBeInTheDocument();
  });

  it('does not show reconnect button when all accounts are healthy', async () => {
    setupLoad([srcCal, dstCal], [mappingAllHealthy], [healthyAccount]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar 2');
    expect(screen.queryByRole('button', { name: /mappings\.reconnect/i })).not.toBeInTheDocument();
  });

  describe('clicking reconnect — window.location stub', () => {
    let originalLocationDescriptor: PropertyDescriptor | undefined;

    beforeEach(() => {
      originalLocationDescriptor = Object.getOwnPropertyDescriptor(window, 'location');
      Object.defineProperty(window, 'location', { value: { href: '', pathname: '/mappings' }, writable: true });
    });

    afterEach(() => {
      if (originalLocationDescriptor !== undefined) {
        Object.defineProperty(window, 'location', originalLocationDescriptor);
      }
    });

    // Realistic /calendars shape (M.20): GET /calendars EXCLUDES a needs_reauth
    // account's calendars entirely. This no longer matters for accountId resolution
    // (single source of truth is now /accounts, see brokenAccountIds), but the mock
    // stays realistic for consistency with what the real API can produce.
    function realisticCalendarsForBrokenSrc(): { calendars: typeof dstCal[]; reauthAccounts: Array<{ id: string; provider: string }> } {
      return {
        calendars: [dstCal],
        reauthAccounts: [{ id: brokenAccount.id, provider: 'google' }],
      };
    }

    it('clicking reconnect calls /accounts/connect/<provider>?from=/accounts, regardless of current page', async () => {
      const user = userEvent.setup();
      mockApiGet.mockImplementation((path: string) => {
        if (path === '/sync-mappings') return Promise.resolve([mappingWithBrokenSrc]);
        if (path === '/calendars') return Promise.resolve(realisticCalendarsForBrokenSrc());
        if (path === '/accounts') return Promise.resolve([{ ...brokenAccount, createdAt: '2024-01-01', calendarCount: 2 }, { ...healthyAccount, createdAt: '2024-01-01', calendarCount: 2 }]);
        if (path.includes('/accounts/connect/')) return Promise.resolve({ url: 'https://oauth.example.com/auth' });
        return Promise.reject(new Error(`Unexpected GET ${path}`));
      });

      render(<MappingsPage />);
      await screen.findByText('Personal Calendar');
      const reconnectBtn = screen.getByRole('button', { name: /mappings\.reconnect/i });
      await user.click(reconnectBtn);

      await waitFor(() => {
        const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
        const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
        expect(connectCall).toBeDefined();
        const [path, query] = (connectCall?.[0] ?? '').split('?');
        expect(path).toBe('/accounts/connect/google');
        const params = new URLSearchParams(query);
        expect(params.get('from')).toBe('/accounts');
      });
    });

    // [CRITICAL fix] — accountId must come from the single authoritative
    // brokenAccountIds set (built from /accounts) + the mapping's own
    // sourceCalendar.accountId (added to the DTO for) — NOT from a
    // calendar-id → accountId map built off /calendars, which excludes a
    // needs_reauth account's calendars entirely (M.20) and would silently produce
    // accountId=undefined for exactly the case that matters.
    it('includes the broken SOURCE account id as accountId', async () => {
      const user = userEvent.setup();
      mockApiGet.mockImplementation((path: string) => {
        if (path === '/sync-mappings') return Promise.resolve([mappingWithBrokenSrc]);
        if (path === '/calendars') return Promise.resolve(realisticCalendarsForBrokenSrc());
        if (path === '/accounts') return Promise.resolve([{ ...brokenAccount, createdAt: '2024-01-01', calendarCount: 2 }, { ...healthyAccount, createdAt: '2024-01-01', calendarCount: 2 }]);
        if (path.includes('/accounts/connect/')) return Promise.resolve({ url: 'https://oauth.example.com/auth' });
        return Promise.reject(new Error(`Unexpected GET ${path}`));
      });

      render(<MappingsPage />);
      await screen.findByText('Personal Calendar');
      const reconnectBtn = screen.getByRole('button', { name: /mappings\.reconnect/i });
      await user.click(reconnectBtn);

      await waitFor(() => {
        const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
        const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
        expect(connectCall).toBeDefined();
        const [, query] = (connectCall?.[0] ?? '').split('?');
        const params = new URLSearchParams(query);
        expect(params.get('accountId')).toBe(brokenAccount.id);
      });
    });

    // Testing W1 — mirror of the above for the DESTINATION side: a broken destination
    // account's id must be the one forwarded, not the source's.
    it('includes the broken DESTINATION account id as accountId', async () => {
      const user = userEvent.setup();
      const mappingWithBrokenDst: SyncMappingResponse = {
        ...mappingWithBrokenSrc,
        id: 'map-dst-broken-click',
        sourceCalendar: { ...mappingWithBrokenSrc.sourceCalendar, accountEmail: 'healthy-src@example.com', accountId: 'acc-healthy-src' },
        destinationCalendar: { ...mappingWithBrokenSrc.destinationCalendar, accountId: brokenAccount.id },
      };
      const healthySrcAccount = { id: 'acc-healthy-src', email: 'healthy-src@example.com', status: 'active', provider: 'google' };

      mockApiGet.mockImplementation((path: string) => {
        if (path === '/sync-mappings') return Promise.resolve([mappingWithBrokenDst]);
        if (path === '/calendars') return Promise.resolve({ calendars: [srcCal], reauthAccounts: [{ id: brokenAccount.id, provider: 'google' }] });
        if (path === '/accounts') return Promise.resolve([{ ...brokenAccount, createdAt: '2024-01-01', calendarCount: 2 }, { ...healthySrcAccount, createdAt: '2024-01-01', calendarCount: 2 }]);
        if (path.includes('/accounts/connect/')) return Promise.resolve({ url: 'https://oauth.example.com/auth' });
        return Promise.reject(new Error(`Unexpected GET ${path}`));
      });

      render(<MappingsPage />);
      await screen.findByText('Personal Calendar');
      const reconnectBtn = screen.getByRole('button', { name: /mappings\.reconnect/i });
      await user.click(reconnectBtn);

      await waitFor(() => {
        const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
        const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
        expect(connectCall).toBeDefined();
        const [, query] = (connectCall?.[0] ?? '').split('?');
        const params = new URLSearchParams(query);
        expect(params.get('accountId')).toBe(brokenAccount.id);
        expect(params.get('accountId')).not.toBe(healthySrcAccount.id);
      });
    });

    // if /accounts fails to load, brokenAccountIds stays empty: no reconnect
    // button renders at all (fail-safe — the button simply doesn't appear, rather
    // than appearing without a resolvable accountId).
    it('renders no reconnect button when /accounts fails to load', async () => {
      mockApiGet.mockImplementation((path: string) => {
        if (path === '/sync-mappings') return Promise.resolve([mappingWithBrokenSrc]);
        if (path === '/calendars') return Promise.resolve(realisticCalendarsForBrokenSrc());
        if (path === '/accounts') return Promise.reject(new Error('network error'));
        return Promise.reject(new Error(`Unexpected GET ${path}`));
      });

      render(<MappingsPage />);
      await screen.findByText('Personal Calendar');
      expect(screen.queryByRole('button', { name: /mappings\.reconnect/i })).not.toBeInTheDocument();
    });

    // two DIFFERENT accounts on the same provider can share an email
    // (e.g. Microsoft guest/cross-tenant). The mapping's own sourceCalendar.accountId
    // (server-assigned, unambiguous) must be used, never an email-based lookup that
    // could resolve the wrong account.
    it('resolves the correct accountId even when a different account shares the same email', async () => {
      const user = userEvent.setup();
      const sharedEmail = 'shared@example.com';
      const otherAccountSameEmail = { id: 'acc-other-same-email', email: sharedEmail, status: 'active', provider: 'google' };
      const brokenAccountSharedEmail = { id: 'acc-broken-shared', email: sharedEmail, status: 'needs_reauth', provider: 'google' };
      const mappingSharedEmail: SyncMappingResponse = {
        ...mappingWithBrokenSrc,
        sourceCalendar: { ...mappingWithBrokenSrc.sourceCalendar, accountEmail: sharedEmail, accountId: brokenAccountSharedEmail.id },
      };

      mockApiGet.mockImplementation((path: string) => {
        if (path === '/sync-mappings') return Promise.resolve([mappingSharedEmail]);
        if (path === '/calendars') return Promise.resolve({ calendars: [dstCal], reauthAccounts: [{ id: brokenAccountSharedEmail.id, provider: 'google' }] });
        // otherAccountSameEmail listed FIRST, brokenAccountSharedEmail LAST — if resolution
        // were still email-keyed (last-write-wins), it would coincidentally still be correct
        // here, but the assertion below proves it comes from the mapping's own accountId,
        // not whichever /accounts row happened to be processed last for that email.
        if (path === '/accounts') {
          return Promise.resolve([
            { ...otherAccountSameEmail, createdAt: '2024-01-01', calendarCount: 1 },
            { ...brokenAccountSharedEmail, createdAt: '2024-01-01', calendarCount: 1 },
          ]);
        }
        if (path.includes('/accounts/connect/')) return Promise.resolve({ url: 'https://oauth.example.com/auth' });
        return Promise.reject(new Error(`Unexpected GET ${path}`));
      });

      render(<MappingsPage />);
      await screen.findByText('Personal Calendar');
      const reconnectBtn = screen.getByRole('button', { name: /mappings\.reconnect/i });
      await user.click(reconnectBtn);

      await waitFor(() => {
        const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
        const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
        expect(connectCall).toBeDefined();
        const [, query] = (connectCall?.[0] ?? '').split('?');
        const params = new URLSearchParams(query);
        // Must be the account that actually owns the source CALENDAR, never the
        // unrelated account that merely happens to share the same email.
        expect(params.get('accountId')).toBe(brokenAccountSharedEmail.id);
        expect(params.get('accountId')).not.toBe(otherAccountSameEmail.id);
      });
    });
  });

  it('shows reauth badge when destination account has status=error (healthy source, broken dest)', async () => {
    // Mapping: source=personal@example.com (healthy), dest=work@example.com (broken)
    const mappingWithBrokenDst: SyncMappingResponse = {
      id: 'map-dst-broken',
      name: null,
      bidirectional: false,
      lastSyncedAt: null,
      createdAt: '2024-01-01',
      pausedAt: null,
      pausedReason: null,
      busyBlockType: 'default',
      sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src-ok' },
      destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst-broken' },
    };
    const srcHealthy = { id: 'acc-src-ok', email: 'personal@example.com', status: 'active', provider: 'google' };
    const dstBroken = { id: 'acc-dst-broken', email: 'work@example.com', status: 'error', provider: 'google' };
    setupLoad([srcCal, dstCal], [mappingWithBrokenDst], [srcHealthy, dstBroken]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByText('mappings.account_needs_reauth')).toBeInTheDocument();
    // Reconnect button targets the destination (work@example.com)
    expect(screen.getByRole('button', { name: /mappings\.reconnect/i })).toBeInTheDocument();
  });

  it('shows two reconnect buttons when both source and destination accounts are broken', async () => {
    const mappingBothBroken: SyncMappingResponse = {
      id: 'map-both-broken',
      name: null,
      bidirectional: false,
      lastSyncedAt: null,
      createdAt: '2024-01-01',
      pausedAt: null,
      pausedReason: null,
      busyBlockType: 'default',
      sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src-broken' },
      destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst-broken' },
    };
    const srcBroken = { id: 'acc-src-broken', email: 'personal@example.com', status: 'needs_reauth', provider: 'google' };
    const dstBroken = { id: 'acc-dst-broken', email: 'work@example.com', status: 'error', provider: 'google' };
    setupLoad([srcCal, dstCal], [mappingBothBroken], [srcBroken, dstBroken]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    // Badge is present
    expect(screen.getByText('mappings.account_needs_reauth')).toBeInTheDocument();
    // Two distinct reconnect buttons — one per broken account
    const reconnectBtns = screen.getAllByRole('button', { name: /mappings\.reconnect/i });
    expect(reconnectBtns).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Pause/Resume
// ---------------------------------------------------------------------------

const activeMapping: SyncMappingResponse = {
  id: 'map-active',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: null,
  pausedReason: null,
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src' },
  destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst' },
};

// pausedAt far in the past (≥ 24h) → triggers confirm dialog
const pausedMapping: SyncMappingResponse = {
  id: 'map-paused',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: '2024-06-01T10:00:00.000Z',
  pausedReason: 'user',
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src' },
  destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst' },
};

// pausedAt within the last 24h → resumes immediately without dialog
const recentlyPausedMapping: SyncMappingResponse = {
  id: 'map-recently-paused',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1 hour ago
  pausedReason: 'user',
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src' },
  destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst' },
};

import { toast } from 'sonner';

describe('MappingsPage — pause/resume', () => {
  it('shows Pause button for an active mapping', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByRole('button', { name: /mappings\.pause_toggle_aria/i })).toBeInTheDocument();
  });

  it('shows Resume button for a paused mapping', async () => {
    setupLoad([srcCal, dstCal], [pausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i })).toBeInTheDocument();
  });

  it('shows paused badge for a paused mapping', async () => {
    setupLoad([srcCal, dstCal], [pausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    // badge text uses t() with interpolation: "mappings.paused_badge:{"when":"2 hours ago"}"
    expect(screen.getByText(/mappings\.paused_badge/)).toBeInTheDocument();
  });

  it('clicking Pause calls POST /sync-mappings/:id/pause and toasts success', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    const pauseBtn = screen.getByRole('button', { name: /mappings\.pause_toggle_aria/i });
    await user.click(pauseBtn);
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-active/pause')).toBe(true);
    });
    expect(toast.success).toHaveBeenCalledWith('mappings.pause_success');
  });

  it('clicking Resume on a <24h paused mapping calls unpause directly (no dialog)', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [recentlyPausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    const resumeBtn = screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i });
    await user.click(resumeBtn);
    // Confirm dialog must NOT appear
    expect(screen.queryByText('mappings.resume_confirm_title')).not.toBeInTheDocument();
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-recently-paused/unpause')).toBe(true);
    });
    expect(toast.success).toHaveBeenCalledWith('mappings.resume_success');
  });

  it('does not show reauth badge for a paused mapping with broken accounts', async () => {
    // This mapping WOULD trigger the badge (source account = needs_reauth) if it were active.
    // The only reason no badge appears is the `!isPaused` guard in the render.
    // Removing that guard would cause isAccountBroken('personal@example.com') → true → badge visible → test fails.
    const pausedWithBrokenAccount: SyncMappingResponse = {
      ...pausedMapping,
      sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: brokenAccount.id },
    };
    setupLoad([srcCal, dstCal], [pausedWithBrokenAccount], [brokenAccount, healthyAccount]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    // paused → health check skipped → no reauth badge (even though account is needs_reauth)
    expect(screen.queryByText('mappings.account_needs_reauth')).not.toBeInTheDocument();
  });

  it('shows "Pause instead?" in the delete dialog for an active mapping', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    expect(screen.getByText('mappings.pause_instead_cta')).toBeInTheDocument();
  });

  it('does not show "Pause instead?" in the delete dialog for an already-paused mapping', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [pausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    expect(screen.queryByText('mappings.pause_instead_cta')).not.toBeInTheDocument();
  });

  it('clicking "Pause instead?" in delete dialog pauses and closes dialog', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    await user.click(screen.getByText('mappings.pause_instead_cta'));
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-active/pause')).toBe(true);
    });
    expect(toast.success).toHaveBeenCalledWith('mappings.pause_success');
    // dialog should be closed
    await waitFor(() => {
      expect(screen.queryByText('mappings.delete_title')).not.toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // Resume confirm dialog (≥ 24h threshold)
  // ---------------------------------------------------------------------------

  it('clicking Resume on a ≥24h paused mapping opens the confirm dialog with duration', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [pausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    const resumeBtn = screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i });
    await user.click(resumeBtn);
    // Confirm dialog should appear
    await screen.findByText('mappings.resume_confirm_title');
    // Body includes the duration interpolation
    expect(screen.getByText(/mappings\.resume_confirm_body/)).toBeInTheDocument();
    // duration value comes from mocked formatDistance = '14 days'
    expect(screen.getByText(/14 days/)).toBeInTheDocument();
  });

  it('confirming the resume dialog calls unpause and closes dialog', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [pausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await user.click(screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i }));
    await screen.findByText('mappings.resume_confirm_title');
    // Click the Resume confirm button (within the dialog footer)
    await user.click(screen.getByRole('button', { name: /^mappings\.resume_action$/i }));
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-paused/unpause')).toBe(true);
    });
    expect(toast.success).toHaveBeenCalledWith('mappings.resume_success');
    await waitFor(() => {
      expect(screen.queryByText('mappings.resume_confirm_title')).not.toBeInTheDocument();
    });
  });

  it('cancelling the resume dialog does not call unpause', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [pausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await user.click(screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i }));
    await screen.findByText('mappings.resume_confirm_title');
    await user.click(screen.getByRole('button', { name: /^common\.cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByText('mappings.resume_confirm_title')).not.toBeInTheDocument();
    });
    const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
    expect(calls.some(c => c[0].includes('/unpause'))).toBe(false);
  });

  it('after clicking Pause, row shows Paused badge and Resume button without a page refresh', async () => {
    // Verify the local state update: after a successful pause, the row reflects the
    // new state (Paused badge + Resume button) without reloading all data from the server.
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    // Initially: Pause button visible, no paused badge
    expect(screen.getByRole('button', { name: /mappings\.pause_toggle_aria/i })).toBeInTheDocument();
    expect(screen.queryByText(/mappings\.paused_badge/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /mappings\.pause_toggle_aria/i }));

    // After API success: badge and Resume button appear — no refetch needed
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i })).toBeInTheDocument();
    });
    expect(screen.getByText(/mappings\.paused_badge/)).toBeInTheDocument();
    // Verify no extra /sync-mappings fetch was triggered (still 3 initial calls total)
    const syncMappingsCalls = (mockApiGet.mock.calls as unknown as Array<[string]>).filter(([p]) => p === '/sync-mappings');
    expect(syncMappingsCalls).toHaveLength(1);
  });

  it('after clicking Resume, row shows Pause button without a page refresh', async () => {
    // Use recentlyPausedMapping so no confirm dialog appears
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [recentlyPausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    // Initially: Resume button visible, paused badge shown
    expect(screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i })).toBeInTheDocument();
    expect(screen.getByText(/mappings\.paused_badge/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i }));

    // After API success: Pause button appears, badge gone — no refetch needed
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /mappings\.pause_toggle_aria/i })).toBeInTheDocument();
    });
    expect(screen.queryByText(/mappings\.paused_badge/)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Delete dialog — mandatory cleanup
// ---------------------------------------------------------------------------

describe('MappingsPage — delete dialog mandatory cleanup', () => {
  it('does not render a cleanup checkbox in the delete dialog', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows the visibility warning in the delete dialog', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    expect(screen.getByRole('note')).toBeInTheDocument();
  });

  it('confirming delete calls POST /sync-mappings/:id/cleanup', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    await user.click(screen.getByRole('button', { name: /^common\.delete$/i }));
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-active/cleanup')).toBe(true);
    });
  });

  it('success toast after delete is mapping_deleted_with_cleanup', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    await user.click(screen.getByRole('button', { name: /^common\.delete$/i }));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.mapping_deleted_with_cleanup');
    });
  });
});

// ---------------------------------------------------------------------------
// Reset dialog
// ---------------------------------------------------------------------------

describe('MappingsPage — reset dialog', () => {
  it('clicking Reset opens the dialog showing the reset title', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.reset_aria/i }));
    await screen.findByText('mappings.reset_title');
    expect(screen.getByText('mappings.reset_title')).toBeInTheDocument();
  });

  it('confirming reset calls POST /sync-mappings/:id/reset and closes dialog + shows started toast', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.reset_aria/i }));
    await screen.findByText('mappings.reset_title');
    await user.click(screen.getByRole('button', { name: /^mappings\.reset_confirm$/i }));
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-active/reset')).toBe(true);
    });
    expect(toast.success).toHaveBeenCalledWith('mappings.reset_started');
    await waitFor(() => {
      expect(screen.queryByText('mappings.reset_title')).not.toBeInTheDocument();
    });
    // Reset can clear an existing pause server-side — refetch so a stale "Paused" badge
    // doesn't keep rendering after the row is actually active again.
    await waitFor(() => {
      const syncMappingsCalls = (mockApiGet.mock.calls as unknown as Array<[string]>).filter(([p]) => p === '/sync-mappings');
      expect(syncMappingsCalls).toHaveLength(2);
    });
  });

  it('failed reset shows reset_failed toast', async () => {
    const user = userEvent.setup();
    // Message with 'Error:' prefix triggers getUserFriendlyError to return the fallback key
    mockApiPost.mockRejectedValueOnce(new Error('Error: server error'));
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.reset_aria/i }));
    await screen.findByText('mappings.reset_title');
    await user.click(screen.getByRole('button', { name: /^mappings\.reset_confirm$/i }));
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.reset_failed');
    });
  });
});

// ---------------------------------------------------------------------------
// Edit mapping dialog — Details section
// ---------------------------------------------------------------------------

describe('MappingsPage — edit mapping dialog: details', () => {
  it('shows edit menu item in the kebab menu', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    expect(screen.getByRole('menuitem', { name: /mappings\.edit_aria/i })).toBeInTheDocument();
  });

  it('kebab menu contains edit action text', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    expect(screen.getByText('mappings.edit_action')).toBeInTheDocument();
  });

  it('clicking edit in kebab opens the dialog with name input, and calendars section collapsed', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    expect(screen.getByTestId('edit-name-input-map-active')).toBeInTheDocument();
    // Calendars section starts collapsed — its contents (rebuild warning, pickers) aren't rendered
    expect(screen.queryByText('mappings.repoint_rebuild_warning')).not.toBeInTheDocument();
    expect(screen.queryByTestId('edit-source-trigger')).not.toBeInTheDocument();
  });

  it('details-only save calls PATCH /sync-mappings/:id, closes dialog, and shows success toast — no repoint/reset call', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: 'New Name' });
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    const input = screen.getByTestId('edit-name-input-map-active');
    await user.type(input, 'New Name');
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.edit_success');
    });
    expect(mockApiPatch).toHaveBeenCalledWith('/sync-mappings/map-active', { name: 'New Name', busyBlockType: 'default' });
    expect(mockApiPost).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByText('mappings.edit_title')).not.toBeInTheDocument();
    });
  });

  it('PATCH failure on a details-only save shows edit_failed toast, leaves the dialog open, and clears the saving state', async () => {
    const user = userEvent.setup();
    // Message with 'Error:' prefix triggers getUserFriendlyError to return the fallback key
    mockApiPatch.mockRejectedValueOnce(new Error('Error: server error'));
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    const input = screen.getByTestId('edit-name-input-map-active');
    await user.type(input, 'New Name');
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.edit_failed');
    });
    expect(toast.success).not.toHaveBeenCalled();
    // Dialog stays open — nothing was persisted — and the Save button isn't stuck disabled
    expect(screen.getByText('mappings.edit_title')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^mappings\.edit_save$/i })).not.toBeDisabled();
    });
  });

  it('clearing an existing mapping name sends name: null in the PATCH body (not an empty string)', async () => {
    const user = userEvent.setup();
    const namedMapping: SyncMappingResponse = { ...activeMapping, name: 'Old Name' };
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null });
    setupLoad([srcCal, dstCal], [namedMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    const input = screen.getByTestId('edit-name-input-map-active');
    expect(input).toHaveValue('Old Name');
    await user.clear(input);
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(mockApiPatch).toHaveBeenCalledWith('/sync-mappings/map-active', { name: null, busyBlockType: 'default' });
    });
  });

  it('pressing Enter in the name input saves the mapping', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: 'Enter Name' });
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    const input = screen.getByTestId('edit-name-input-map-active');
    await user.type(input, 'Enter Name');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(mockApiPatch).toHaveBeenCalledWith('/sync-mappings/map-active', { name: 'Enter Name', busyBlockType: 'default' });
    });
  });

  it('clicking Cancel in the edit dialog closes it without calling PATCH', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await user.click(screen.getByRole('button', { name: /^common\.cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByText('mappings.edit_title')).not.toBeInTheDocument();
    });
    expect(mockApiPatch).not.toHaveBeenCalled();
  });

  it('pressing Escape closes the edit dialog without calling PATCH', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    expect(screen.getByTestId('edit-name-input-map-active')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByTestId('edit-name-input-map-active')).not.toBeInTheDocument();
    });
    expect(mockApiPatch).not.toHaveBeenCalled();
  });

  it('name input has maxLength constraint', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    const input = screen.getByTestId('edit-name-input-map-active');
    expect(input).toHaveAttribute('maxlength', String(SYNC_MAPPING_NAME_MAX_LEN));
  });

  it('name_too_long guard rejects an over-limit value set via a path that bypasses the maxLength attribute', async () => {
    // Real typing/pasting can't exceed maxLength, but fireEvent.change sets the DOM value
    // directly — this is the only way to exercise handleSaveMapping's own length check.
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    const input = screen.getByTestId('edit-name-input-map-active');
    fireEvent.change(input, { target: { value: 'x'.repeat(SYNC_MAPPING_NAME_MAX_LEN + 1) } });
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.name_too_long');
    });
    expect(mockApiPatch).not.toHaveBeenCalled();
  });

  it('Save is disabled when nothing is dirty', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    expect(screen.getByRole('button', { name: /^mappings\.edit_save$/i })).toBeDisabled();
  });

  it('does not show "Apply to existing blocks" checkbox when busy block type is unchanged', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    expect(screen.queryByTestId('apply-to-existing-checkbox')).not.toBeInTheDocument();
  });

  it('shows "Apply to existing blocks" checkbox once busy block type is dirtied', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    expect(screen.getByTestId('apply-to-existing-checkbox')).toBeInTheDocument();
  });

  it('resets "Apply to existing blocks" when the type is changed back to the original and then to a different value', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);

    // Dirty the type and check the box
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    await user.click(screen.getByTestId('apply-to-existing-checkbox'));
    expect(screen.getByTestId('apply-to-existing-checkbox')).toBeChecked();

    // Change back to the original value — checkbox unmounts (type is no longer dirty)
    await selectBusyBlockType(user, 'mappings.busy_block_type_default');
    expect(screen.queryByTestId('apply-to-existing-checkbox')).not.toBeInTheDocument();

    // Change to a different new value — checkbox reappears, must not carry over the earlier check
    await selectBusyBlockType(user, 'mappings.busy_block_type_focus');
    expect(screen.getByTestId('apply-to-existing-checkbox')).not.toBeChecked();
  });

  it('checking "Apply to existing blocks" enqueues a reset after a successful PATCH (no repoint call)', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null, busyBlockType: 'outOfOffice' });
    mockApiPost.mockResolvedValueOnce({ message: 'Reset started.' });
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    await user.click(screen.getByTestId('apply-to-existing-checkbox'));
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(mockApiPatch).toHaveBeenCalledWith('/sync-mappings/map-active', { name: null, busyBlockType: 'outOfOffice' });
    });
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-active/reset')).toBe(true);
    });
    expect(toast.success).toHaveBeenCalledWith('mappings.edit_type_applied');
    // Reset can clear an existing pause server-side — refetch so a stale "Paused" badge
    // doesn't keep rendering after the row is actually active again.
    await waitFor(() => {
      const syncMappingsCalls = (mockApiGet.mock.calls as unknown as Array<[string]>).filter(([p]) => p === '/sync-mappings');
      expect(syncMappingsCalls).toHaveLength(2);
    });
  });

  it('leaving "Apply to existing blocks" unchecked saves the type without enqueueing a reset', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null, busyBlockType: 'outOfOffice' });
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.edit_success');
    });
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('"Apply to existing blocks" is disabled and explains why when the mapping is paused for safety_threshold', async () => {
    const user = userEvent.setup();
    const safetyPausedMapping: SyncMappingResponse = {
      ...activeMapping,
      pausedAt: '2024-06-01T10:00:00.000Z',
      pausedReason: 'safety_threshold',
    };
    setupLoad([srcCal, dstCal], [safetyPausedMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    expect(screen.getByTestId('apply-to-existing-checkbox')).toBeDisabled();
    expect(screen.getByText('mappings.apply_to_existing_blocked_help')).toBeInTheDocument();
  });

  it('"Apply to existing blocks" is disabled and explains why when the mapping is paused for permission_lost', async () => {
    const user = userEvent.setup();
    const permissionPausedMapping: SyncMappingResponse = {
      ...activeMapping,
      pausedAt: '2024-06-01T10:00:00.000Z',
      pausedReason: 'permission_lost',
    };
    setupLoad([srcCal, dstCal], [permissionPausedMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    expect(screen.getByTestId('apply-to-existing-checkbox')).toBeDisabled();
    expect(screen.getByText('mappings.apply_to_existing_blocked_help')).toBeInTheDocument();
  });

  it('"Apply to existing blocks" stays enabled for a plain user-initiated pause (repoint allows this pause reason too)', async () => {
    const user = userEvent.setup();
    const userPausedMapping: SyncMappingResponse = {
      ...activeMapping,
      pausedAt: '2024-06-01T10:00:00.000Z',
      pausedReason: 'user',
    };
    setupLoad([srcCal, dstCal], [userPausedMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    expect(screen.getByTestId('apply-to-existing-checkbox')).not.toBeDisabled();
  });

  it('"Apply to existing blocks" is disabled and relabeled (forced checked) once calendars are also dirty', async () => {
    const user = userEvent.setup();
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    // Not touched yet — checkbox is a normal, unchecked, enabled control.
    expect(screen.getByTestId('apply-to-existing-checkbox')).not.toBeDisabled();
    expect(screen.getByTestId('apply-to-existing-checkbox')).not.toBeChecked();

    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });
    await selectAltDestination(user);

    // Repoint will rebuild every block regardless of this setting — reflect that honestly.
    expect(screen.getByTestId('apply-to-existing-checkbox')).toBeDisabled();
    expect(screen.getByTestId('apply-to-existing-checkbox')).toBeChecked();
    expect(screen.getByText('mappings.apply_to_existing_moot_help')).toBeInTheDocument();
  });

  it('reset failure after a successful PATCH reports the partial state, and the dialog stays retryable', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null, busyBlockType: 'outOfOffice' });
    // Message with 'Error:' prefix triggers getUserFriendlyError to return the fallback key
    mockApiPost.mockRejectedValueOnce(new Error('Error: server error'));
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    await user.click(screen.getByTestId('apply-to-existing-checkbox'));
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.edit_success');
    });
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.reset_failed');
    });
    // Dialog stays open since the rebuild half failed. Unlike its repoint sibling (gated on
    // editCalendarsDirty, which the successful-PATCH bookkeeping never touches), this path's
    // gate is editBusyBlockTypeChangedFromOriginal (diffs against the dialog's original
    // snapshot, not against what's persisted) — so Save and the checkbox must still be
    // usable, not just the dialog being present. (Regression history: an earlier fix
    // re-synced editTarget after the PATCH, which flipped the type-dirty flag false,
    // disabled Save, and unmounted the checkbox — trapping the user with no way to retry.)
    expect(screen.getByText('mappings.edit_title')).toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: /^mappings\.edit_save$/i });
    expect(retryBtn).not.toBeDisabled();
    expect(screen.getByTestId('apply-to-existing-checkbox')).toBeInTheDocument();

    // Prove retry actually works end to end, and doesn't resend the already-applied PATCH.
    mockApiPost.mockResolvedValueOnce({ message: 'Reset started.' });
    await user.click(retryBtn);
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.edit_type_applied');
    });
    expect(mockApiPatch).toHaveBeenCalledTimes(1);
  });

  it('reverting the busy block type to its original value after a partial reset failure still corrects the mapping row on retry (calendars clean)', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null, busyBlockType: 'outOfOffice' });
    // Message with 'Error:' prefix triggers getUserFriendlyError to return the fallback key
    mockApiPost.mockRejectedValueOnce(new Error('Error: server error'));
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null, busyBlockType: 'default' });
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    await user.click(screen.getByTestId('apply-to-existing-checkbox'));
    await user.click(screen.getByRole('button', { name: /^mappings\.edit_save$/i }));
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.reset_failed');
    });
    expect(mockApiPatch).toHaveBeenCalledTimes(1);

    // Revert the type back to its original value. The mapping row still holds the abandoned
    // mid-session "outOfOffice" value server-side — diffing against the dialog-open snapshot
    // alone would wrongly call this "not dirty" and skip the corrective PATCH.
    await selectBusyBlockType(user, 'mappings.busy_block_type_default');
    // Nothing left to "apply" once reverted — the checkbox is no longer relevant.
    expect(screen.queryByTestId('apply-to-existing-checkbox')).not.toBeInTheDocument();

    const retryBtn = screen.getByRole('button', { name: /^mappings\.edit_save$/i });
    expect(retryBtn).not.toBeDisabled();
    await user.click(retryBtn);

    await waitFor(() => {
      expect(mockApiPatch).toHaveBeenCalledTimes(2);
    });
    expect(mockApiPatch).toHaveBeenLastCalledWith('/sync-mappings/map-active', { name: null, busyBlockType: 'default' });
    // No second reset attempt — there's nothing to apply once reverted to the original type.
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  it('named mapping row renders name as bold lead line', async () => {
    const namedMapping: SyncMappingResponse = {
      ...activeMapping,
      name: 'My Mapping',
    };
    setupLoad([srcCal, dstCal], [namedMapping]);
    render(<MappingsPage />);
    await screen.findByText('My Mapping');
    const nameEl = screen.getByText('My Mapping');
    expect(nameEl).toHaveClass('font-semibold');
  });

  it('unnamed mapping row leads with the calendar line (no name element)', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    // No bold name element — mapping has name=null
    const calLine = screen.getByText('Personal Calendar');
    // The calendar line should have font-medium when unnamed (not demoted to text-xs)
    expect(calLine.closest('p')).toHaveClass('font-medium');
  });
});

// ---------------------------------------------------------------------------
// Single-account hint (M.7)
// ---------------------------------------------------------------------------

describe('MappingsPage — single-account hint (M.7)', () => {
  it('shows single-account hint when calendars are from one account', async () => {
    const singleAccCal1 = makeCal({ id: 'c1', name: 'Cal 1', accountEmail: 'me@gmail.com' });
    const singleAccCal2 = makeCal({ id: 'c2', name: 'Cal 2', accountEmail: 'me@gmail.com' });
    setupLoad([singleAccCal1, singleAccCal2], []);
    render(<MappingsPage />);
    // Open new mapping dialog to see the hint
    await waitFor(() => expect(screen.getAllByText('mappings.new_mapping').length).toBeGreaterThan(0));
    await userEvent.click(screen.getAllByText('mappings.new_mapping')[0]!);
    await screen.findByText('mappings.new_mapping_title');
    expect(screen.getByTestId('single-account-hint')).toBeInTheDocument();
  });

  it('does not show single-account hint with two different accounts', async () => {
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await waitFor(() => expect(screen.getAllByText('mappings.new_mapping').length).toBeGreaterThan(0));
    await userEvent.click(screen.getAllByText('mappings.new_mapping')[0]!);
    await screen.findByText('mappings.new_mapping_title');
    expect(screen.queryByTestId('single-account-hint')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// M.20 — calendar needs_reauth banner in MappingsPage
// ---------------------------------------------------------------------------

describe('MappingsPage — calendar reauth banner (M.20)', () => {
  it('shows reauth banner when GET /calendars returns reauthAccounts', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/sync-mappings') return Promise.resolve([]);
      if (path === '/calendars') return Promise.resolve({ calendars: [], reauthAccounts: [{ id: 'acc-broken', provider: 'google' }] });
      if (path === '/accounts') return Promise.resolve([]);
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });
    render(<MappingsPage />);
    await waitFor(() =>
      expect(screen.getByText('mappings.calendar_reauth_title')).toBeInTheDocument(),
    );
  });

  it('does not show reauth banner when GET /calendars succeeds', async () => {
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await waitFor(() =>
      expect(screen.queryByText('mappings.calendar_reauth_title')).not.toBeInTheDocument(),
    );
  });
});

// ---------------------------------------------------------------------------
// New mapping dialog — name input (M.15)
// ---------------------------------------------------------------------------

describe('MappingsPage — new mapping name input (M.15)', () => {
  it('shows name input in new mapping dialog', async () => {
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();
    await screen.findByTestId('new-mapping-name-input');
    expect(screen.getByTestId('new-mapping-name-input')).toBeInTheDocument();
  });

  it('name input has maxLength=100', async () => {
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();
    const input = await screen.findByTestId('new-mapping-name-input');
    expect(input).toHaveAttribute('maxlength', String(SYNC_MAPPING_NAME_MAX_LEN));
  });
});

// ---------------------------------------------------------------------------
// source picker disables read-only (freeBusyReader) calendars
// ---------------------------------------------------------------------------

describe('MappingsPage — source picker read-only disable', () => {
  const freeBusyCal = makeCal({ id: 'cal-freebusy', name: 'Free/Busy Calendar', accessRole: 'freeBusyReader' });

  it('source picker button is disabled and aria-disabled for freeBusyReader calendar', async () => {
    setupLoad([freeBusyCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();
    await openSourcePopover();

    await waitFor(() => {
      expect(screen.getByText('Free/Busy Calendar')).toBeInTheDocument();
    });

    const calBtn = screen.getByText('Free/Busy Calendar').closest('button');
    expect(calBtn).toHaveAttribute('disabled');
    expect(calBtn).toHaveAttribute('aria-disabled', 'true');
  });

  it('clicking disabled freeBusyReader calendar does not select it as source', async () => {
    // The button is disabled — directly fire a click via fireEvent (not user-event which checks pointer-events)
    // to verify the onClick guard prevents selection.
    setupLoad([freeBusyCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();
    await openSourcePopover();

    await waitFor(() => {
      expect(screen.getByText('Free/Busy Calendar')).toBeInTheDocument();
    });

    const calBtn = screen.getByText('Free/Busy Calendar').closest('button');
    // Fire a click even though button is disabled — guard should block selection
    fireEvent.click(calBtn!);

    // aria-current must NOT be set (no selection happened)
    expect(calBtn).not.toHaveAttribute('aria-current', 'true');
    // Source trigger still shows placeholder
    expect(screen.getByText('mappings.source_placeholder')).toBeInTheDocument();
  });

  it('non-disabled source calendar remains selectable', async () => {
    const user = userEvent.setup();
    const normalCal = makeCal({ id: 'cal-normal', name: 'Normal Calendar', accessRole: 'reader' });
    setupLoad([normalCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();
    await openSourcePopover();

    await waitFor(() => {
      expect(screen.getByText('Normal Calendar')).toBeInTheDocument();
    });

    const calBtn = screen.getByText('Normal Calendar').closest('button');
    expect(calBtn).not.toHaveAttribute('disabled');

    await user.click(screen.getByText('Normal Calendar'));
    await waitFor(() => {
      expect(screen.queryByText('mappings.source_placeholder')).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// source picker disables calendars already selected as destinations
// ---------------------------------------------------------------------------

describe('MappingsPage — source picker already-a-destination disable', () => {
  it('source picker disables a calendar that is already a selected destination', async () => {
    const user = userEvent.setup();
    // Two writable cals so no auto-preselect — destination is set explicitly below
    const dstCal2 = makeCal({ id: 'cal-dst2', name: 'Work Calendar 2', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, dstCal2], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Wait for dialog to stabilise (no auto-preselect with two writable cals)
    await waitFor(() => expect(screen.getByText('mappings.destination_placeholder')).toBeInTheDocument());

    // Explicitly select dstCal as a destination
    await openDestPopover();
    const checkbox = await screen.findByRole('checkbox', { name: /^Work Calendar$/i });
    await user.click(checkbox);
    await user.keyboard('{Escape}');

    // Now open source picker — dstCal should be disabled there
    await openSourcePopover();
    await waitFor(() => {
      expect(screen.getAllByText('Work Calendar').length).toBeGreaterThan(0);
    });
    const srcBtn = screen.getAllByText('Work Calendar').find(el => el.closest('button[aria-disabled]') !== null);
    expect(srcBtn).toBeDefined();
    const btn = srcBtn?.closest('button');
    expect(btn).toHaveAttribute('disabled');
  });
});

describe('MappingsPage — destination picker disables selected source (regression)', () => {
  it('destination picker disables the currently selected source calendar', async () => {
    const user = userEvent.setup();
    const writableSrc = makeCal({ id: 'cal-wsrc', name: 'Writable Source', accessRole: 'owner', accountEmail: 'personal@example.com' });
    const writableDst = makeCal({ id: 'cal-wdst', name: 'Writable Dest', accessRole: 'owner', accountEmail: 'work@example.com' });
    // Two writable cals → no single-dest pre-selection
    setupLoad([writableSrc, writableDst], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Source trigger shows placeholder while popover is closed
    await waitFor(() => expect(screen.getByText('mappings.source_placeholder')).toBeInTheDocument());

    // Pick writableSrc as source (open popover, click inside)
    await openSourcePopover();
    await waitFor(() => expect(screen.getAllByText('Writable Source').length).toBeGreaterThan(0));
    // Click the source option button (inside popover, not the trigger span)
    const srcOptionBtn = screen.getAllByText('Writable Source').find(el => el.closest('button') !== null);
    await user.click(srcOptionBtn!);

    // Open dest popover — Writable Source checkbox should be disabled
    await openDestPopover();
    await waitFor(() => {
      const srcCheckbox = screen.queryByRole('checkbox', { name: /Writable Source/i });
      expect(srcCheckbox).toBeDisabled();
    });
  });
});

// ---------------------------------------------------------------------------
// local duplicate-mapping detection
// ---------------------------------------------------------------------------

const existingMapping: SyncMappingResponse = {
  id: 'map-existing',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: null,
  pausedReason: null,
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src' },
  destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst' },
};

const reverseMapping: SyncMappingResponse = {
  id: 'map-reverse',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: null,
  pausedReason: null,
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst' },
  destinationCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src' },
};

describe('MappingsPage — local dup detection', () => {
  // dstCal (accessRole=owner) is pre-selected by single-writable fallback.
  // Selecting source = cal-src immediately triggers dup/reverse check.

  // Helper: open source popover and click the 'Personal Calendar' option inside it.
  // Uses getAllByText to handle the case where 'Personal Calendar' also appears in the mapping list.
  async function selectSourcePersonal(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await openSourcePopover();
    await waitFor(() => expect(screen.getAllByText('Personal Calendar').length).toBeGreaterThan(0));
    // The popover option button wraps the span with the name; find the one inside an active popover content
    const allPersonalEls = screen.getAllByText('Personal Calendar');
    const optionSpan = allPersonalEls.find((el) => {
      const btn = el.closest('button');
      return btn !== null && btn.getAttribute('aria-haspopup') === null;
    });
    await user.click(optionSpan!);
  }

  it('shows dup warning when selecting an already-existing source→dest pair', async () => {
    const user = userEvent.setup();
    // existingMapping: cal-src → cal-dst. dstCal pre-selected.
    setupLoad([srcCal, dstCal], [existingMapping]);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Wait for pre-selection to settle, then select source = cal-src
    await waitFor(() => expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument());
    await selectSourcePersonal(user);

    // Dup warning should appear (dest was already pre-selected)
    await waitFor(() => {
      expect(screen.getByTestId('dup-warning-cal-dst')).toBeInTheDocument();
    });
  });

  it('Create button is disabled when all selected destinations are dups', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [existingMapping]);
    render(<MappingsPage />);
    await openNewMappingDialog();

    await waitFor(() => expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument());
    await selectSourcePersonal(user);

    await waitFor(() => {
      expect(screen.getByTestId('dup-warning-cal-dst')).toBeInTheDocument();
    });

    const createBtn = screen.getByRole('button', { name: /mappings\.create_mapping/i });
    expect(createBtn).toBeDisabled();
  });

  it('shows reverse-mapping warning when a reverse mapping exists', async () => {
    const user = userEvent.setup();
    // reverseMapping: cal-dst → cal-src. Selecting source=cal-src + dest=cal-dst (pre-selected) is a reverse.
    setupLoad([srcCal, dstCal], [reverseMapping]);
    render(<MappingsPage />);
    await openNewMappingDialog();

    await waitFor(() => expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument());
    await selectSourcePersonal(user);

    await waitFor(() => {
      expect(screen.getByTestId('reverse-warning-cal-dst')).toBeInTheDocument();
    });
  });

  it('Create button stays enabled for reverse-mapping pairs (advisory only)', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [reverseMapping]);
    render(<MappingsPage />);
    await openNewMappingDialog();

    await waitFor(() => expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument());
    await selectSourcePersonal(user);

    // Reverse warning must appear (advisory)
    await waitFor(() => {
      expect(screen.getByTestId('reverse-warning-cal-dst')).toBeInTheDocument();
    });

    // Create must remain ENABLED — reverse dups are allowed (advisory only)
    const createBtn = screen.getByRole('button', { name: /mappings\.create_mapping/i });
    expect(createBtn).not.toBeDisabled();
  });

  it('server 409 CONFLICT error shows localized message from getMappingCreateErrorKey', async () => {
    const user = userEvent.setup();
    const conflictErr = Object.assign(new Error('Duplicate mapping'), { code: 'CONFLICT' });
    mockApiPost.mockRejectedValueOnce(conflictErr);
    // Use two writable cals so Create isn't blocked by local dup check, and no pre-selection
    const dstCal2 = makeCal({ id: 'cal-dst2', name: 'Work Calendar 2', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, dstCal2], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    await openSourcePopover();
    await waitFor(() => expect(screen.getByText('Personal Calendar')).toBeInTheDocument());
    await user.click(screen.getByText('Personal Calendar'));

    await openDestPopover();
    const checkbox = await screen.findByRole('checkbox', { name: /^Work Calendar$/i });
    await user.click(checkbox);
    await user.keyboard('{Escape}');

    // Click Create
    const createBtn = await screen.findByRole('button', { name: /mappings\.create_mapping/i });
    await user.click(createBtn);

    // The error should show the localized key "errors.CONFLICT" (t() returns key in test)
    await waitFor(() => {
      expect(screen.getByText(/errors\.CONFLICT/)).toBeInTheDocument();
    });
  });

  it('server 409 REVERSE_MAPPING_EXISTS error shows localized message', async () => {
    const user = userEvent.setup();
    const reverseErr = Object.assign(new Error('Reverse mapping exists'), { code: 'REVERSE_MAPPING_EXISTS' });
    mockApiPost.mockRejectedValueOnce(reverseErr);
    const dstCal2 = makeCal({ id: 'cal-dst2', name: 'Work Calendar 2', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, dstCal2], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    await openSourcePopover();
    await waitFor(() => expect(screen.getByText('Personal Calendar')).toBeInTheDocument());
    await user.click(screen.getByText('Personal Calendar'));

    await openDestPopover();
    const checkbox = await screen.findByRole('checkbox', { name: /^Work Calendar$/i });
    await user.click(checkbox);
    await user.keyboard('{Escape}');

    const createBtn = await screen.findByRole('button', { name: /mappings\.create_mapping/i });
    await user.click(createBtn);

    await waitFor(() => {
      expect(screen.getByText(/errors\.REVERSE_MAPPING_EXISTS/)).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// default destination pre-selection
// ---------------------------------------------------------------------------

describe('MappingsPage — default destination', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('pre-selects destination from localStorage on dialog open', async () => {
    localStorage.setItem('calcloak_last_dest_ids', JSON.stringify(['cal-dst']));
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Destination trigger should show "1 destination selected"
    await waitFor(() => {
      expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument();
    });
  });

  it('pre-selects the single writable destination when no localStorage value exists', async () => {
    // dstCal is owner (writable), srcCal is reader (not writable)
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Only one writable cal (dstCal), so it should be pre-selected
    await waitFor(() => {
      expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument();
    });
  });

  it('does not pre-select when multiple writable destinations exist and no localStorage', async () => {
    const writableCal2 = makeCal({ id: 'cal-writable-2', name: 'Work Calendar 2', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, writableCal2], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Two writable cals → no pre-selection
    await waitFor(() => {
      expect(screen.getByText('mappings.destination_placeholder')).toBeInTheDocument();
    });
  });

  it('ignores stored dest IDs that no longer exist in writableCalendars', async () => {
    localStorage.setItem('calcloak_last_dest_ids', JSON.stringify(['cal-nonexistent']));
    // dstCal is the only writable cal → falls back to single-writable logic
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Stale id must not be selected; valid fallback (dstCal) must be
    await waitFor(() => {
      expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument();
    });

    // Open dest popover to verify the stale cal is NOT checked and dstCal IS checked
    await openDestPopover();
    await waitFor(() => {
      const dstCheckbox = screen.getByRole('checkbox', { name: /^Work Calendar$/i });
      expect(dstCheckbox).toBeChecked();
    });
  });

  it('persists last dest IDs to localStorage on successful create', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce(undefined);
    // dstCal is single writable → pre-selected automatically
    setupLoad([srcCal, dstCal], []);
    render(<MappingsPage />);
    await openNewMappingDialog();

    // Wait for pre-selection
    await waitFor(() => expect(screen.getByText(/mappings\.destination_selected_count/)).toBeInTheDocument());

    // Select source
    await openSourcePopover();
    await waitFor(() => expect(screen.getByText('Personal Calendar')).toBeInTheDocument());
    await user.click(screen.getByText('Personal Calendar'));

    // Click Create
    const createBtn = await screen.findByRole('button', { name: /mappings\.create_mapping/i });
    await user.click(createBtn);

    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('calcloak_last_dest_ids') ?? '[]')).toContain('cal-dst');
    });
  });
});

// ---------------------------------------------------------------------------
// Kebab overflow menu — Option C layout
// ---------------------------------------------------------------------------

describe('MappingsPage — kebab overflow menu (Option C layout)', () => {
  it('kebab trigger is present for a mapping row', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByRole('button', { name: /mappings\.more_actions_aria/i })).toBeInTheDocument();
  });

  it('opening the kebab shows Edit mapping, Reset, and Delete items', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    expect(screen.getByRole('menuitem', { name: /mappings\.edit_aria/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /mappings\.reset_aria/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i })).toBeInTheDocument();
  });

  it('Edit mapping/Reset/Delete are not present as inline buttons while kebab is closed', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.queryByRole('button', { name: /mappings\.edit_aria/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /mappings\.reset_aria/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /mappings\.delete_aria/i })).not.toBeInTheDocument();
  });

  it('Pause button stays inline (not inside the kebab)', async () => {
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    // Pause button is inline — no need to open kebab
    expect(screen.getByRole('button', { name: /mappings\.pause_toggle_aria/i })).toBeInTheDocument();
  });

  it('Resume button stays inline for a paused mapping', async () => {
    setupLoad([srcCal, dstCal], [pausedMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByRole('button', { name: /mappings\.resume_toggle_aria/i })).toBeInTheDocument();
  });

  it('Reconnect button stays inline when account needs reauth', async () => {
    setupLoad([srcCal, dstCal], [mappingWithBrokenSrc], [brokenAccount, healthyAccount]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    expect(screen.getByRole('button', { name: /mappings\.reconnect/i })).toBeInTheDocument();
  });

  it('clicking Edit mapping opens the edit dialog; dialog contains the name input', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    // Open kebab and click Edit mapping — dialog opens
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.edit_aria/i }));
    // Edit dialog is visible with title and name input
    await screen.findByText('mappings.edit_title');
    expect(screen.getByTestId('edit-name-input-map-active')).toBeInTheDocument();
    // Save and Cancel buttons are in the dialog footer
    expect(screen.getByRole('button', { name: /mappings\.edit_save/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^common\.cancel$/i })).toBeInTheDocument();
  });

  it('kebab Delete item opens the delete dialog', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.delete_aria/i }));
    await screen.findByText('mappings.delete_title');
    expect(screen.getByText('mappings.delete_title')).toBeInTheDocument();
  });

  it('kebab Reset item opens the reset dialog', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.reset_aria/i }));
    await screen.findByText('mappings.reset_title');
    expect(screen.getByText('mappings.reset_title')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Bulk selection
// ---------------------------------------------------------------------------

const mapping1: SyncMappingResponse = {
  id: 'map-bulk-1',
  name: null,
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: null,
  pausedReason: null,
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src', name: 'Personal Calendar', accountEmail: 'personal@example.com', provider: 'google', accountId: 'acc-src' },
  destinationCalendar: { id: 'cal-dst', name: 'Work Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst' },
};

const mapping2: SyncMappingResponse = {
  id: 'map-bulk-2',
  name: 'My Mapping',
  bidirectional: false,
  lastSyncedAt: null,
  createdAt: '2024-01-01',
  pausedAt: null,
  pausedReason: null,
  busyBlockType: 'default',
  sourceCalendar: { id: 'cal-src2', name: 'Home Calendar', accountEmail: 'home@example.com', provider: 'google', accountId: 'acc-src2' },
  destinationCalendar: { id: 'cal-dst2', name: 'Office Calendar', accountEmail: 'work@example.com', provider: 'google', accountId: 'acc-dst' },
};

describe('MappingsPage — bulk selection', () => {
  it('shows per-row checkboxes and select-all when mappings are present', async () => {
    setupLoad([srcCal, dstCal], [mapping1]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');
    // Per-row checkbox with aria-label from mappings.bulk_select_row
    expect(screen.getByRole('checkbox', { name: /mappings\.bulk_select_row/i })).toBeInTheDocument();
    // Select-all checkbox with aria-label from mappings.bulk_select_all
    expect(screen.getByRole('checkbox', { name: /mappings\.bulk_select_all/i })).toBeInTheDocument();
  });

  it('clicking a row checkbox shows the selection toolbar', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [mapping1]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    const rowCheckbox = screen.getByRole('checkbox', { name: /mappings\.bulk_select_row/i });
    await user.click(rowCheckbox);

    // Toolbar count appears
    await waitFor(() => {
      expect(screen.getByText(/mappings\.bulk_selected_count/i)).toBeInTheDocument();
    });
  });

  it('select-all selects all mappings', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [mapping1, mapping2]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    const selectAllCheckbox = screen.getByRole('checkbox', { name: /mappings\.bulk_select_all/i });
    await user.click(selectAllCheckbox);

    // Both row checkboxes are checked
    await waitFor(() => {
      const rowCheckboxes = screen.getAllByRole('checkbox', { name: /mappings\.bulk_select_row/i });
      for (const cb of rowCheckboxes) {
        expect(cb).toBeChecked();
      }
    });
  });

  it('"Delete selected" button opens the bulk delete confirm dialog', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [mapping1]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    // Select one mapping
    const rowCheckbox = screen.getByRole('checkbox', { name: /mappings\.bulk_select_row/i });
    await user.click(rowCheckbox);

    // Click "Delete selected" button in toolbar
    const deleteBtn = await screen.findByRole('button', { name: /mappings\.bulk_delete_action/i });
    await user.click(deleteBtn);

    // Confirm dialog opens
    await screen.findByText(/mappings\.bulk_delete_title/i);
    expect(screen.getByText(/mappings\.bulk_delete_title/i)).toBeInTheDocument();
  });

  it('confirming bulk delete calls POST /sync-mappings/bulk-cleanup with selected ids', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ deleted: ['map-bulk-1'], skipped: [] });
    setupLoad([srcCal, dstCal], [mapping1]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    // Select one mapping
    const rowCheckbox = screen.getByRole('checkbox', { name: /mappings\.bulk_select_row/i });
    await user.click(rowCheckbox);

    // Open bulk delete dialog
    const deleteBtn = await screen.findByRole('button', { name: /mappings\.bulk_delete_action/i });
    await user.click(deleteBtn);
    await screen.findByText(/mappings\.bulk_delete_title/i);

    // Click confirm
    const confirmBtn = screen.getByRole('button', { name: /mappings\.bulk_delete_confirm/i });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(mockApiPost).toHaveBeenCalledWith(
        '/sync-mappings/bulk-cleanup',
        { ids: ['map-bulk-1'] },
      );
    });
    // Success toast shown
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('mappings.bulk_delete_success'));
    });
    // Mapping is removed from list
    await waitFor(() => {
      expect(screen.queryByText('Personal Calendar')).not.toBeInTheDocument();
    });
  });

  it('clear selection button hides the toolbar', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [mapping1]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    const rowCheckbox = screen.getByRole('checkbox', { name: /mappings\.bulk_select_row/i });
    await user.click(rowCheckbox);

    // Toolbar is visible (bar wrapper not aria-hidden)
    await waitFor(() => {
      const bar = screen.getByRole('region', { name: /mappings\.bulk_selected_count/i });
      expect(bar).toBeInTheDocument();
    });

    // Click clear selection
    const clearBtn = screen.getByRole('button', { name: /mappings\.bulk_clear_selection/i });
    await user.click(clearBtn);

    // After clearing, the bar wrapper is aria-hidden (bar is invisible/inert)
    await waitFor(() => {
      // Scope to the bulk bar specifically — use { hidden: true } so RTL finds the
      // region even when its wrapper has aria-hidden="true". Then assert aria-hidden
      // on the wrapper so other aria-hidden elements (Radix portals, closed dialogs)
      // don't produce a false pass.
      const bar = screen.queryByRole('region', {
        name: /mappings\.bulk_selected_count/i,
        hidden: true,
      });
      const wrapper = bar?.parentElement;
      expect(wrapper).not.toBeNull();
      expect(wrapper).toHaveAttribute('aria-hidden', 'true');
    });
  });

  it('shows a warning toast when some ids are skipped', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ deleted: [], skipped: ['map-bulk-1'] });
    setupLoad([srcCal, dstCal], [mapping1]);
    render(<MappingsPage />);
    await screen.findByText('Personal Calendar');

    const rowCheckbox = screen.getByRole('checkbox', { name: /mappings\.bulk_select_row/i });
    await user.click(rowCheckbox);

    const deleteBtn = await screen.findByRole('button', { name: /mappings\.bulk_delete_action/i });
    await user.click(deleteBtn);
    await screen.findByText(/mappings\.bulk_delete_title/i);

    const confirmBtn = screen.getByRole('button', { name: /mappings\.bulk_delete_confirm/i });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('mappings.bulk_delete_partial_skipped'));
    });
    // Skipped mapping row must still be rendered — only deleted ids are removed from the list.
    expect(screen.getByText('Personal Calendar')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// handleRefreshCalendars — enqueue + poll
// ---------------------------------------------------------------------------

describe('MappingsPage — handleRefreshCalendars', () => {
  it('POSTs to refresh-calendars for each account and fires success toast', async () => {
    const user = userEvent.setup();
    // Use distinct accountIds so we can verify both are POSTed
    const calA = makeCal({ id: 'cal-a', name: 'Cal A', accountId: 'acc-1', accessRole: 'owner' });
    const calB = makeCal({ id: 'cal-b', name: 'Cal B', accountId: 'acc-2', accessRole: 'owner', accountEmail: 'work@example.com' });
    const calNewA = makeCal({ id: 'cal-a-new', name: 'Cal A New', accountId: 'acc-1', accessRole: 'owner' });
    // Return different list on poll so loop breaks after 1 iteration (avoids 5×1500ms wait)
    let callCount = 0;
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/sync-mappings') return Promise.resolve([]);
      if (path === '/accounts') return Promise.resolve([]);
      if (path === '/calendars') {
        callCount += 1;
        return Promise.resolve({ calendars: callCount === 1 ? [calA, calB] : [calA, calB, calNewA], reauthAccounts: [] });
      }
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });
    mockApiPost.mockResolvedValue(undefined);

    render(<MappingsPage />);
    // Wait for loading to complete — empty state button is rendered
    await screen.findByRole('button', { name: 'mappings.new_mapping' });

    // Open new mapping dialog to expose the refresh button
    await openNewMappingDialog();
    const refreshBtn = await screen.findByText('accounts.refresh_calendars');
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('accounts.refresh_calendars_success');
    }, { timeout: 5000 });

    const postCalls = (mockApiPost.mock.calls as unknown as [string][]).filter(
      ([p]) => typeof p === 'string' && p.includes('refresh-calendars'),
    );
    // One POST per unique accountId
    expect(postCalls.length).toBe(2);
  });

  it('shows error toast when POST fails', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal]);
    mockApiPost.mockRejectedValueOnce(new Error('Network error'));

    render(<MappingsPage />);
    await screen.findByRole('button', { name: 'mappings.new_mapping' });

    await openNewMappingDialog();
    const refreshBtn = await screen.findByText('accounts.refresh_calendars');
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled();
    });
  });

  it('polls GET /calendars after POST and updates state when list changes', async () => {
    const user = userEvent.setup();
    const calA = makeCal({ id: 'cal-a', name: 'Cal A', accountId: 'acc-1', accessRole: 'owner' });
    const calNew = makeCal({ id: 'cal-new', name: 'New Cal', accountId: 'acc-1', accessRole: 'owner' });

    // GET /calendars returns different list on 2nd call (after POST)
    let getCalendarsCallCount = 0;
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/sync-mappings') return Promise.resolve([]);
      if (path === '/accounts') return Promise.resolve([]);
      if (path === '/calendars') {
        getCalendarsCallCount += 1;
        if (getCalendarsCallCount === 1) {
          return Promise.resolve({ calendars: [calA], reauthAccounts: [] });
        }
        return Promise.resolve({ calendars: [calA, calNew], reauthAccounts: [] });
      }
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });
    mockApiPost.mockResolvedValue(undefined);

    render(<MappingsPage />);
    await screen.findByRole('button', { name: 'mappings.new_mapping' });
    await openNewMappingDialog();

    const refreshBtn = await screen.findByText('accounts.refresh_calendars');
    await user.click(refreshBtn);

    // Success toast fires after poll loop detects change
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('accounts.refresh_calendars_success');
    }, { timeout: 5000 });

    // GET /calendars was called at least once after the POST (poll fired)
    expect(getCalendarsCallCount).toBeGreaterThanOrEqual(2);

    // New calendar appears in the source picker after setCalendars is called
    await openSourcePopover();
    await screen.findByText('New Cal');
  });
});

// ---------------------------------------------------------------------------
// Edit mapping dialog — Calendars section (, formerly repoint dialog)
// ---------------------------------------------------------------------------

async function openEditCalendarsSection(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await openEditDialog(user);
  await user.click(screen.getByTestId('edit-calendars-toggle'));
  await waitFor(() => {
    expect(screen.getByTestId('edit-source-trigger')).toBeInTheDocument();
  });
}

// Opens the destination popover inside the (already-expanded) calendars section and picks the
// given calendar name. Assumes the option is rendered as a button (i.e. not the current source).
async function selectAltDestination(user: ReturnType<typeof userEvent.setup>, name = 'Alt Work Calendar'): Promise<void> {
  const destTrigger = screen.getByTestId('edit-dest-trigger');
  await user.click(destTrigger);
  await waitFor(() => expect(screen.getByText(name)).toBeInTheDocument());
  const altBtn = screen.getAllByText(name).find(el => el.closest('button') !== null);
  await user.click(altBtn!);
}

// Same, for the source popover.
async function selectAltSource(user: ReturnType<typeof userEvent.setup>, name = 'Alt Personal Calendar'): Promise<void> {
  const sourceTrigger = screen.getByTestId('edit-source-trigger');
  await user.click(sourceTrigger);
  await waitFor(() => expect(screen.getByText(name)).toBeInTheDocument());
  const altBtn = screen.getAllByText(name).find(el => el.closest('button') !== null);
  await user.click(altBtn!);
}

describe('MappingsPage — edit mapping dialog: calendars section', () => {
  it('calendars section is collapsed by default — no rebuild warning or pickers rendered', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    expect(screen.queryByText('mappings.repoint_rebuild_warning')).not.toBeInTheDocument();
    expect(screen.queryByTestId('edit-source-trigger')).not.toBeInTheDocument();
    expect(screen.queryByTestId('edit-dest-trigger')).not.toBeInTheDocument();
  });

  it('expanding the calendars section reveals the rebuild warning callout', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.getByText('mappings.repoint_rebuild_warning')).toBeInTheDocument();
  });

  it('expanding the calendars section for a safety_threshold-paused mapping surfaces the block up front, before touching anything', async () => {
    const user = userEvent.setup();
    const safetyPausedMapping: SyncMappingResponse = {
      ...activeMapping,
      pausedAt: '2024-06-01T10:00:00.000Z',
      pausedReason: 'safety_threshold',
    };
    setupLoad([srcCal, dstCal], [safetyPausedMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.getByText('mappings.repoint_paused_blocked')).toBeInTheDocument();
  });

  it('expanding the calendars section for a permission_lost-paused mapping surfaces the block up front, before touching anything', async () => {
    const user = userEvent.setup();
    const permissionPausedMapping: SyncMappingResponse = {
      ...activeMapping,
      pausedAt: '2024-06-01T10:00:00.000Z',
      pausedReason: 'permission_lost',
    };
    setupLoad([srcCal, dstCal], [permissionPausedMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.getByText('mappings.repoint_paused_blocked')).toBeInTheDocument();
  });

  it('does not show the paused warning in the calendars section for a plain user pause', async () => {
    const user = userEvent.setup();
    const userPausedMapping: SyncMappingResponse = {
      ...activeMapping,
      pausedAt: '2024-06-01T10:00:00.000Z',
      pausedReason: 'user',
    };
    setupLoad([srcCal, dstCal], [userPausedMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.queryByText('mappings.repoint_paused_blocked')).not.toBeInTheDocument();
  });

  it('expanding alone (no change) keeps the Save button as the plain, non-destructive "Save"', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.getByRole('button', { name: /^mappings\.edit_save$/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /mappings\.edit_save_rebuild/i })).not.toBeInTheDocument();
  });

  it('changing the destination while expanded switches the Save button to the destructive "Save & rebuild" style', async () => {
    const user = userEvent.setup();
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    await selectAltDestination(user);
    expect(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^mappings\.edit_save$/i })).not.toBeInTheDocument();
  });

  it('collapsing the calendars section after changing the destination keeps the warning and destructive Save, and Save still repoints', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    await selectAltDestination(user);

    // Collapse the section again — the accordion toggle, not the underlying dirty state
    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.queryByTestId('edit-dest-trigger')).not.toBeInTheDocument();
    });

    // Warning stays visible and Save stays destructive/enabled — the change is still pending
    expect(screen.getByText('mappings.repoint_rebuild_warning')).toBeInTheDocument();
    const saveBtn = screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i });
    expect(saveBtn).not.toBeDisabled();

    await user.click(saveBtn);

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string, unknown]>;
      const repointCall = calls.find(c => c[0] === '/sync-mappings/map-active/repoint');
      expect(repointCall).toBeDefined();
      expect(repointCall?.[1]).toMatchObject({
        sourceCalendarId: 'cal-src',
        destinationCalendarId: 'cal-alt-dst',
        bidirectional: false,
      });
    });
  });

  it('pre-fills source picker with the current source calendar', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.getByTestId('edit-source-trigger')).toHaveTextContent('Personal Calendar');
  });

  it('pre-fills destination picker with the current destination calendar', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.getByTestId('edit-dest-trigger')).toHaveTextContent('Work Calendar');
  });

  it('source picker disables the calendar currently selected as destination (mutual exclusion)', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    await user.click(screen.getByTestId('edit-source-trigger'));
    await waitFor(() => {
      expect(screen.getAllByText('Work Calendar').length).toBeGreaterThan(0);
    });
    const destAsSourceBtn = screen.getAllByText('Work Calendar').find(el => el.closest('button[aria-disabled]') !== null);
    expect(destAsSourceBtn).toBeDefined();
    expect(destAsSourceBtn?.closest('button')).toHaveAttribute('disabled');
  });

  it('destination picker disables the calendar currently selected as source (mutual exclusion)', async () => {
    const user = userEvent.setup();
    // Destination candidates are filtered to writable calendars — use a writable source so
    // it would otherwise appear as a destination option, to actually exercise the
    // mutual-exclusion disable (not just the separate read-only filter).
    const writableSrcCal = makeCal({ id: 'cal-src-writable', name: 'Writable Source Cal', accessRole: 'owner' });
    const writableSourceMapping: SyncMappingResponse = {
      ...activeMapping,
      sourceCalendar: { ...activeMapping.sourceCalendar, id: 'cal-src-writable', name: 'Writable Source Cal' },
    };
    setupLoad([writableSrcCal, dstCal], [writableSourceMapping]);
    render(<MappingsPage />);
    await screen.findByText('Writable Source Cal');
    await openKebabMenu();
    await user.click(screen.getByRole('menuitem', { name: /mappings\.edit_aria/i }));
    await screen.findByText('mappings.edit_title');
    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('edit-dest-trigger'));
    await waitFor(() => {
      expect(screen.getAllByText('Writable Source Cal').length).toBeGreaterThan(0);
    });
    const sourceAsDestBtn = screen.getAllByText('Writable Source Cal').find(el => el.closest('button[aria-disabled]') !== null);
    expect(sourceAsDestBtn).toBeDefined();
    expect(sourceAsDestBtn?.closest('button')).toHaveAttribute('disabled');
  });

  it('Save is disabled when the calendars section is expanded but nothing changed (untouched calendars ⇒ no repoint)', async () => {
    const user = userEvent.setup();
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    expect(screen.getByRole('button', { name: /^mappings\.edit_save$/i })).toBeDisabled();
  });

  it('Save enables after changing the destination', async () => {
    const user = userEvent.setup();
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    await selectAltDestination(user);

    expect(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i })).not.toBeDisabled();
  });

  it('submitting calls POST /sync-mappings/:id/repoint with correct body and issues no PATCH', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string, unknown]>;
      const repointCall = calls.find(c => c[0] === '/sync-mappings/map-active/repoint');
      expect(repointCall).toBeDefined();
      expect(repointCall?.[1]).toMatchObject({
        sourceCalendarId: 'cal-src',
        destinationCalendarId: 'cal-alt-dst',
        bidirectional: false,
      });
    });
    expect(mockApiPatch).not.toHaveBeenCalled();
  });

  it('202 response shows repoint_started toast and closes dialog', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.repoint_started');
    });
    await waitFor(() => {
      expect(screen.queryByText('mappings.edit_title')).not.toBeInTheDocument();
    });
    const syncMappingsCalls = (mockApiGet.mock.calls as unknown as Array<[string]>).filter(([p]) => p === '/sync-mappings');
    expect(syncMappingsCalls).toHaveLength(2);
  });

  it('MAPPING_PAUSED (409, distinct from CONFLICT) shows repoint_paused_blocked toast', async () => {
    const user = userEvent.setup();
    // Real shape: syncMappings.ts returns a distinct MAPPING_PAUSED code for this guard
    // (not CONFLICT — see the duplicate-calendar-pair test below, which is also 409 but a
    // different code), so the client can tell the two 409 causes apart without parsing text.
    const pausedErr = new ApiError('Resolve the paused state before re-pointing this mapping', 409, 'MAPPING_PAUSED');
    mockApiPost.mockRejectedValueOnce(pausedErr);
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.repoint_paused_blocked');
    });
  });

  it('409 duplicate-calendar-pair conflict (CONFLICT code, distinct from the paused case) shows errors.CONFLICT, not repoint_paused_blocked', async () => {
    const user = userEvent.setup();
    // Real shape: mappingValidation.ts's duplicate-pair check returns CONFLICT (also 409,
    // like the paused-conflict guard, but a different code) — this is the case the old
    // status-only branch order used to misreport as "paused" before MAPPING_PAUSED existed.
    const dupErr = new ApiError('A sync mapping for this calendar pair already exists', 409, 'CONFLICT');
    mockApiPost.mockRejectedValueOnce(dupErr);
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('errors.CONFLICT');
    });
    expect(toast.error).not.toHaveBeenCalledWith('mappings.repoint_paused_blocked');
  });

  it('503 error shows repoint_unavailable toast', async () => {
    const user = userEvent.setup();
    const unavailErr = new ApiError('Queue down', 503);
    mockApiPost.mockRejectedValueOnce(unavailErr);
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.repoint_unavailable');
    });
  });

  it('generic repoint error (no recognized code, not 409/503) falls back to repoint_failed toast', async () => {
    const user = userEvent.setup();
    mockApiPost.mockRejectedValueOnce(new Error('Error: network blip'));
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.repoint_failed');
    });
    // Name was never touched here (calendars-only save) — edit_success must stay suppressed,
    // not fire alongside the error the way it does when details were also dirty.
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('Save enables and POST body has the new sourceCalendarId when only source changes', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altSrc = makeCal({ id: 'cal-alt-src', name: 'Alt Personal Calendar', accountEmail: 'personal@example.com' });
    setupLoad([srcCal, dstCal, altSrc], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);
    await selectAltSource(user);

    const saveBtn = screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i });
    expect(saveBtn).not.toBeDisabled();

    await user.click(saveBtn);

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string, unknown]>;
      const repointCall = calls.find(c => c[0] === '/sync-mappings/map-active/repoint');
      expect(repointCall).toBeDefined();
      expect(repointCall?.[1]).toMatchObject({
        sourceCalendarId: 'cal-alt-src',
        destinationCalendarId: 'cal-dst',
        bidirectional: false,
      });
    });
  });

  it('Save enables via the bidirectional toggle alone (source and destination untouched)', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    setupLoad([srcCal, dstCal], [activeMapping]);
    render(<MappingsPage />);
    await openEditCalendarsSection(user);

    expect(screen.getByRole('button', { name: /^mappings\.edit_save$/i })).toBeDisabled();

    await user.click(screen.getByRole('switch', { name: /mappings\.bidirectional_toggle_label/i }));

    const saveBtn = screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i });
    expect(saveBtn).not.toBeDisabled();

    await user.click(saveBtn);

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string, unknown]>;
      const repointCall = calls.find(c => c[0] === '/sync-mappings/map-active/repoint');
      expect(repointCall).toBeDefined();
      expect(repointCall?.[1]).toMatchObject({
        sourceCalendarId: 'cal-src',
        destinationCalendarId: 'cal-dst',
        bidirectional: true,
      });
    });
  });

  it('"Apply to existing blocks" checked while calendars are also dirty: repoint fires, reset does not (no double rebuild)', async () => {
    const user = userEvent.setup();
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);

    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    await user.click(screen.getByTestId('apply-to-existing-checkbox'));

    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });
    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-active/repoint')).toBe(true);
      expect(calls.some(c => c[0] === '/sync-mappings/map-active/reset')).toBe(false);
    });
  });

  it('name + calendars both dirty, both succeed: PATCH then repoint, repoint_started toast, dialog closes, list refetches', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: 'New Name' });
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await user.type(screen.getByTestId('edit-name-input-map-active'), 'New Name');
    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });
    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(mockApiPatch).toHaveBeenCalledWith('/sync-mappings/map-active', { name: 'New Name', busyBlockType: 'default' });
    });
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string, unknown]>;
      const repointCall = calls.find(c => c[0] === '/sync-mappings/map-active/repoint');
      expect(repointCall).toBeDefined();
      expect(repointCall?.[1]).toMatchObject({
        sourceCalendarId: 'cal-src',
        destinationCalendarId: 'cal-alt-dst',
        bidirectional: false,
      });
    });
    expect(toast.success).toHaveBeenCalledWith('mappings.repoint_started');
    // Only one success toast — not also a separate "details saved" toast on the happy path.
    expect(toast.success).not.toHaveBeenCalledWith('mappings.edit_success');
    await waitFor(() => {
      expect(screen.queryByText('mappings.edit_title')).not.toBeInTheDocument();
    });
    const syncMappingsCalls = (mockApiGet.mock.calls as unknown as Array<[string]>).filter(([p]) => p === '/sync-mappings');
    expect(syncMappingsCalls).toHaveLength(2);
  });

  it('name + calendars both dirty: PATCH runs first, and a repoint failure reports the details were saved', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: 'New Name' });
    const pausedErr = new ApiError('Resolve the paused state before re-pointing this mapping', 409, 'MAPPING_PAUSED');
    mockApiPost.mockRejectedValueOnce(pausedErr);
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await user.type(screen.getByTestId('edit-name-input-map-active'), 'New Name');
    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });
    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(mockApiPatch).toHaveBeenCalledWith('/sync-mappings/map-active', { name: 'New Name', busyBlockType: 'default' });
    });
    // Details half landed — told so explicitly, not folded into a blanket failure.
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.edit_success');
    });
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.repoint_paused_blocked');
    });
    // Dialog stays open since the rebuild half failed.
    expect(screen.getByText('mappings.edit_title')).toBeInTheDocument();
  });

  it('PATCH failure with the calendars section also dirty prevents the repoint call from firing', async () => {
    const user = userEvent.setup();
    // Message with 'Error:' prefix triggers getUserFriendlyError to return the fallback key
    mockApiPatch.mockRejectedValueOnce(new Error('Error: server error'));
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await user.type(screen.getByTestId('edit-name-input-map-active'), 'New Name');
    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });
    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.edit_failed');
    });
    expect(mockApiPost).not.toHaveBeenCalled();
    // Dialog stays open — the calendars change was never attempted.
    expect(screen.getByText('mappings.edit_title')).toBeInTheDocument();
  });

  it('retrying Save after a repoint failure does not resend the already-applied PATCH', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: 'New Name' });
    const pausedErr = new ApiError('Resolve the paused state before re-pointing this mapping', 409, 'MAPPING_PAUSED');
    mockApiPost.mockRejectedValueOnce(pausedErr);
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await user.type(screen.getByTestId('edit-name-input-map-active'), 'New Name');
    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });
    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.repoint_paused_blocked');
    });
    expect(mockApiPatch).toHaveBeenCalledTimes(1);

    // Retry — the name/type were already saved (recorded in editLastPatchedDetails, not by
    // mutating editTarget), so only the repoint should be attempted again, not a second PATCH.
    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.repoint_started');
    });
    expect(mockApiPatch).toHaveBeenCalledTimes(1);
    // The "details saved" toast fired once, on the first (failed) attempt — it must not
    // fire again on retry, since name/type are no longer dirty against editLastPatchedDetails.
    // (It's expected to appear once in the cumulative call history above.)
    const editSuccessCalls = (toast.success as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter(call => call[0] === 'mappings.edit_success');
    expect(editSuccessCalls).toHaveLength(1);
  });

  it('reverting the busy block type to its original value after a partial repoint failure still corrects the mapping row on retry (calendars dirty)', async () => {
    const user = userEvent.setup();
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null, busyBlockType: 'outOfOffice' });
    mockApiPost.mockRejectedValueOnce(new Error('Error: network blip'));
    mockApiPatch.mockResolvedValueOnce({ id: 'map-active', name: null, busyBlockType: 'default' });
    mockApiPost.mockResolvedValueOnce({ message: 'Repoint queued.' });
    const altDst = makeCal({ id: 'cal-alt-dst', name: 'Alt Work Calendar', accessRole: 'owner', accountEmail: 'work2@example.com' });
    setupLoad([srcCal, dstCal, altDst], [activeMapping]);
    render(<MappingsPage />);
    await openEditDialog(user);
    await selectBusyBlockType(user, 'mappings.busy_block_type_ooo');
    await user.click(screen.getByTestId('edit-calendars-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('edit-dest-trigger')).toBeInTheDocument();
    });
    await selectAltDestination(user);

    await user.click(screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('mappings.repoint_failed');
    });
    expect(mockApiPatch).toHaveBeenCalledTimes(1);

    // Revert the type back to its original value. The mapping row still holds the abandoned
    // mid-session "outOfOffice" value server-side, so the retry must still correct it — the
    // repoint's own gate (editCalendarsDirty) never breaks here since calendar fields were
    // never reverted, but the PATCH-resend decision must independently notice the type
    // reverted relative to what's persisted, not relative to the dialog-open snapshot.
    await selectBusyBlockType(user, 'mappings.busy_block_type_default');

    const retryBtn = screen.getByRole('button', { name: /mappings\.edit_save_rebuild/i });
    expect(retryBtn).not.toBeDisabled();
    await user.click(retryBtn);

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('mappings.repoint_started');
    });
    expect(mockApiPatch).toHaveBeenCalledTimes(2);
    expect(mockApiPatch).toHaveBeenLastCalledWith('/sync-mappings/map-active', { name: null, busyBlockType: 'default' });
    const repointCalls = (mockApiPost.mock.calls as unknown as Array<[string]>).filter(c => c[0] === '/sync-mappings/map-active/repoint');
    expect(repointCalls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Pending-state: data load skipped, CTA disabled
// ---------------------------------------------------------------------------

describe('MappingsPage — pending_invite state', () => {
  beforeEach(() => {
    mappingsAuthState.isPending = true;
  });

  it('does NOT call api.get when isPending (skips requireActive-gated endpoints)', async () => {
    render(<MappingsPage />);
    await new Promise<void>(r => setTimeout(r, 20));
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('New mapping button is disabled when isPending', async () => {
    render(<MappingsPage />);
    await new Promise<void>(r => setTimeout(r, 20));
    const btn = screen.getByText('mappings.new_mapping').closest('button');
    expect(btn).toBeDisabled();
  });

  it('New mapping button has aria-describedby pointing at TooltipContent when isPending', async () => {
    render(<MappingsPage />);
    await new Promise<void>(r => setTimeout(r, 20));
    const btn = screen.getByText('mappings.new_mapping').closest('button');
    const describedBy = btn?.getAttribute('aria-describedby');
    expect(describedBy).toBe('invite-cta-disabled-hint');
  });
});
