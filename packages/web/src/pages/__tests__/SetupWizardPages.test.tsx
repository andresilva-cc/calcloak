// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type * as ReactRouterDom from 'react-router-dom';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function mockT(key: string, params?: Record<string, unknown>): string {
  if (params !== undefined) {
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)),
      key,
    );
  }
  return key;
}

const mockI18n = {
  changeLanguage: vi.fn().mockResolvedValue(undefined),
  language: 'en-US',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: mockT,
    i18n: mockI18n,
  }),
}));

const mockNavigate = vi.fn();
const mockSetSearchParams = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouterDom>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
    useSearchParams: () => [new URLSearchParams(), mockSetSearchParams],
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('../../api.js', () => ({
  api: {
    get: vi.fn().mockResolvedValue([]),
    post: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({
    user: { id: 'u1', email: 'test@example.com', displayName: 'Test' },
    token: 'tok',
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock('../../components/AppHeader.js', () => ({
  AppHeader: ({ wizardMode }: { wizardMode?: boolean }) => (
    <header data-testid="app-header" data-wizard-mode={wizardMode ? 'true' : 'false'} />
  ),
}));

// Import after mocks
import userEvent from '@testing-library/user-event';
import { SetupAccountsPage } from '../SetupAccountsPage.js';
import { SetupCalendarsPage } from '../SetupCalendarsPage.js';
import { SetupWizardMappingsPage } from '../SetupWizardMappingsPage.js';
import { SetupConfirmPage } from '../SetupConfirmPage.js';
import { api } from '../../api.js';

afterEach(() => {
  cleanup();
});

function renderPage(Component: React.ComponentType): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <Component />
    </MemoryRouter>,
  );
}

// -------------------------------------------------------------------
// SetupAccountsPage (Step 1)
// -------------------------------------------------------------------
describe('SetupAccountsPage', () => {
  it('renders WizardLayout (has stepper nav)', () => {
    const { container } = renderPage(SetupAccountsPage);
    const nav = container.querySelector('nav[aria-label="setup.stepper.progress_aria"]');
    expect(nav).not.toBeNull();
  });

  it('page title uses heading font, text-primary color token, and correct size', () => {
    const { container } = renderPage(SetupAccountsPage);
    const h1 = container.querySelector('h1');
    expect(h1).not.toBeNull();
    expect(h1?.className).toContain('text-primary');
  });

  it('page title uses heading-3 level size class (text-xl or text-2xl)', () => {
    const { container } = renderPage(SetupAccountsPage);
    const h1 = container.querySelector('h1');
    const cls = h1?.className ?? '';
    expect(cls.match(/text-xl|text-2xl/)).not.toBeNull();
  });

  it('Next button uses primary variant', () => {
    const { container } = renderPage(SetupAccountsPage);
    // Primary button has accent background
    const primaryButtons = Array.from(container.querySelectorAll('button')).filter(
      btn => btn.className.includes('bg-accent'),
    );
    expect(primaryButtons.length).toBeGreaterThan(0);
  });

  it('Next button is disabled when no accounts loaded', () => {
    const { container } = renderPage(SetupAccountsPage);
    const buttons = Array.from(container.querySelectorAll('button')).filter(
      btn => btn.className.includes('bg-accent'),
    );
    // Should be disabled (0 accounts)
    const nextBtn = buttons[0];
    expect(nextBtn?.disabled).toBe(true);
  });

  it('no hardcoded strings — title uses t() key', () => {
    renderPage(SetupAccountsPage);
    expect(screen.getByText('setup.accounts.title')).toBeInTheDocument();
  });
});

// -------------------------------------------------------------------
// SetupCalendarsPage (Step 2)
// -------------------------------------------------------------------
describe('SetupCalendarsPage', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('renders WizardLayout (has stepper nav)', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const nav = container.querySelector('nav[aria-label="setup.stepper.progress_aria"]');
    expect(nav).not.toBeNull();
  });

  it('page title uses text-primary color token', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const h1 = container.querySelector('h1');
    expect(h1?.className).toContain('text-primary');
  });

  it('"SOURCE CALENDARS" overline has gradient-text class', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const overlines = container.querySelectorAll('[class*="bg-clip-text"]');
    expect(overlines.length).toBeGreaterThan(0);
  });

  it('"DESTINATION CALENDAR" overline has gradient-text class', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const overlines = Array.from(container.querySelectorAll('[class*="bg-clip-text"]'));
    expect(overlines.length).toBeGreaterThanOrEqual(2);
  });

  it('gradient separator exists between source and destination sections', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const separator = container.querySelector('[class*="gradient-line"]');
    expect(separator).not.toBeNull();
  });

  it('content is inside a card with bg-surface, border-subtle, and rounded-xl', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const card = container.querySelector('[class*="bg-surface"][class*="rounded-xl"]');
    expect(card).not.toBeNull();
    expect(card?.className).toContain('border-subtle');
  });

  it('Back button uses default variant (surface background)', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const backButtons = Array.from(container.querySelectorAll('button')).filter(
      btn => btn.className.includes('bg-surface'),
    );
    expect(backButtons.length).toBeGreaterThan(0);
  });

  it('no hardcoded strings — title uses t() key', () => {
    renderPage(SetupCalendarsPage);
    expect(screen.getByText('setup.calendars.title')).toBeInTheDocument();
  });

  it('source heading uses t() key', () => {
    renderPage(SetupCalendarsPage);
    expect(screen.getByText('setup.calendars.source_heading')).toBeInTheDocument();
  });

  it('destination heading uses t() key', () => {
    renderPage(SetupCalendarsPage);
    expect(screen.getByText('setup.calendars.destination_heading')).toBeInTheDocument();
  });

  it('does not use native checkbox inputs — uses Radix checkbox (no <input type="checkbox">)', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const nativeCheckboxes = container.querySelectorAll('input[type="checkbox"]');
    expect(nativeCheckboxes.length).toBe(0);
  });

  it('does not use native radio inputs — uses Radix RadioGroupItem (no <input type="radio">)', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const nativeRadios = container.querySelectorAll('input[type="radio"]');
    expect(nativeRadios.length).toBe(0);
  });

  it('Next writes setup_sources and setup_destination to localStorage, not sessionStorage', async () => {
    const srcCalendar = {
      id: 'src-1', accountId: 'a1', externalId: 'ext-src-1',
      name: 'PersonalCal', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    const destCalendar = {
      id: 'dst-1', accountId: 'a2', externalId: 'ext-dst-1',
      name: 'WorkCal', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@work.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [srcCalendar, destCalendar], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    // Wait for calendars to load (both appear in source+destination sections)
    await waitFor(() => expect(screen.getAllByText('PersonalCal').length).toBeGreaterThan(0));
    // Select source checkbox by accessible name (PersonalCal label wraps the Radix Checkbox)
    const sourceCheckbox = screen.getByRole('checkbox', { name: 'PersonalCal' });
    await userEvent.click(sourceCheckbox);
    // Select destination radio by accessible name (WorkCal label wraps the Radix RadioGroupItem)
    const destRadio = screen.getByRole('radio', { name: 'WorkCal' });
    await userEvent.click(destRadio);
    // Click Next
    const nextBtn = screen.getByText('common.next').closest('button')!;
    await userEvent.click(nextBtn);
    expect(localStorage.getItem('setup_sources')).toContain('src-1');
    expect(localStorage.getItem('setup_destination')).toBe('dst-1');
    expect(sessionStorage.getItem('setup_sources')).toBeNull();
    expect(sessionStorage.getItem('setup_destination')).toBeNull();
  });

  it('read-only calendar is disabled as destination but selectable as source', async () => {
    const writableCal = {
      id: 'writ-1', accountId: 'a1', externalId: 'ext-writ-1',
      name: 'WritableCal', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    const readOnlyCal = {
      id: 'ro-1', accountId: 'a1', externalId: 'ext-ro-1',
      name: 'ReadOnlyCal', accessRole: 'reader', isWritable: false, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [writableCal, readOnlyCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('ReadOnlyCal').length).toBeGreaterThan(0));

    // The source checkbox for ReadOnlyCal should NOT be disabled (read-only is a valid source)
    const srcCheckboxes = screen.getAllByRole('checkbox');
    const roSrcCheckbox = srcCheckboxes.find((cb) => {
      const label = cb.closest('label');
      return label?.textContent?.includes('ReadOnlyCal');
    });
    expect(roSrcCheckbox).toBeDefined();
    expect(roSrcCheckbox?.getAttribute('aria-disabled')).not.toBe('true');
    expect((roSrcCheckbox as HTMLInputElement | undefined)?.disabled).toBeFalsy();

    // The destination radio for ReadOnlyCal should be disabled
    const destRadios = screen.getAllByRole('radio');
    const roDestRadio = destRadios.find((r) => {
      const label = r.closest('label');
      return label?.textContent?.includes('ReadOnlyCal');
    });
    expect(roDestRadio).toBeDefined();
    expect((roDestRadio as HTMLInputElement | undefined)?.disabled).toBe(true);
  });

  it('renders kind badge for holiday calendar', async () => {
    const holidayCal = {
      id: 'hol-1', accountId: 'a1', externalId: 'ext-hol-1',
      name: 'Holidays', accessRole: 'reader', isWritable: false, calendarKind: 'holiday',
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [holidayCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('Holidays').length).toBeGreaterThan(0));
    expect(screen.getAllByText('setup.calendars.calendar_kind_holiday').length).toBeGreaterThan(0);
  });

  it('renders kind badge for subscribed calendar', async () => {
    const subscribedCal = {
      id: 'sub-1', accountId: 'a1', externalId: 'ext-sub-1',
      name: 'Sports', accessRole: 'reader', isWritable: false, calendarKind: 'subscribed',
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [subscribedCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('Sports').length).toBeGreaterThan(0));
    expect(screen.getAllByText('setup.calendars.calendar_kind_subscribed').length).toBeGreaterThan(0);
  });

  it('renders kind badge for group calendar (mapped to shared label)', async () => {
    const groupCal = {
      id: 'grp-1', accountId: 'a1', externalId: 'ext-grp-1',
      name: 'Team Cal', accessRole: 'reader', isWritable: false, calendarKind: 'group',
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [groupCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('Team Cal').length).toBeGreaterThan(0));
    expect(screen.getAllByText('setup.calendars.calendar_kind_shared').length).toBeGreaterThan(0);
  });

  it('freeBusyReader calendar is disabled as source', async () => {
    const freeBusyCal = {
      id: 'fb-1', accountId: 'a1', externalId: 'ext-fb-1',
      name: 'FreeBusyCal', accessRole: 'freeBusyReader', isWritable: false, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [freeBusyCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('FreeBusyCal').length).toBeGreaterThan(0));

    // Source checkbox should be disabled
    const srcCheckboxes = screen.getAllByRole('checkbox');
    const fbCheckbox = srcCheckboxes.find((cb) => {
      const label = cb.closest('label');
      return label?.textContent?.includes('FreeBusyCal');
    });
    expect(fbCheckbox).toBeDefined();
    expect((fbCheckbox as HTMLInputElement | undefined)?.disabled).toBe(true);
  });

  it('renders read-only badge for calendar with isWritable=false', async () => {
    const roCal = {
      id: 'ro-2', accountId: 'a1', externalId: 'ext-ro-2',
      name: 'ROCal', accessRole: 'reader', isWritable: false, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [roCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('ROCal').length).toBeGreaterThan(0));
    expect(screen.getAllByText('setup.calendars.read_only_badge').length).toBeGreaterThan(0);
  });

  it('freeBusyReader calendar is disabled as destination (fail-closed)', async () => {
    const writableCal = {
      id: 'writ-2', accountId: 'a1', externalId: 'ext-writ-2',
      name: 'WritableForSrc', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    const freeBusyCal = {
      id: 'fb-2', accountId: 'a1', externalId: 'ext-fb-2',
      name: 'FreeBusyDest', accessRole: 'freeBusyReader', isWritable: null, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [writableCal, freeBusyCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('FreeBusyDest').length).toBeGreaterThan(0));

    // Destination radio for freeBusyReader must be disabled
    const destRadios = screen.getAllByRole('radio');
    const fbDestRadio = destRadios.find((r) => {
      const label = r.closest('label');
      return label?.textContent?.includes('FreeBusyDest');
    });
    expect(fbDestRadio).toBeDefined();
    expect((fbDestRadio as HTMLInputElement | undefined)?.disabled).toBe(true);
  });

  it('legacy isWritable=null && accessRole=reader calendar is disabled as destination', async () => {
    const writableCal = {
      id: 'writ-3', accountId: 'a1', externalId: 'ext-writ-3',
      name: 'WritableRef', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    const legacyCal = {
      id: 'leg-1', accountId: 'a1', externalId: 'ext-leg-1',
      name: 'LegacyCal', accessRole: 'reader', isWritable: null, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [writableCal, legacyCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('LegacyCal').length).toBeGreaterThan(0));

    const destRadios = screen.getAllByRole('radio');
    const legacyDestRadio = destRadios.find((r) => {
      const label = r.closest('label');
      return label?.textContent?.includes('LegacyCal');
    });
    expect(legacyDestRadio).toBeDefined();
    expect((legacyDestRadio as HTMLInputElement | undefined)?.disabled).toBe(true);
  });

  it('owner/writer calendar is enabled as destination', async () => {
    const ownerCal = {
      id: 'own-1', accountId: 'a1', externalId: 'ext-own-1',
      name: 'OwnerCal', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    const writerCal = {
      id: 'wtr-1', accountId: 'a1', externalId: 'ext-wtr-1',
      name: 'WriterCal', accessRole: 'writer', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [ownerCal, writerCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('OwnerCal').length).toBeGreaterThan(0));

    const destRadios = screen.getAllByRole('radio');
    const ownerDestRadio = destRadios.find((r) => {
      const label = r.closest('label');
      return label?.textContent?.includes('OwnerCal');
    });
    const writerDestRadio = destRadios.find((r) => {
      const label = r.closest('label');
      return label?.textContent?.includes('WriterCal');
    });
    expect(ownerDestRadio).toBeDefined();
    expect((ownerDestRadio as HTMLInputElement | undefined)?.disabled).toBeFalsy();
    expect(writerDestRadio).toBeDefined();
    expect((writerDestRadio as HTMLInputElement | undefined)?.disabled).toBeFalsy();
  });

  it('disabled source row shows visible inline reason text', async () => {
    const freeBusyCal = {
      id: 'fb-3', accountId: 'a1', externalId: 'ext-fb-3',
      name: 'FreeBusySrc', accessRole: 'freeBusyReader', isWritable: false, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [freeBusyCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('FreeBusySrc').length).toBeGreaterThan(0));

    // The freebusy tooltip text must be visible as static inline text (not just tooltip)
    expect(screen.getAllByText('setup.calendars.freebusy_source_tooltip').length).toBeGreaterThan(0);
  });

  it('disabled destination row shows visible inline reason text', async () => {
    const writableCal = {
      id: 'writ-4', accountId: 'a1', externalId: 'ext-writ-4',
      name: 'WritableSrcRef', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    const roCal = {
      id: 'ro-3', accountId: 'a1', externalId: 'ext-ro-3',
      name: 'ReadOnlyDest', accessRole: 'reader', isWritable: false, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [writableCal, roCal], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => expect(screen.getAllByText('ReadOnlyDest').length).toBeGreaterThan(0));

    // The read-only dest tooltip text must be visible as static inline text
    expect(screen.getAllByText('setup.calendars.read_only_dest_tooltip').length).toBeGreaterThan(0);
  });
});

// -------------------------------------------------------------------
// SetupWizardMappingsPage (Step 3)
// -------------------------------------------------------------------
describe('SetupWizardMappingsPage', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('renders WizardLayout (has stepper nav)', () => {
    const { container } = renderPage(SetupWizardMappingsPage);
    const nav = container.querySelector('nav[aria-label="setup.stepper.progress_aria"]');
    expect(nav).not.toBeNull();
  });

  it('page title uses text-primary color token', () => {
    const { container } = renderPage(SetupWizardMappingsPage);
    const h1 = container.querySelector('h1');
    expect(h1?.className).toContain('text-primary');
  });

  it('empty state has Link2 icon rendered (svg with aria-hidden)', async () => {
    // Seed valid localStorage keys so the component does not navigate away. //
    // api.get returns a calendar list with the destination but NO matching source
    // → pendingMappings is empty → empty state renders with Link2 icon.
    localStorage.setItem('setup_sources', JSON.stringify(['src-missing']));
    localStorage.setItem('setup_destination', 'dst-1');
    const destCalendar = {
      id: 'dst-1', accountId: 'a1', externalId: 'ext-dst-1',
      name: 'Work', accessRole: 'owner', provider: 'google', accountEmail: 'me@work.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce([destCalendar]);
    const { container } = renderPage(SetupWizardMappingsPage);
    // Wait for loading to finish and empty state to appear
    const emptyIcon = await screen.findByRole('heading', { name: 'setup.mapping.no_mappings_title' });
    expect(emptyIcon).toBeInTheDocument();
    const svgIcon = container.querySelector('svg[aria-hidden="true"]');
    expect(svgIcon).not.toBeNull();
  });

  it('empty-state CTA shows no_mappings_cta key and navigates to /setup/calendars', async () => {
    localStorage.setItem('setup_sources', JSON.stringify(['src-missing']));
    localStorage.setItem('setup_destination', 'dst-1');
    const destCalendar = {
      id: 'dst-1', accountId: 'a1', externalId: 'ext-dst-1',
      name: 'Work', accessRole: 'owner', provider: 'google', accountEmail: 'me@work.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce([destCalendar]);
    renderPage(SetupWizardMappingsPage);
    const ctaButton = await screen.findByRole('button', { name: 'setup.mapping.no_mappings_cta' });
    expect(ctaButton).toBeInTheDocument();
    ctaButton.click();
    expect(mockNavigate).toHaveBeenCalledWith('/setup/calendars');
  });

  it('no hardcoded strings — title key is used when rendered', async () => {
    // Seed valid localStorage keys; api.get returns a destination so the component renders.
    localStorage.setItem('setup_sources', JSON.stringify(['src-missing']));
    localStorage.setItem('setup_destination', 'dst-1');
    const destCalendar = {
      id: 'dst-1', accountId: 'a1', externalId: 'ext-dst-1',
      name: 'Work', accessRole: 'owner', provider: 'google', accountEmail: 'me@work.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce([destCalendar]);
    const { container } = renderPage(SetupWizardMappingsPage);
    // Wait for the non-loading state
    await waitFor(() => {
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    });
    const h1 = container.querySelector('h1');
    expect(h1).not.toBeNull();
    expect(h1?.textContent).toBe('setup.mapping.title');
  });

  it('ArrowRight icon in mapping rows uses text-accent, not text-muted', async () => {
    // Seed both source and destination so mappings render.
    localStorage.setItem('setup_sources', JSON.stringify(['src-1']));
    localStorage.setItem('setup_destination', 'dst-1');
    const srcCalendar = {
      id: 'src-1', accountId: 'a1', externalId: 'ext-src-1',
      name: 'Personal', accessRole: 'owner', provider: 'google', accountEmail: 'me@gmail.com',
    };
    const destCalendar = {
      id: 'dst-1', accountId: 'a2', externalId: 'ext-dst-1',
      name: 'Work', accessRole: 'owner', provider: 'google', accountEmail: 'me@work.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce([srcCalendar, destCalendar]);
    const { container } = renderPage(SetupWizardMappingsPage);
    // Wait for mapping rows to render (loading skeleton gone)
    await waitFor(() => {
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    });
    // Lucide renders the class on the SVG itself, so select svg.text-accent
    const accentArrows = container.querySelectorAll('svg.text-accent');
    expect(accentArrows.length).toBeGreaterThan(0);
    // Must NOT carry text-muted
    const mutedArrows = container.querySelectorAll('svg.text-muted');
    expect(mutedArrows.length).toBe(0);
  });

  it('progress survives remount — valid localStorage data does not redirect', async () => {
    // localStorage persists across remounts (simulates reload)
    mockNavigate.mockClear();
    localStorage.setItem('setup_sources', JSON.stringify(['src-1']));
    localStorage.setItem('setup_destination', 'dst-1');
    const srcCalendar = {
      id: 'src-1', accountId: 'a1', externalId: 'ext-src-1',
      name: 'PersonalRemount', accessRole: 'owner', provider: 'google', accountEmail: 'me@gmail.com',
    };
    const destCalendar = {
      id: 'dst-1', accountId: 'a2', externalId: 'ext-dst-1',
      name: 'WorkRemount', accessRole: 'owner', provider: 'google', accountEmail: 'me@work.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce([srcCalendar, destCalendar]);
    // First mount
    const { unmount } = renderPage(SetupWizardMappingsPage);
    await waitFor(() => {
      expect(screen.getByText('PersonalRemount')).toBeInTheDocument();
    });
    unmount();
    cleanup();
    // Second mount (simulate reload — localStorage persists, sessionStorage would not)
    mockNavigate.mockClear();
    (api.get as unknown as MockInstance).mockResolvedValueOnce([srcCalendar, destCalendar]);
    renderPage(SetupWizardMappingsPage);
    await waitFor(() => {
      expect(screen.getByText('PersonalRemount')).toBeInTheDocument();
    });
    expect(mockNavigate).not.toHaveBeenCalledWith('/setup/calendars');
  });
});

// -------------------------------------------------------------------
// SetupConfirmPage (Step 4)
// -------------------------------------------------------------------
describe('SetupConfirmPage', () => {
  const fakeMappings = JSON.stringify([
    {
      sourceCalendarId: 'src-1',
      destinationCalendarId: 'dst-1',
      sourceName: 'Personal',
      destinationName: 'Work',
      sourceEmail: 'me@gmail.com',
      destinationEmail: 'me@work.com',
      sourceProvider: 'google',
      destinationProvider: 'google',
    },
  ]);

  function renderConfirmPage(): ReturnType<typeof render> {
    localStorage.setItem('setup_pending_mappings', fakeMappings);
    return renderPage(SetupConfirmPage);
  }

  afterEach(() => {
    localStorage.clear();
  });

  it('renders WizardLayout (has stepper nav)', () => {
    const { container } = renderConfirmPage();
    const nav = container.querySelector('nav[aria-label="setup.stepper.progress_aria"]');
    expect(nav).not.toBeNull();
  });

  it('page title uses text-primary color token', () => {
    const { container } = renderConfirmPage();
    const h1 = container.querySelector('h1');
    expect(h1?.className).toContain('text-primary');
  });

  it('"Start syncing" primary button uses primary variant (accent background)', () => {
    const { container } = renderConfirmPage();
    const primaryButtons = Array.from(container.querySelectorAll('button')).filter(
      btn => btn.className.includes('bg-accent'),
    );
    expect(primaryButtons.length).toBeGreaterThan(0);
  });

  it('"Start syncing" button uses default size (h-10, not h-12)', () => {
    const { container } = renderConfirmPage();
    const primaryButtons = Array.from(container.querySelectorAll('button')).filter(
      btn => btn.className.includes('bg-accent'),
    );
    const startBtn = primaryButtons[0];
    const cls = startBtn?.className ?? '';
    expect(cls).toContain('h-10');
    expect(cls).not.toContain('h-12');
  });

  it('privacy alert does not render double icons', () => {
    const { container } = renderConfirmPage();
    const alert = container.querySelector('[role="alert"]');
    const icons = alert?.querySelectorAll('svg');
    // Alert renders exactly 1 icon (the built-in AlertIcon) — no extra Shield icon
    expect(icons?.length).toBe(1);
  });

  it('mapping row ArrowRight icon uses text-accent token', async () => {
    const { container } = renderConfirmPage();
    // Wait for loading to complete so mapping rows render
    await waitFor(() => {
      expect(container.querySelector('[aria-busy]')).toBeNull();
    });
    // ArrowRight SVG is rendered inside an element with text-accent
    const accentIcons = container.querySelectorAll('.text-accent svg, svg.text-accent');
    expect(accentIcons.length).toBeGreaterThan(0);
  });

  it('summary card has bg-surface, border-subtle, and rounded-xl', () => {
    const { container } = renderConfirmPage();
    const card = container.querySelector('[class*="bg-surface"][class*="rounded-xl"]');
    expect(card).not.toBeNull();
    expect(card?.className).toContain('border-subtle');
  });

  it('no hardcoded strings — title uses t() key', () => {
    renderConfirmPage();
    expect(screen.getByText('setup.confirm.title')).toBeInTheDocument();
  });

  it('DESTINATION_CALENDAR_READ_ONLY error code is shown as friendly message', async () => {
    localStorage.setItem('setup_pending_mappings', fakeMappings);
    const err = Object.assign(new Error('read only'), { code: 'DESTINATION_CALENDAR_READ_ONLY' });
    // api.get is called for accounts; api.post is called for mapping create
    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    (api.post as unknown as MockInstance).mockRejectedValueOnce(err);
    const { container } = renderPage(SetupConfirmPage);
    // Wait for loading to complete
    await waitFor(() => {
      expect(container.querySelector('[aria-busy]')).toBeNull();
    });
    // Find and click "Start syncing" button
    const startBtn = await waitFor(() => {
      const btn = Array.from(container.querySelectorAll('button')).find(
        b => b.className.includes('bg-accent') && !b.disabled,
      );
      expect(btn).toBeDefined();
      return btn!;
    });
    await userEvent.click(startBtn);
    await waitFor(() => {
      expect(screen.getByText(/errors\.DESTINATION_CALENDAR_READ_ONLY/)).toBeInTheDocument();
    });
  });
});

// -------------------------------------------------------------------
// SetupConfirmPage — retry / continue-with-successful
// -------------------------------------------------------------------
describe('SetupConfirmPage — partial failure retry', () => {
  const twoMappings = JSON.stringify([
    {
      sourceCalendarId: 'src-A',
      destinationCalendarId: 'dst-A',
      sourceName: 'CalA',
      destinationName: 'Work',
      sourceEmail: 'a@gmail.com',
      destinationEmail: 'me@work.com',
      sourceProvider: 'google',
      destinationProvider: 'google',
    },
    {
      sourceCalendarId: 'src-B',
      destinationCalendarId: 'dst-B',
      sourceName: 'CalB',
      destinationName: 'Work',
      sourceEmail: 'b@gmail.com',
      destinationEmail: 'me@work.com',
      sourceProvider: 'google',
      destinationProvider: 'google',
    },
  ]);

  function renderPartialPage(): ReturnType<typeof render> {
    localStorage.setItem('setup_pending_mappings', twoMappings);
    return renderPage(SetupConfirmPage);
  }

  afterEach(() => {
    localStorage.clear();
    mockNavigate.mockClear();
    (api.get as unknown as MockInstance).mockReset();
    (api.get as unknown as MockInstance).mockResolvedValue([]);
    (api.post as unknown as MockInstance).mockReset();
    (api.post as unknown as MockInstance).mockResolvedValue({});
  });

  async function submitAndWaitForPartialFailure(): Promise<void> {
    // api.post: first call succeeds (CalA), second fails (CalB)
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'cala-id' }) // CalA succeeds
      .mockRejectedValueOnce(new Error('server error')); // CalB fails

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });

    await userEvent.click(screen.getByTestId('confirm-primary-cta'));
  }

  it('after partial failure: primary CTA changes to retry label', async () => {
    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    renderPartialPage();
    await submitAndWaitForPartialFailure();

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta').textContent).toMatch(/setup\.confirm\.retry_failed/);
    });
  });

  it('after partial failure: "Continue with successful" action appears', async () => {
    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    renderPartialPage();
    await submitAndWaitForPartialFailure();

    await waitFor(() => {
      expect(screen.getByText('setup.confirm.continue_with_successful')).toBeInTheDocument();
    });
  });

  it('after partial failure: success badge for CalA and error badge for CalB are shown', async () => {
    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    const { container } = renderPartialPage();
    await submitAndWaitForPartialFailure();

    await waitFor(() => {
      expect(screen.getByText('setup.confirm.mapping_created')).toBeInTheDocument();
      expect(screen.getByText('setup.confirm.mapping_failed')).toBeInTheDocument();
    });
    // Verify CalA (first mapping) has success badge and CalB (second) has error badge
    const mappingRows = container.querySelectorAll('[class*="divide-y"] > div');
    expect(mappingRows[0]?.textContent).toContain('setup.confirm.mapping_created');
    expect(mappingRows[1]?.textContent).toContain('setup.confirm.mapping_failed');
  });

  it('retry skips already-successful mapping: api.post called only once for CalB', async () => {
    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    renderPartialPage();
    await submitAndWaitForPartialFailure();

    // Wait for partial-failure state
    await waitFor(() => {
      expect(screen.getByText('setup.confirm.continue_with_successful')).toBeInTheDocument();
    });

    const callCountAfterFirstSubmit = (api.post as unknown as MockInstance).mock.calls.length;

    // CalB retry returns an ID so the poller can match it
    (api.post as unknown as MockInstance).mockResolvedValueOnce({ id: 'calb-retry-id' }); // CalB retry
    (api.post as unknown as MockInstance).mockResolvedValueOnce({}); // /sync/trigger
    // Baseline GET: returns both mappings (calA from prev attempt, calB just created)
    (api.get as unknown as MockInstance).mockResolvedValueOnce([
      { id: 'cala-id', lastSyncedAt: null },
      { id: 'calb-retry-id', lastSyncedAt: null },
    ]);
    // Poll GET: return CalB (and CalA) as synced
    (api.get as unknown as MockInstance).mockResolvedValueOnce([
      { id: 'cala-id', lastSyncedAt: '2026-01-01T00:00:01Z' },
      { id: 'calb-retry-id', lastSyncedAt: '2026-01-01T00:00:01Z' },
    ]);

    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // Component enters syncing → first poll tick fires → sees CalB synced → celebrating
    const viewBtn = await screen.findByTestId('view-mappings-cta', {}, { timeout: 3000 });
    await userEvent.click(viewBtn);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/mappings');
    });

    // api.post: 2 initial (CalA + CalB) + 1 CalB retry + 1 /sync/trigger = 4 total
    // CalA must NOT be called a second time
    const allCalls = ((api.post as unknown as MockInstance).mock.calls as unknown as string[][]).map(c => c[0]);
    const syncMappingCalls = allCalls.filter(path => path === '/sync-mappings');
    // Initial: 2 calls. Retry: 1 call (CalB only). Total = 3.
    expect(syncMappingCalls.length).toBe(3);
    expect(callCountAfterFirstSubmit).toBe(2); // 2 from initial submit (no /sync/trigger on partial failure)
  });

  it('"Continue with successful" triggers /sync/trigger, navigates to /mappings, and clears localStorage', async () => {
    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    renderPartialPage();
    await submitAndWaitForPartialFailure();

    await waitFor(() => {
      expect(screen.getByText('setup.confirm.continue_with_successful')).toBeInTheDocument();
    });

    (api.post as unknown as MockInstance).mockResolvedValueOnce({}); // /sync/trigger

    const continueBtn = screen.getByText('setup.confirm.continue_with_successful').closest('button');
    expect(continueBtn).not.toBeNull();
    await userEvent.click(continueBtn!);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/mappings');
    });

    // /sync/trigger should have been called
    const allCalls = ((api.post as unknown as MockInstance).mock.calls as unknown as string[][]).map(c => c[0]);
    expect(allCalls).toContain('/sync/trigger');

    // localStorage setup keys should be cleared
    expect(localStorage.getItem('setup_sources')).toBeNull();
    expect(localStorage.getItem('setup_destination')).toBeNull();
    expect(localStorage.getItem('setup_pending_mappings')).toBeNull();
  });

  it('full success → syncing → celebration → navigate: no retry shown, View button leads to /mappings', async () => {
    localStorage.setItem('setup_pending_mappings', twoMappings);
    renderPage(SetupConfirmPage);

    // GET /accounts, then GET /sync-mappings baseline, then poll tick (both synced)
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValueOnce([ // baseline GET
        { id: 'id-a', lastSyncedAt: null },
        { id: 'id-b', lastSyncedAt: null },
      ])
      .mockResolvedValueOnce([ // poll tick
        { id: 'id-a', lastSyncedAt: '2026-01-01T00:00:01Z' },
        { id: 'id-b', lastSyncedAt: '2026-01-01T00:00:01Z' },
      ]);
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'id-a' }) // CalA
      .mockResolvedValueOnce({ id: 'id-b' }) // CalB
      .mockResolvedValueOnce({}); // /sync/trigger

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });

    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // Component enters syncing → poll tick → all synced → celebrating
    const viewBtn = await screen.findByTestId('view-mappings-cta', {}, { timeout: 3000 });
    await userEvent.click(viewBtn);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/mappings');
    });

    // "Continue with successful" should NOT appear on full success
    expect(screen.queryByText('setup.confirm.continue_with_successful')).not.toBeInTheDocument();
  });

  it('all-failed state: primary CTA shows retry label, no "Continue" action', async () => {
    localStorage.setItem('setup_pending_mappings', twoMappings);
    renderPage(SetupConfirmPage);

    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    (api.post as unknown as MockInstance)
      .mockRejectedValueOnce(new Error('fail A'))
      .mockRejectedValueOnce(new Error('fail B'));

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });

    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    await waitFor(() => {
      // Primary CTA should show the common retry label (all-failed path uses common.retry)
      expect(screen.getByTestId('confirm-primary-cta').textContent).toMatch(/common\.retry/);
    });

    expect(screen.queryByText('setup.confirm.continue_with_successful')).not.toBeInTheDocument();
  });

  it('all-failed → retry → success: re-POSTs all mappings and navigates to /mappings', async () => {
    localStorage.setItem('setup_pending_mappings', twoMappings);
    renderPage(SetupConfirmPage);

    // First submit: both fail
    (api.get as unknown as MockInstance).mockResolvedValueOnce([]);
    (api.post as unknown as MockInstance)
      .mockRejectedValueOnce(new Error('fail A'))
      .mockRejectedValueOnce(new Error('fail B'));

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // Wait for all-failed state
    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta').textContent).toMatch(/common\.retry/);
    });

    // Retry: both succeed; baseline GET then poll GET returns both as synced
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'retry-a' }) // CalA retry
      .mockResolvedValueOnce({ id: 'retry-b' }) // CalB retry
      .mockResolvedValueOnce({}); // /sync/trigger
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([ // baseline GET
        { id: 'retry-a', lastSyncedAt: null },
        { id: 'retry-b', lastSyncedAt: null },
      ])
      .mockResolvedValueOnce([ // poll tick
        { id: 'retry-a', lastSyncedAt: '2026-01-01T00:00:01Z' },
        { id: 'retry-b', lastSyncedAt: '2026-01-01T00:00:01Z' },
      ]);

    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // Component enters syncing → poll tick → all synced → celebrating
    const viewBtn = await screen.findByTestId('view-mappings-cta', {}, { timeout: 3000 });
    await userEvent.click(viewBtn);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/mappings');
    });

    // Both CalA and CalB must have been re-POSTed on retry (none were successful before)
    const allCalls = ((api.post as unknown as MockInstance).mock.calls as unknown as string[][]).map(c => c[0]);
    const syncMappingCalls = allCalls.filter(path => path === '/sync-mappings');
    // Initial: 2 (both fail). Retry: 2 (both re-submitted). Total = 4.
    expect(syncMappingCalls.length).toBe(4);
  });
});

