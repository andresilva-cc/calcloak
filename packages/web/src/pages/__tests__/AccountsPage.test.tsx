// / WB8
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { mockApiGet, mockApiPost, mockToastSuccess, mockToastError, mockToastWarning, authState } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
  mockToastWarning: vi.fn(),
  authState: { isPending: false },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('sonner', () => ({
  toast: {
    success: mockToastSuccess,
    error: mockToastError,
    warning: mockToastWarning,
  },
}));

vi.mock('../../api.js', () => ({
  api: { get: mockApiGet, post: mockApiPost, delete: vi.fn() },
}));

vi.mock('../../components/layouts/AuthenticatedLayout.js', () => ({
  AuthenticatedLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="layout">{children}</div>
  ),
}));

vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({
    token: 'test-token',
    isAuthenticated: true,
    userEmail: 'test@example.com',
    status: authState.isPending ? 'pending_invite' : 'active',
    isPending: authState.isPending,
    login: vi.fn(),
    logout: vi.fn(),
    refetchMe: vi.fn().mockResolvedValue(undefined),
  }),
}));

// Import after mocks
import { AccountsPage } from '../AccountsPage.js';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const accountA = {
  id: 'acc-a',
  provider: 'google',
  email: 'alice@example.com',
  status: 'active',
  createdAt: '2024-01-01',
  calendarCount: 2,
};

const mappingForA = [
  {
    id: 'map-a',
    bidirectional: false,
    lastSyncedAt: null,
    createdAt: '2024-01-01',
    sourceCalendar: { id: 'cal-a-src', name: 'Alice Personal', accountEmail: 'alice@example.com', provider: 'google' },
    destinationCalendar: { id: 'cal-a-dst', name: 'Work Alice', accountEmail: 'work@corp.com', provider: 'google' },
  },
];

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

function renderPage(search = ''): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[`/accounts${search}`]}>
      <Routes>
        <Route path="/accounts" element={<AccountsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderPageStrictMode(search = ''): ReturnType<typeof render> {
  return render(
    <React.StrictMode>
      <MemoryRouter initialEntries={[`/accounts${search}`]}>
        <Routes>
          <Route path="/accounts" element={<AccountsPage />} />
        </Routes>
      </MemoryRouter>
    </React.StrictMode>,
  );
}

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  authState.isPending = false;
});

// ---------------------------------------------------------------------------
// WB7 — URL param stripping
// ---------------------------------------------------------------------------

