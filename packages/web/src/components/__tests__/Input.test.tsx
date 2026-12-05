// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' },
  }),
}));

// Must import after mocks
import { Input } from '../ui/input.js';

afterEach(() => {
  cleanup();
});

describe('Input — password toggle', () => {
  it('toggle button is in tab order (not tabIndex=-1)', () => {
    render(<Input type="password" />);
    const toggleBtn = screen.getByRole('button', { name: /input\.show_password/i });
    expect(toggleBtn).not.toHaveAttribute('tabindex', '-1');
  });

  it('toggle button has an accessible name', () => {
    render(<Input type="password" />);
    const toggleBtn = screen.getByRole('button', { name: /input\.show_password/i });
    expect(toggleBtn).toBeInTheDocument();
  });

  it('input starts as type="password"', () => {
    render(<Input type="password" />);
    const input = document.querySelector('input');
    expect(input).toHaveAttribute('type', 'password');
  });

  it('clicking the toggle reveals the password (type switches to text)', async () => {
    const user = userEvent.setup();
    render(<Input type="password" />);
    const input = document.querySelector('input')!;
    expect(input).toHaveAttribute('type', 'password');
    const toggleBtn = screen.getByRole('button', { name: /input\.show_password/i });
    await user.click(toggleBtn);
    expect(input).toHaveAttribute('type', 'text');
  });

  it('clicking the toggle again hides the password (type switches back)', async () => {
    const user = userEvent.setup();
    render(<Input type="password" />);
    const input = document.querySelector('input')!;
    const toggleBtn = screen.getByRole('button', { name: /input\.show_password/i });
    await user.click(toggleBtn);
    expect(input).toHaveAttribute('type', 'text');
    const hideBtn = screen.getByRole('button', { name: /input\.hide_password/i });
    await user.click(hideBtn);
    expect(input).toHaveAttribute('type', 'password');
  });

  it('toggle button has a minimum 24px hit area via h-7 w-7 classes', () => {
    render(<Input type="password" />);
    const toggleBtn = screen.getByRole('button', { name: /input\.show_password/i });
    // h-7 = 28px, w-7 = 28px — both exceed the 24px WCAG 2.5.8 minimum
    expect(toggleBtn.className).toMatch(/\bh-7\b/);
    expect(toggleBtn.className).toMatch(/\bw-7\b/);
  });
});