// -------------------------------------------------------------------
// SetupConfirmPage — first-sync moment (syncing / celebration)
// -------------------------------------------------------------------
describe('SetupConfirmPage — first-sync moment', () => {
  const singleMapping = JSON.stringify([
    {
      sourceCalendarId: 'src-1',
      destinationCalendarId: 'dst-1',
      sourceName: 'Personal',
      destinationName: 'Work',
      sourceEmail: 'me@gmail.com',
      destinationEmail: 'me@work.com',
      sourceProvider: 'google',
      destinationProvider: 'google',
    },
  ]);

  beforeEach(() => {
    localStorage.setItem('setup_pending_mappings', singleMapping);
    (api.get as unknown as MockInstance).mockReset();
    (api.get as unknown as MockInstance).mockResolvedValue([]);
    (api.post as unknown as MockInstance).mockReset();
    (api.post as unknown as MockInstance).mockResolvedValue({});
  });

  afterEach(() => {
    localStorage.clear();
    mockNavigate.mockClear();
  });

  it('full success → enters syncing phase → all-synced → celebration shows count + View button', async () => {
    // accounts GET, baseline GET, then poll GET returns mapping as synced
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValueOnce([{ id: 'map-1', lastSyncedAt: null }]) // baseline GET
      .mockResolvedValueOnce([ // poll
        { id: 'map-1', lastSyncedAt: '2026-01-01T00:00:01Z' },
      ]);
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'map-1' }) // create mapping
      .mockResolvedValueOnce({}); // /sync/trigger

    renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // After the POST succeeds + poll tick resolves, component reaches celebrating phase
    const viewBtn = await screen.findByTestId('view-mappings-cta', {}, { timeout: 3000 });
    expect(viewBtn).toBeInTheDocument();

    // Success summary shows mapping + calendar counts
    expect(screen.getByTestId('success-summary')).toBeInTheDocument();

    await userEvent.click(viewBtn);
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/mappings');
    });
    expect(localStorage.getItem('setup_pending_mappings')).toBeNull();
  });

  it('timeout variant: when no mapping freshens within cap, celebrates with timeout', async () => {
    // Mock Date.now so that any consecutive pair of calls differs by >= SYNC_CAP_MS.
    // This ensures tick()'s elapsed check is always >= cap, regardless of how many
    // times React / userEvent / the component calls Date.now() before startPolling.
    let mockTime = 0;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      mockTime += 51_000;
      return mockTime;
    });

    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValue([{ id: 'map-1', lastSyncedAt: null }]); // poll ticks
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'map-1' }) // create mapping
      .mockResolvedValueOnce({}); // /sync/trigger

    renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // First tick fires synchronously in startPolling; it sees elapsed >= cap.
    // The .then() callback sets phase='celebrating'. Wait for it.
    await waitFor(() => {
      expect(screen.getByTestId('timeout-body')).toBeInTheDocument();
    }, { timeout: 3000 });
    expect(screen.getByTestId('view-mappings-cta')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('view-mappings-cta'));
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/mappings');
    });

    dateNowSpy.mockRestore();
  });

  it('unmounting during syncing clears the interval and no further GET calls occur', async () => {
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValue([{ id: 'map-1', lastSyncedAt: null }]); // baseline + poll never syncs
    (api.post as unknown as MockInstance).mockResolvedValueOnce({ id: 'map-1' });

    const { unmount } = renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // Component enters syncing phase after POSTs succeed
    await waitFor(() => {
      expect(screen.getByText('setup.first_sync.syncing_title')).toBeInTheDocument();
    });

    // Record call count at unmount time
    const getCallsBefore = (api.get as unknown as MockInstance).mock.calls.length;

    // Unmount — interval must be cleared, no more GET calls should fire
    unmount();

    // Advance real time to give any leaked interval a chance to fire
    await new Promise(resolve => setTimeout(resolve, 100));

    const getCallsAfter = (api.get as unknown as MockInstance).mock.calls.length;
    expect(getCallsAfter).toBe(getCallsBefore);
  });

  // Test 5: false-positive guard — a tracked mapping whose lastSyncedAt equals its baseline stays UNSYNCED
  it('baseline-change check: mapping with lastSyncedAt equal to baseline stays unsynced', async () => {
    const PRE_EXISTING_TS = '2025-12-31T00:00:00Z';

    // The baseline GET returns a mapping that already has lastSyncedAt set
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValueOnce([{ id: 'map-1', lastSyncedAt: PRE_EXISTING_TS }]) // baseline GET
      .mockResolvedValueOnce([{ id: 'map-1', lastSyncedAt: PRE_EXISTING_TS }]); // poll tick — unchanged
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'map-1' }) // create mapping
      .mockResolvedValueOnce({}); // /sync/trigger

    renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    // Component enters syncing phase
    await waitFor(() => {
      expect(screen.getByText('setup.first_sync.syncing_title')).toBeInTheDocument();
    });

    // After the poll tick the mapping's lastSyncedAt is still PRE_EXISTING_TS (unchanged),
    // so it must NOT flip to synced → celebration must NOT appear
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(screen.queryByTestId('view-mappings-cta')).not.toBeInTheDocument();
    expect(screen.getByText('setup.first_sync.syncing_title')).toBeInTheDocument();
  });

  // Test 8a/b: syncing card a11y attributes + focus management
  it('syncing card has role="status" and aria-busy="true"', async () => {
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValue([{ id: 'map-1', lastSyncedAt: null }]); // baseline + poll
    (api.post as unknown as MockInstance).mockResolvedValueOnce({ id: 'map-1' });

    const { container } = renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    await waitFor(() => {
      expect(screen.getByText('setup.first_sync.syncing_title')).toBeInTheDocument();
    });

    const card = container.querySelector('[role="status"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('aria-busy')).toBe('true');
  });

  it('focus moves to syncing heading on entering syncing phase', async () => {
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValue([{ id: 'map-1', lastSyncedAt: null }]); // baseline + poll
    (api.post as unknown as MockInstance).mockResolvedValueOnce({ id: 'map-1' });

    renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    await waitFor(() => {
      expect(screen.getByText('setup.first_sync.syncing_title')).toBeInTheDocument();
    });

    // The heading with tabIndex={-1} should have received focus
    const heading = screen.getByText('setup.first_sync.syncing_title');
    expect(document.activeElement).toBe(heading);
  });

  it('focus moves to View button on entering celebrating phase', async () => {
    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValueOnce([{ id: 'map-1', lastSyncedAt: null }]) // baseline GET
      .mockResolvedValueOnce([{ id: 'map-1', lastSyncedAt: '2026-01-01T00:00:01Z' }]); // poll
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'map-1' })
      .mockResolvedValueOnce({});

    renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    const viewBtn = await screen.findByTestId('view-mappings-cta', {}, { timeout: 3000 });
    expect(document.activeElement).toBe(viewBtn);
  });

  it('timeout path clears setup localStorage (symmetry with success)', async () => {
    localStorage.setItem('setup_sources', 'src-data');
    localStorage.setItem('setup_destination', 'dst-data');

    let mockTime = 0;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      mockTime += 51_000;
      return mockTime;
    });

    (api.get as unknown as MockInstance)
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValue([{ id: 'map-1', lastSyncedAt: null }]); // baseline + (no poll needed — cap fires)
    (api.post as unknown as MockInstance)
      .mockResolvedValueOnce({ id: 'map-1' }) // create mapping
      .mockResolvedValueOnce({}); // /sync/trigger

    renderPage(SetupConfirmPage);

    await waitFor(() => {
      expect(screen.getByTestId('confirm-primary-cta')).not.toBeDisabled();
    });
    await userEvent.click(screen.getByTestId('confirm-primary-cta'));

    await waitFor(() => {
      expect(screen.getByTestId('timeout-body')).toBeInTheDocument();
    }, { timeout: 3000 });

    await userEvent.click(screen.getByTestId('view-mappings-cta'));
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/mappings');
    });

    expect(localStorage.getItem('setup_sources')).toBeNull();
    expect(localStorage.getItem('setup_destination')).toBeNull();
    expect(localStorage.getItem('setup_pending_mappings')).toBeNull();

    dateNowSpy.mockRestore();
  });
});