describe('WB7 — AccountsPage OAuth URL param stripping', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([]);
  });

  it('fires success toast when ?connected=google is present', async () => {
    renderPage('?connected=google');
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    });
  });

  it('calls window.history.replaceState to strip connected param', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    renderPage('?connected=google');
    await waitFor(() => {
      expect(replaceSpy).toHaveBeenCalledTimes(1);
    });
    const calls = replaceSpy.mock.calls as unknown as Array<[unknown, unknown, string]>;
    const calledUrl: string = calls[0]?.[2] ?? '';
    expect(calledUrl).not.toContain('connected');
    expect(calledUrl).not.toContain('error');
    replaceSpy.mockRestore();
  });

  it('fires toast exactly once (StrictMode double-invoke guard)', async () => {
    // StrictMode double-invokes effects in dev; oauthHandledRef must block the second run.
    // This test FAILS if the oauthHandledRef guard is removed from the effect.
    renderPageStrictMode('?connected=google');
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    });
    // Wait an extra tick to catch any late second invocation
    await new Promise<void>(r => setTimeout(r, 10));
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });

  it('fires warning toast when ?error=oauth_cancelled', async () => {
    renderPage('?error=oauth_cancelled');
    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledTimes(1);
    });
  });

  it('fires warning toast when ?error=identity_unavailable', async () => {
    renderPage('?error=identity_unavailable');
    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledTimes(1);
    });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  // reconnect identity guard: distinct error toast when the user
  // consents with a different provider account than the one being reconnected.
  it('fires error toast with the mismatch message when ?error=reconnect_account_mismatch', async () => {
    renderPage('?error=reconnect_account_mismatch');
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('accounts.oauth_reconnect_mismatch');
    });
    expect(mockToastWarning).not.toHaveBeenCalled();
  });

  // the calcloak_reconnect flag must not survive a failed reconnect attempt,
  // otherwise the user's NEXT connect (even a brand-new "Connect account") gets
  // mislabeled as a reconnect.
  it('clears the calcloak_reconnect flag when ?error=reconnect_account_mismatch is handled', async () => {
    sessionStorage.setItem('calcloak_reconnect', '1');
    renderPage('?error=reconnect_account_mismatch');
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('accounts.oauth_reconnect_mismatch');
    });
    expect(sessionStorage.getItem('calcloak_reconnect')).toBeNull();
  });

  it('clears the calcloak_reconnect flag on any oauth error (e.g. ?error=oauth_cancelled)', async () => {
    sessionStorage.setItem('calcloak_reconnect', '1');
    renderPage('?error=oauth_cancelled');
    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith('accounts.oauth_cancelled');
    });
    expect(sessionStorage.getItem('calcloak_reconnect')).toBeNull();
  });

  // full sequence: a mismatch error must not leak into the NEXT successful
  // connect. Without the fix, calcloak_reconnect would still be '1' on the next page load
  // and a brand-new "Connect account" success would incorrectly show reconnect_success.
  it('mismatch-then-connect sequence: a later successful connect shows provider_connected, not reconnect_success', async () => {
    sessionStorage.setItem('calcloak_reconnect', '1');
    const first = renderPage('?error=reconnect_account_mismatch');
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('accounts.oauth_reconnect_mismatch');
    });
    expect(sessionStorage.getItem('calcloak_reconnect')).toBeNull();
    first.unmount();

    renderPage('?connected=google');
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    });
    expect(mockToastSuccess).not.toHaveBeenCalledWith('accounts.reconnect_success');
  });

  it('fires error toast when ?error=some_other_error', async () => {
    renderPage('?error=some_other_error');
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledTimes(1);
    });
  });

  it('fires no toast when no oauth params present', async () => {
    renderPage();
    await waitFor(() => expect(mockApiGet).toHaveBeenCalled());
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockToastWarning).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// WB8 — disconnectMappings stale-overwrite race (real component test)
// ---------------------------------------------------------------------------

describe('WB8 — AccountsPage disconnectMappings stale-overwrite race', () => {
  it('api.get is called with a signal option when disconnectTarget is set', async () => {
    // First call: load accounts. Second call: sync-mappings.
    mockApiGet.mockResolvedValueOnce([accountA]).mockResolvedValueOnce([]);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    // The row-level disconnect button has text content 'common.disconnect'
    const disconnectBtn = screen.getByText('common.disconnect');
    fireEvent.click(disconnectBtn);

    await waitFor(() => {
      const calls = mockApiGet.mock.calls as unknown as Array<[string, { signal?: AbortSignal }]>;
      const syncCall = calls.find(c => c[0] === '/sync-mappings');
      expect(syncCall).toBeDefined();
      expect(syncCall?.[1]).toHaveProperty('signal');
      expect(syncCall?.[1]?.signal).toBeInstanceOf(AbortSignal);
    });
  });

  it('superseded fetch result does not overwrite disconnectMappings after target changes', async () => {
    // Scenario:
    //   1. Open Alice's dialog → deferred fetch #1 starts (will resolve with mappingForA)
    //   2. Close the dialog (Cancel) → cleanup: active=false, abort
    //   3. Re-open Alice's dialog → fresh active=true, fetch #2 starts (resolves immediately with [])
    //   4. Resolve stale fetch #1 AFTER fetch #2 settled
    //
    // Without `active` guard:
    //   Stale fetch #1 .then() runs. filter(alice email) matches → setDisconnectMappings([mappingForA[0]])
    //   → "Alice Personal" appears in dialog (wrong — second fetch already set [] ).
    //
    // With `active` guard:
    //   `if (!active) return;` prevents the stale update.
    //   disconnectMappings stays [] → "Alice Personal" never appears.

    mockApiGet.mockResolvedValueOnce([accountA]);

    // Fetch #1 (for first open of Alice's dialog) — deferred
    let resolveFirstFetch!: (value: typeof mappingForA) => void;
    const firstFetchPromise = new Promise<typeof mappingForA>((resolve) => {
      resolveFirstFetch = resolve;
    });

    // Fetch #2 (for second open of Alice's dialog) — resolves immediately with empty array
    mockApiGet
      .mockReturnValueOnce(firstFetchPromise)
      .mockResolvedValueOnce([]);

    renderPage();

    await waitFor(() => {
      expect(screen.getByText('alice@example.com')).toBeInTheDocument();
    });

    // Step 1: open Alice's dialog → fetch #1 starts (deferred)
    fireEvent.click(screen.getByText('common.disconnect'));

    await waitFor(() => {
      const calls = mockApiGet.mock.calls as unknown as Array<[string, unknown]>;
      expect(calls.some(c => c[0] === '/sync-mappings')).toBe(true);
    });

    // Step 2: close dialog via Cancel → effect cleanup (active=false, abort)
    fireEvent.click(screen.getByText('common.cancel'));

    // Wait for dialog to close (disconnect button becomes findable as single element again)
    await waitFor(() => {
      expect(screen.getByText('common.disconnect')).toBeInTheDocument();
    });

    // Step 3: re-open Alice's dialog → new active=true, fetch #2 starts (resolves immediately with [])
    fireEvent.click(screen.getByText('common.disconnect'));

    // Wait for fetch #2 to be called (two sync-mappings calls total now)
    await waitFor(() => {
      const calls = mockApiGet.mock.calls as unknown as Array<[string, unknown]>;
      expect(calls.filter(c => c[0] === '/sync-mappings')).toHaveLength(2);
    });

    // Confirm dialog is open and disconnectMappings is [] (fetch #2 returned [])
    // The mapping list is empty so no mapping row with source/dest calendar names is visible.
    // (exact:false needed because the <li> text is "Alice Personal → Work Alice")
    expect(screen.queryByText('Alice Personal', { exact: false })).not.toBeInTheDocument();

    // Step 4: resolve stale fetch #1 AFTER fetch #2 has settled.
    // The effect closure for fetch #1 has `active = false` (set in cleanup when Cancel closed dialog).
    resolveFirstFetch(mappingForA);

    // Allow state updates from the stale .then() to commit to the DOM.
    await new Promise<void>(r => setTimeout(r, 100));

    // Without the `active` guard: setDisconnectMappings([mappingForA[0]]) fires,
    // "Alice Personal → Work Alice" appears in the dialog mapping list → FAILS.
    // With the `active` guard: `if (!active) return;` blocks the stale update → passes.
    expect(screen.queryByText('Alice Personal', { exact: false })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// "Pause instead?" CTA in disconnect dialog
// ---------------------------------------------------------------------------

describe('AccountsPage "Pause instead?" CTA', () => {
  it('shows "Pause instead?" button in disconnect dialog', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce(mappingForA);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());
    expect(screen.getByText('mappings.pause_instead_cta')).toBeInTheDocument();
  });

  it('clicking "Pause instead?" pauses all account mappings and shows success toast', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce(mappingForA);
    mockApiPost.mockResolvedValue(undefined);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('mappings.pause_instead_cta')).toBeInTheDocument());

    fireEvent.click(screen.getByText('mappings.pause_instead_cta'));

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/sync-mappings/map-a/pause')).toBe(true);
    });
    expect(mockToastSuccess).toHaveBeenCalledWith('mappings.pause_success');
  });

  it('clicking "Pause instead?" closes the disconnect dialog', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce(mappingForA);
    mockApiPost.mockResolvedValue(undefined);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('mappings.pause_instead_cta')).toBeInTheDocument());

    fireEvent.click(screen.getByText('mappings.pause_instead_cta'));

    await waitFor(() => {
      expect(screen.queryByText('accounts.disconnect_title')).not.toBeInTheDocument();
    });
  });

  it('shows error toast when all mapping pauses fail (partial failure — all reject)', async () => {
    const mappingsForAMultiple = [
      { ...mappingForA[0], id: 'map-a1' },
      { ...mappingForA[0], id: 'map-a2' },
    ];
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce(mappingsForAMultiple);
    // All pause calls reject
    mockApiPost.mockRejectedValue(new Error('Network error'));

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('mappings.pause_instead_cta')).toBeInTheDocument());

    fireEvent.click(screen.getByText('mappings.pause_instead_cta'));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalled();
    });
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it('shows error toast when some mapping pauses fail (partial failure — one rejects)', async () => {
    const mappingsForAMultiple = [
      { ...mappingForA[0], id: 'map-a1' },
      { ...mappingForA[0], id: 'map-a2' },
    ];
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce(mappingsForAMultiple);
    // First succeeds, second fails
    mockApiPost
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Network error'));

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('mappings.pause_instead_cta')).toBeInTheDocument());

    fireEvent.click(screen.getByText('mappings.pause_instead_cta'));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalled();
    });
    // Must NOT claim success when some mappings remain unpaused
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it('does not render a cleanup checkbox in the disconnect dialog', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce(mappingForA);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows the visibility warning in the disconnect dialog', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce([]);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());
    expect(document.querySelector('[role="note"]')).not.toBeNull();
  });

  it('confirming disconnect always calls POST /accounts/:id/cleanup (never DELETE)', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce([]);
    mockApiPost.mockResolvedValueOnce(undefined);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());

    fireEvent.click(screen.getByText('accounts.disconnect_button'));

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/accounts/acc-a/cleanup')).toBe(true);
    });
  });

  it('success toast after disconnect is account_disconnected_with_cleanup', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce([]);
    mockApiPost.mockResolvedValueOnce(undefined);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());

    fireEvent.click(screen.getByText('accounts.disconnect_button'));

    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith('accounts.account_disconnected_with_cleanup');
    });
  });

  it('"Pause instead?" CTA is disabled until mappings have loaded', async () => {
    mockApiGet.mockResolvedValueOnce([accountA]);

    // mappings fetch stays pending
    let resolveMappings!: (v: typeof mappingForA) => void;
    const mappingsPromise = new Promise<typeof mappingForA>((resolve) => {
      resolveMappings = resolve;
    });
    mockApiGet.mockReturnValueOnce(mappingsPromise);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());

    // While mappings are still loading, CTA must be disabled
    const cta = screen.getByText('mappings.pause_instead_cta').closest('button');
    expect(cta).toBeDisabled();

    // After mappings load, CTA becomes enabled
    resolveMappings(mappingForA);
    await waitFor(() => {
      expect(cta).not.toBeDisabled();
    });
  });
});

