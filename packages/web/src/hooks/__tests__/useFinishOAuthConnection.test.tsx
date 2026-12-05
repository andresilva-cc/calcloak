// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useFinishOAuthConnection } from '../useFinishOAuthConnection.js';

const mockPost = vi.hoisted(() => vi.fn());
vi.mock('../../api.js', () => ({ api: { post: mockPost } }));

const replace = vi.fn();

function wrapper(url: string) {
  return ({ children }: { children: ReactNode }) => createElement(MemoryRouter, { initialEntries: [url] }, children);
}

describe('useFinishOAuthConnection', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'location', {
      value: { ...originalLocation, href: 'https://app.example.com/accounts?pending=abc', replace },
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { value: originalLocation, configurable: true });
  });

  it('does nothing without ?pending', () => {
    const { result } = renderHook(() => useFinishOAuthConnection(), { wrapper: wrapper('/accounts') });
    expect(result.current).toBe(false);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('finishes the connection as the signed-in user and follows the returned location', async () => {
    mockPost.mockResolvedValue({ location: 'https://app.example.com/accounts?connected=google' });
    const { result } = renderHook(() => useFinishOAuthConnection(), { wrapper: wrapper('/accounts?pending=abc') });

    expect(result.current).toBe(true);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('https://app.example.com/accounts?connected=google'));
    expect(mockPost).toHaveBeenCalledWith('/accounts/connect/complete', { pending: 'abc' });
  });

  it('falls back to the generic error when finishing fails', async () => {
    mockPost.mockRejectedValue(new Error('400'));
    renderHook(() => useFinishOAuthConnection(), { wrapper: wrapper('/accounts?pending=abc') });

    await waitFor(() => expect(replace).toHaveBeenCalledWith('https://app.example.com/accounts?error=oauth_failed'));
  });
});