// -------------------------------------------------------------------
// Stepper: active step shows accent styling
// -------------------------------------------------------------------
describe('Stepper step indicator', () => {
  it('Step 1 active: current dot has accent border', () => {
    const { container } = renderPage(SetupAccountsPage);
    const nav = container.querySelector('nav');
    const currentDot = nav?.querySelector('[aria-current="step"]');
    expect(currentDot).not.toBeNull();
    expect(currentDot?.className).toContain('border-accent');
  });

  it('Step 2 active: stepper shows step 2 as current', () => {
    const { container } = renderPage(SetupCalendarsPage);
    const steps = container.querySelectorAll('[aria-current="step"]');
    expect(steps.length).toBe(1);
  });

  it('Step 1 completed in step 2: first dot has check icon', () => {
    const { container } = renderPage(SetupCalendarsPage);
    // The stepper for step 2 should show step 1 as complete (has a check)
    const nav = container.querySelector('nav');
    const checks = nav?.querySelectorAll('svg');
    // At least one check for completed step
    expect((checks?.length ?? 0)).toBeGreaterThan(0);
  });

  it('Mobile: stepper shows "step_of" text below sm breakpoint', () => {
    const { container } = renderPage(SetupAccountsPage);
    // sm:hidden element with "Step N of N" text
    const mobileText = container.querySelector('.sm\\:hidden');
    expect(mobileText).not.toBeNull();
    expect(mobileText?.textContent).toContain('setup.stepper.step_of');
  });
});

