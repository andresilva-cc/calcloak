// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCALE_STORAGE_KEY } from '../../i18n/config.js';
import { useBrowserLocale } from '../useBrowserLocale.js';

const mockChangeLanguage = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('i18next', () => ({
  default: {
    changeLanguage: mockChangeLanguage,
    language: 'en-US',
  },
}));

describe('useBrowserLocale', () => {
  let originalNavigatorLanguage: string;

  beforeEach(() => {
    originalNavigatorLanguage = navigator.language;
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'language', {
      value: originalNavigatorLanguage,
      configurable: true,
    });
    localStorage.clear();
  });

  it('uses stored locale from localStorage when valid SupportedLocale', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    Object.defineProperty(navigator, 'language', {
      value: 'en-US',
      configurable: true,
    });

    renderHook(() => useBrowserLocale());

    await vi.waitFor(() => {
      expect(mockChangeLanguage).toHaveBeenCalledWith('pt-BR');
      expect(mockChangeLanguage).not.toHaveBeenCalledWith('en-US');
    });
  });

  it('falls through to browser detection when localStorage is empty', async () => {
    Object.defineProperty(navigator, 'language', {
      value: 'pt-BR',
      configurable: true,
    });

    renderHook(() => useBrowserLocale());

    await vi.waitFor(() => {
      expect(mockChangeLanguage).toHaveBeenCalledWith('pt-BR');
    });
  });

  it('falls through to browser detection when localStorage has unrecognised locale', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'fr-FR');
    Object.defineProperty(navigator, 'language', {
      value: 'en-US',
      configurable: true,
    });

    renderHook(() => useBrowserLocale());

    await vi.waitFor(() => {
      expect(mockChangeLanguage).toHaveBeenCalledWith('en-US');
      expect(mockChangeLanguage).not.toHaveBeenCalledWith('fr-FR');
    });
  });

  it('falls through to browser detection when localStorage.getItem throws', async () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage access denied');
    });

    Object.defineProperty(navigator, 'language', {
      value: 'en-US',
      configurable: true,
    });

    renderHook(() => useBrowserLocale());

    await vi.waitFor(() => {
      expect(mockChangeLanguage).toHaveBeenCalledWith('en-US');
    });

    spy.mockRestore();
  });
});