// ---------------------------------------------------------------------------
// Reconnect confirmation toast
// ---------------------------------------------------------------------------

describe('reconnect confirmation toast', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([]);
  });

  it('shows reconnect_success toast when ?connected=google and calcloak_reconnect session flag is set', async () => {
    sessionStorage.setItem('calcloak_reconnect', '1');
    renderPage('?connected=google');
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith('accounts.reconnect_success');
    });
    expect(sessionStorage.getItem('calcloak_reconnect')).toBeNull();
  });

  it('shows provider_connected toast when ?connected=google and calcloak_reconnect flag is NOT set', async () => {
    sessionStorage.removeItem('calcloak_reconnect');
    renderPage('?connected=google');
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    });
    expect(mockToastSuccess).not.toHaveBeenCalledWith('accounts.reconnect_success');
  });
});

// ---------------------------------------------------------------------------
// per-row Reconnect sends the account id as accountId
// ---------------------------------------------------------------------------

describe('per-row Reconnect includes accountId', () => {
  let originalLocationDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalLocationDescriptor = Object.getOwnPropertyDescriptor(window, 'location');
    Object.defineProperty(window, 'location', { value: { href: '' }, writable: true });
  });

  afterEach(() => {
    if (originalLocationDescriptor !== undefined) {
      Object.defineProperty(window, 'location', originalLocationDescriptor);
    }
  });

  it('sends the broken account id as accountId when clicking the per-row Reconnect button', async () => {
    const brokenAccount = { ...accountA, id: 'acc-broken', status: 'needs_reauth' };
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve([brokenAccount]);
      if (path.includes('/accounts/connect/')) return Promise.resolve({ url: 'https://oauth.example.com/auth' });
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());
    fireEvent.click(screen.getByText('accounts.reconnect'));

    await waitFor(() => {
      const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
      const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
      expect(connectCall).toBeDefined();
      const [path, query] = (connectCall?.[0] ?? '').split('?');
      expect(path).toBe('/accounts/connect/google');
      const params = new URLSearchParams(query);
      expect(params.get('accountId')).toBe('acc-broken');
    });
  });

  it('does NOT include accountId when connecting a NEW account (header Connect account CTA)', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve([]);
      if (path.includes('/accounts/connect/')) return Promise.resolve({ url: 'https://oauth.example.com/auth' });
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    renderPage();
    await waitFor(() => expect(screen.getByText('accounts.no_accounts_title')).toBeInTheDocument());
    // Two elements share this text: the header dropdown trigger and the empty-state
    // action button. The empty-state action calls connectProvider('google') directly.
    const connectButtons = screen.getAllByText('accounts.connect_account');
    fireEvent.click(connectButtons[connectButtons.length - 1] as HTMLElement);

    await waitFor(() => {
      const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
      const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
      expect(connectCall).toBeDefined();
      const [, query] = (connectCall?.[0] ?? '').split('?');
      const params = new URLSearchParams(query);
      expect(params.has('accountId')).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// Disconnect affected-mappings summary
// ---------------------------------------------------------------------------

describe('disconnect affected-mappings summary', () => {
  it('shows disconnect_mappings_summary when disconnect dialog has affected mappings', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce(mappingForA);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('accounts.disconnect_mappings_summary')).toBeInTheDocument());
  });

  it('does not show summary when there are no affected mappings', async () => {
    mockApiGet
      .mockResolvedValueOnce([accountA])
      .mockResolvedValueOnce([]);

    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());

    fireEvent.click(screen.getByText('common.disconnect'));
    await waitFor(() => expect(screen.getByText('accounts.disconnect_title')).toBeInTheDocument());
    expect(screen.queryByText('accounts.disconnect_mappings_summary')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Pending-state: data load skipped, CTA disabled, no live OAuth CTA
// ---------------------------------------------------------------------------

describe('AccountsPage — pending_invite state', () => {
  beforeEach(() => {
    authState.isPending = true;
  });

  it('does NOT call api.get when isPending (skips requireActive-gated endpoint)', async () => {
    renderPage();
    // Give any pending effects time to settle
    await new Promise<void>(r => setTimeout(r, 20));
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('renders the empty state (no accounts) without calling the API', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('accounts.no_accounts_title')).toBeInTheDocument();
    });
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('primary Connect Account button is disabled when isPending', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('accounts.no_accounts_title')).toBeInTheDocument();
    });
    // The ConnectAccountDropdown button is the primary CTA in the page header
    const connectBtn = screen.getAllByText('accounts.connect_account')[0];
    expect(connectBtn?.closest('button')).toBeDisabled();
  });

  it('empty state has no live OAuth CTA (action prop dropped) when isPending', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('accounts.no_accounts_title')).toBeInTheDocument();
    });
    // The empty-state action would call connectProvider — there should only be one
    // 'accounts.connect_account' text (the header button), not two (header + empty-state CTA)
    const allConnectBtns = screen.getAllByText('accounts.connect_account');
    // Only the header button should exist; the empty-state action should be absent
    expect(allConnectBtns).toHaveLength(1);
  });
});
