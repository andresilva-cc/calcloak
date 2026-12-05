// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ToastT } from 'sonner';

const { mockUseSonner } = vi.hoisted(() => ({
  mockUseSonner: vi.fn<() => { toasts: ToastT[] }>(),
}));

vi.mock('sonner', () => ({
  useSonner: mockUseSonner,
  Toaster: () => null,
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

import { ToastAnnouncer } from '../ToastAnnouncer.js';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('ToastAnnouncer — assertive live region', () => {
  it('renders an assertive live region', () => {
    mockUseSonner.mockReturnValue({ toasts: [] });
    render(<ToastAnnouncer />);
    const region = screen.getByRole('alert');
    expect(region).toHaveAttribute('aria-live', 'assertive');
    expect(region).toHaveAttribute('aria-atomic', 'true');
  });

  it('announces error toast message in the assertive region', () => {
    vi.useFakeTimers();
    mockUseSonner.mockReturnValue({
      toasts: [{ id: 'e1', type: 'error', title: 'Something went wrong' }],
    });
    render(<ToastAnnouncer />);
    // Flush effects synchronously — error message must be present immediately (before any timer)
    act(() => {});
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong');
  });

  it('does NOT put success toast message in assertive region — checked at t=0 before any timer fires', () => {
    vi.useFakeTimers();
    mockUseSonner.mockReturnValue({
      toasts: [{ id: 's1', type: 'success', title: 'Profile saved.' }],
    });
    render(<ToastAnnouncer />);
    // Flush effects but do NOT advance timers — assertive region must be empty immediately
    act(() => {});
    expect(screen.getByRole('alert')).toHaveTextContent('');
    // Also empty after timers advance (stays empty, no delayed population)
    act(() => {
      vi.runAllTimers();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('');
  });

  it('does NOT put info toast message in assertive region — checked at t=0 before any timer fires', () => {
    vi.useFakeTimers();
    mockUseSonner.mockReturnValue({
      toasts: [{ id: 'i1', type: 'info', title: 'FYI message' }],
    });
    render(<ToastAnnouncer />);
    // Flush effects but do NOT advance timers — assertive region must be empty immediately
    act(() => {});
    expect(screen.getByRole('alert')).toHaveTextContent('');
    // Also empty after timers advance (stays empty, no delayed population)
    act(() => {
      vi.runAllTimers();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('');
  });

  it('re-announces a toast reusing the same id after it was dismissed', () => {
    vi.useFakeTimers();
    // Step 1: error toast appears
    mockUseSonner.mockReturnValue({
      toasts: [{ id: 'reused', type: 'error', title: 'First appearance' }],
    });
    const { rerender } = render(<ToastAnnouncer />);
    act(() => {});
    expect(screen.getByRole('alert')).toHaveTextContent('First appearance');

    // Step 2: toast is dismissed (removed from active list) — id should be pruned
    mockUseSonner.mockReturnValue({ toasts: [] });
    rerender(<ToastAnnouncer />);
    act(() => {
      vi.runAllTimers();
    });

    // Step 3: a new toast with the same id appears — must re-announce
    mockUseSonner.mockReturnValue({
      toasts: [{ id: 'reused', type: 'error', title: 'Second appearance' }],
    });
    rerender(<ToastAnnouncer />);
    act(() => {});
    expect(screen.getByRole('alert')).toHaveTextContent('Second appearance');
  });

  it('does NOT re-announce a still-active toast on unrelated re-renders', () => {
    vi.useFakeTimers();
    mockUseSonner.mockReturnValue({
      toasts: [{ id: 'stable', type: 'error', title: 'Persistent error' }],
    });
    const { rerender } = render(<ToastAnnouncer />);
    act(() => {});
    expect(screen.getByRole('alert')).toHaveTextContent('Persistent error');

    // Advance timer so the text clears after announcement
    act(() => {
      vi.runAllTimers();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('');

    // Same toast still active — rerender must NOT re-announce
    rerender(<ToastAnnouncer />);
    act(() => {});
    expect(screen.getByRole('alert')).toHaveTextContent('');
  });
});
