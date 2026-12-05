// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Button } from '../ui/button.js';

afterEach(() => {
  cleanup();
});

describe('Button', () => {
  it('renders a button element', () => {
    render(<Button>Click me</Button>);
    expect(screen.getByRole('button', { name: 'Click me' })).toBeInTheDocument();
  });

  it('enabled button has cursor-pointer class', () => {
    render(<Button>Click me</Button>);
    const btn = screen.getByRole('button', { name: 'Click me' });
    expect(btn.className).toContain('cursor-pointer');
  });

  it('disabled button has disabled:cursor-not-allowed class and does not have pointer-events-none', () => {
    render(<Button disabled>Disabled</Button>);
    const btn = screen.getByRole('button', { name: 'Disabled' });
    expect(btn).toBeDisabled();
    // The CVA class includes disabled:cursor-not-allowed
    expect(btn.className).toContain('disabled:cursor-not-allowed');
    // pointer-events-none must NOT be present — it would block cursor: not-allowed
    expect(btn.className).not.toContain('pointer-events-none');
  });

  it('disabled button has opacity-50 class', () => {
    render(<Button disabled>Disabled</Button>);
    const btn = screen.getByRole('button', { name: 'Disabled' });
    expect(btn.className).toContain('disabled:opacity-50');
  });
});
