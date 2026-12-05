// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCALE_STORAGE_KEY } from '../../i18n/config.js';
import { LocaleSelector } from '../LocaleSelector.js';

const mockChangeLanguage = vi.fn().mockResolvedValue(undefined);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const map: Record<string, string> = {
        'locale_selector.nav_aria': 'Language',
      };
      return map[key] ?? key;
    },
    i18n: {
      changeLanguage: mockChangeLanguage,
      language: 'en-US',
    },
  }),
}));

describe('LocaleSelector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.documentElement.lang = '';

    // Radix UI Select uses pointer capture and scroll APIs that JSDOM does not implement.
    // Polyfill them so tests can open the dropdown without crashing.
    window.HTMLElement.prototype.hasPointerCapture = () => false;
    window.HTMLElement.prototype.setPointerCapture = () => undefined;
    window.HTMLElement.prototype.releasePointerCapture = () => undefined;
    window.HTMLElement.prototype.scrollIntoView = () => undefined;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('renders a nav with aria-label from t(locale_selector.nav_aria)', () => {
    render(<LocaleSelector />);

    expect(screen.getByRole('navigation', { name: 'Language' })).toBeInTheDocument();
  });

  it('renders trigger with Globe icon and current locale endonym', () => {
    render(<LocaleSelector />);

    // The trigger button should show the current locale name
    const trigger = screen.getByRole('combobox');
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveTextContent('English');

    // Globe icon should be present (lucide renders an svg)
    const nav = screen.getByRole('navigation', { name: 'Language' });
    const svg = nav.querySelector('svg');
    expect(svg).toBeInTheDocument();
  });

  it('trigger has aria-label from t(locale_selector.nav_aria)', () => {
    render(<LocaleSelector />);

    const trigger = screen.getByRole('combobox');
    expect(trigger).toHaveAttribute('aria-label', 'Language');
  });

  it('trigger has text-xs and design-token text-secondary styling', () => {
    render(<LocaleSelector />);

    const trigger = screen.getByRole('combobox');
    expect(trigger.className).toContain('text-xs');
    expect(trigger.className).toContain('text-secondary');
  });

  it('opening the dropdown shows all locale endonyms', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'English' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Português' })).toBeInTheDocument();
    });
  });

  it('selecting a different locale calls i18n.changeLanguage with the correct locale code', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Português' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('option', { name: 'Português' }));

    expect(mockChangeLanguage).toHaveBeenCalledWith('pt-BR');
  });

  it('selecting a different locale writes calcloak_locale to localStorage', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Português' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('option', { name: 'Português' }));

    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('pt-BR');
  });

  it('selecting a different locale updates document.documentElement.lang', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Português' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('option', { name: 'Português' }));

    expect(document.documentElement.lang).toBe('pt-BR');
  });

  it('active locale item has a checkmark indicator', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      const englishOption = screen.getByRole('option', { name: 'English' });
      expect(englishOption).toHaveAttribute('data-state', 'checked');
    });
  });

  it('inactive locale item does not have checked state', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      const portuguesOption = screen.getByRole('option', { name: 'Português' });
      expect(portuguesOption).toHaveAttribute('data-state', 'unchecked');
    });
  });

  it('SelectItem for pt-BR has lang="pt-BR" on the DOM element', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      const portuguesOption = screen.getByRole('option', { name: 'Português' });
      expect(portuguesOption).toHaveAttribute('lang', 'pt-BR');
    });
  });

  it('SelectItem for en-US has lang="en-US" on the DOM element', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector />);

    await user.click(screen.getByRole('combobox'));

    await waitFor(() => {
      const englishOption = screen.getByRole('option', { name: 'English' });
      expect(englishOption).toHaveAttribute('lang', 'en-US');
    });
  });
});

describe('LocaleSelector iconOnly', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.documentElement.lang = '';
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('DropdownMenuItem for pt-BR has lang="pt-BR" on the DOM element', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector iconOnly />);

    await user.click(screen.getByRole('button', { name: 'Language' }));

    await waitFor(() => {
      const portuguesItem = screen.getByRole('menuitem', { name: 'Português' });
      expect(portuguesItem).toHaveAttribute('lang', 'pt-BR');
    });
  });

  it('DropdownMenuItem for en-US has lang="en-US" on the DOM element', async () => {
    const user = userEvent.setup();
    render(<LocaleSelector iconOnly />);

    await user.click(screen.getByRole('button', { name: 'Language' }));

    await waitFor(() => {
      const englishItem = screen.getByRole('menuitem', { name: 'English' });
      expect(englishItem).toHaveAttribute('lang', 'en-US');
    });
  });
});
