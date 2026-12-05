// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { mockApiPost, mockRefetchMe } = vi.hoisted(() => ({
  mockApiPost: vi.fn(),
  mockRefetchMe: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('../../api.js', () => ({
  api: { post: mockApiPost },
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    constructor(message: string, status: number, code?: string) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
    }
  },
}));

// AuthContext mock — allows per-test isPending override
let _isPending = true;
vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({
    isPending: _isPending,
    refetchMe: mockRefetchMe,
  }),
}));

import { InviteBanner } from '../InviteBanner.js';
import { ApiError } from '../../api.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function renderBanner(): ReturnType<typeof render> {
  return render(<InviteBanner />);
}

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  _isPending = true;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('InviteBanner — visibility', () => {
  it('renders when isPending is true', () => {
    renderBanner();
    expect(screen.getByRole('region')).toBeInTheDocument();
  });

  it('renders nothing when isPending is false', () => {
    _isPending = false;
    renderBanner();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});

describe('InviteBanner — submit', () => {
  beforeEach(() => {
    mockApiPost.mockResolvedValue(undefined);
  });

  it('submits POST /invite/redeem with the entered code', async () => {
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'abc123' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(mockApiPost).toHaveBeenCalledWith('/invite/redeem', { code: 'ABC123' });
    });
  });

  it('calls refetchMe on success', async () => {
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'GOOD' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(mockRefetchMe).toHaveBeenCalledOnce();
    });
  });

  it('shows success message on success', async () => {
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'GOOD' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(screen.getByText('invite.success')).toBeInTheDocument();
    });
  });
});

describe('InviteBanner — error handling', () => {
  it('shows generic error for generic API failure', async () => {
    mockApiPost.mockRejectedValue(new ApiError('fail', 500));
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'BAD' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(screen.getByText('invite.generic_error')).toBeInTheDocument();
    });
  });

  it('shows rate_limited message on 429', async () => {
    mockApiPost.mockRejectedValue(new ApiError('Too Many Requests', 429));
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'FLOOD' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(screen.getByText('invite.rate_limited')).toBeInTheDocument();
    });
  });

  it('shows invalid_code message on 422', async () => {
    mockApiPost.mockRejectedValue(new ApiError('Invalid', 422, 'INVALID_INVITE_CODE'));
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'WRONG' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(screen.getByText('invite.invalid_code')).toBeInTheDocument();
    });
  });

  it('shows generic error for non-ApiError', async () => {
    mockApiPost.mockRejectedValue(new Error('network down'));
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'X' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(screen.getByText('invite.generic_error')).toBeInTheDocument();
    });
  });
});

describe('InviteBanner — button disabled state', () => {
  it('submit button is disabled when code input is empty (initial state)', () => {
    renderBanner();
    expect(screen.getByRole('button', { name: /invite\.submit/i })).toBeDisabled();
  });

  it('submit button becomes enabled after typing a non-empty code', () => {
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ABC' } });
    expect(screen.getByRole('button', { name: /invite\.submit/i })).toBeEnabled();
  });
});

describe('InviteBanner — a11y attributes', () => {
  it('input has autoComplete="off"', () => {
    renderBanner();
    const input = screen.getByRole('textbox');
    expect(input).toHaveAttribute('autoComplete', 'off');
  });

  it('input has autoCorrect="off"', () => {
    renderBanner();
    const input = screen.getByRole('textbox');
    expect(input).toHaveAttribute('autoCorrect', 'off');
  });

  it('input has spellCheck={false}', () => {
    renderBanner();
    const input = screen.getByRole('textbox');
    expect(input).toHaveAttribute('spellcheck', 'false');
  });

  it('input has aria-invalid when in error state', async () => {
    mockApiPost.mockRejectedValue(new ApiError('fail', 500));
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ERR' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(screen.getByText('invite.generic_error')).toBeInTheDocument();
    });
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
  });

  it('input does NOT have aria-invalid when no error', () => {
    renderBanner();
    const input = screen.getByRole('textbox');
    expect(input).not.toHaveAttribute('aria-invalid');
  });

  it('input has aria-describedby pointing at message paragraph when message shown', async () => {
    mockApiPost.mockRejectedValue(new ApiError('fail', 500));
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ERR' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      expect(screen.getByText('invite.generic_error')).toBeInTheDocument();
    });
    const input = screen.getByRole('textbox');
    const describedBy = input.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const msgEl = document.getElementById(describedBy ?? '');
    expect(msgEl).not.toBeNull();
    expect(msgEl?.textContent).toBe('invite.generic_error');
  });

  it('input does NOT have aria-describedby when no message', () => {
    renderBanner();
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-describedby');
  });

  it('uppercase-normalize: stores uppercase value (onChange uppercases the code)', async () => {
    mockApiPost.mockResolvedValue(undefined);
    renderBanner();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'mixedcase' } });
    fireEvent.click(screen.getByRole('button', { name: /invite\.submit/i }));
    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string, { code: string }]>;
      expect(calls[0]?.[1]?.code).toBe('MIXEDCASE');
    });
  });
});