// -------------------------------------------------------------------
// SetupCalendarsPage — M.20 reauth (new)
// -------------------------------------------------------------------
describe('SetupCalendarsPage — M.20 reauth alert', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('shows reauth alert and healthy calendars when GET /calendars returns reauthAccounts', async () => {
    const healthyCal = {
      id: 'healthy-1', accountId: 'a1', externalId: 'ext-h1',
      name: 'HealthyCal', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    (api.get as unknown as MockInstance).mockResolvedValueOnce({
      calendars: [healthyCal],
      reauthAccounts: [{ id: 'acc-2', provider: 'microsoft' }],
    });
    renderPage(SetupCalendarsPage);
    await waitFor(() =>
      expect(screen.getByTestId('calendars-reauth-alert')).toBeInTheDocument(),
    );
    expect(screen.getAllByText('HealthyCal').length).toBeGreaterThan(0);
  });

  it('does not show reauth alert when GET /calendars returns empty reauthAccounts', async () => {
    (api.get as unknown as MockInstance).mockResolvedValueOnce({ calendars: [], reauthAccounts: [] });
    renderPage(SetupCalendarsPage);
    await waitFor(() => {
      // Wait for loading to finish (source heading should be visible)
      expect(screen.getByText('setup.calendars.source_heading')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('calendars-reauth-alert')).not.toBeInTheDocument();
  });

  it('shows reauth alert with no crash when all accounts need reauth (empty calendars list)', async () => {
    (api.get as unknown as MockInstance).mockResolvedValueOnce({
      calendars: [],
      reauthAccounts: [
        { id: 'acc-1', provider: 'google' },
        { id: 'acc-2', provider: 'microsoft' },
      ],
    });
    renderPage(SetupCalendarsPage);
    await waitFor(() =>
      expect(screen.getByTestId('calendars-reauth-alert')).toBeInTheDocument(),
    );
  });
});

// -------------------------------------------------------------------
// SetupWizardMappingsPage — M.15 name input + M.7 single-account hint (new)
// -------------------------------------------------------------------
describe('SetupWizardMappingsPage — M.15 name input + M.7 single-account hint', () => {
  afterEach(() => {
    localStorage.clear();
  });

  function setupWithMappings(sameAccount = false): void {
    const srcCal = {
      id: 'src-1', accountId: 'a1', externalId: 'ext-src-1',
      name: 'PersonalCal', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: 'me@gmail.com',
    };
    const destCal = {
      id: 'dst-1', accountId: sameAccount ? 'a1' : 'a2', externalId: 'ext-dst-1',
      name: 'WorkCal', accessRole: 'owner', isWritable: true, calendarKind: null,
      provider: 'google', accountEmail: sameAccount ? 'me@gmail.com' : 'me@work.com',
    };
    localStorage.setItem('setup_sources', JSON.stringify(['src-1']));
    localStorage.setItem('setup_destination', 'dst-1');
    (api.get as unknown as MockInstance).mockResolvedValueOnce([srcCal, destCal]);
  }

  it('renders a name input for each pending mapping', async () => {
    setupWithMappings();
    renderPage(SetupWizardMappingsPage);
    await waitFor(() => expect(screen.getByTestId('mapping-name-input-0')).toBeInTheDocument());
  });

  it('name input has maxLength=100', async () => {
    setupWithMappings();
    renderPage(SetupWizardMappingsPage);
    const input = await screen.findByTestId('mapping-name-input-0');
    expect(input).toHaveAttribute('maxlength', '100');
  });

  it('name is stored in localStorage when Next is clicked', async () => {
    setupWithMappings();
    renderPage(SetupWizardMappingsPage);
    const input = await screen.findByTestId('mapping-name-input-0');
    await userEvent.type(input, 'My Sync');
    const nextBtn = screen.getByRole('button', { name: /common\.next/i });
    await userEvent.click(nextBtn);
    const stored = JSON.parse(localStorage.getItem('setup_pending_mappings') ?? '[]') as Array<{ name?: string }>;
    expect(stored[0]?.name).toBe('My Sync');
  });

  it('undefined name is not stored when name input is left empty', async () => {
    setupWithMappings();
    renderPage(SetupWizardMappingsPage);
    await screen.findByTestId('mapping-name-input-0');
    const nextBtn = screen.getByRole('button', { name: /common\.next/i });
    await userEvent.click(nextBtn);
    const stored = JSON.parse(localStorage.getItem('setup_pending_mappings') ?? '[]') as Array<{ name?: string }>;
    expect(stored[0]?.name).toBeUndefined();
  });

  it('shows single-account hint when all calendars are from one account', async () => {
    setupWithMappings(true); // sameAccount = true
    renderPage(SetupWizardMappingsPage);
    await waitFor(() => expect(screen.getByTestId('single-account-hint')).toBeInTheDocument());
  });

  it('does not show single-account hint with two different accounts', async () => {
    setupWithMappings(false);
    renderPage(SetupWizardMappingsPage);
    await waitFor(() => expect(screen.getByText('PersonalCal')).toBeInTheDocument());
    expect(screen.queryByTestId('single-account-hint')).not.toBeInTheDocument();
  });
});
