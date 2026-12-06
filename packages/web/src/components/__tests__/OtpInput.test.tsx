// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params !== undefined) {
        return Object.entries(params).reduce<string>(
          (s, [k, v]) => s.replace(`{{${k}}}`, String(v)),
          key,
        );
      }
      return key;
    },
  }),
}));

import { OtpInput } from '../OtpInput.js';

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
});

function Wrapper({ onComplete }: { onComplete: (c: string) => void }): React.ReactElement {
  const [digits, setDigits] = useState<string[]>(Array(6).fill(''));
  return (
    <OtpInput
      value={digits}
      onChange={setDigits}
      onComplete={onComplete}
    />
  );
}

function getCell(n: number): HTMLInputElement {
  const cells = screen.getAllByRole('textbox');
  return cells[n - 1] as HTMLInputElement;
}

describe('OtpInput — auto-advance', () => {
  it('moves focus to next cell after typing a digit', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    const cell2 = getCell(2);
    cell1.focus();
    fireEvent.change(cell1, { target: { value: '3' } });
    expect(document.activeElement).toBe(cell2);
  });

  it('does not advance focus beyond the last cell', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell6 = getCell(6);
    cell6.focus();
    fireEvent.change(cell6, { target: { value: '9' } });
    expect(document.activeElement).toBe(cell6);
  });
});

describe('OtpInput — backspace navigation', () => {
  it('clears a filled cell on Backspace without moving focus', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    fireEvent.change(cell1, { target: { value: '5' } });
    expect(cell1.value).toBe('5');
    fireEvent.keyDown(cell1, { key: 'Backspace' });
    expect(cell1.value).toBe('');
  });

  it('moves focus to previous cell on Backspace in an empty cell', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    const cell2 = getCell(2);
    // Fill cell 1, advance to cell 2
    fireEvent.change(cell1, { target: { value: '5' } });
    cell2.focus();
    expect(document.activeElement).toBe(cell2);
    // cell2 is empty — backspace should go to cell1
    fireEvent.keyDown(cell2, { key: 'Backspace' });
    expect(document.activeElement).toBe(cell1);
  });
});

describe('OtpInput — arrow key navigation', () => {
  it('moves focus left with ArrowLeft', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    const cell2 = getCell(2);
    cell2.focus();
    fireEvent.keyDown(cell2, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(cell1);
  });

  it('moves focus right with ArrowRight', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    const cell2 = getCell(2);
    cell1.focus();
    fireEvent.keyDown(cell1, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(cell2);
  });
});

describe('OtpInput — paste-distribute', () => {
  it('distributes a 6-digit paste across all cells', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    fireEvent.paste(cell1, {
      clipboardData: { getData: () => '123456' },
    });
    // All 6 cells should be filled
    for (let i = 1; i <= 6; i++) {
      expect(getCell(i).value).toBe(String(i));
    }
  });

  it('strips non-digits from pasted value', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    fireEvent.paste(cell1, {
      clipboardData: { getData: () => 'ab1c2d3456' },
    });
    // Should result in "123456"
    for (let i = 1; i <= 6; i++) {
      expect(getCell(i).value).toBe(String(i));
    }
  });
});

describe('OtpInput — auto-submit on completion', () => {
  it('calls onComplete after all 6 digits are entered via paste (real timer)', async () => {
    // Use real timers — the auto-submit fires after a 120ms tick.
    // waitFor polls until the assertion passes (up to 1000ms default).
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const cell1 = getCell(1);
    fireEvent.paste(cell1, {
      clipboardData: { getData: () => '654321' },
    });
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith('654321');
    }, { timeout: 500 });
  });
});

describe('OtpInput — submit button', () => {
  it('submit button is disabled when not all cells are filled', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    const btn = screen.getByRole('button', { name: 'auth.otp.submit' });
    expect(btn).toBeDisabled();
  });

  it('submit button calls onComplete with joined code when clicked', () => {
    const onComplete = vi.fn();
    render(<Wrapper onComplete={onComplete} />);
    // Fill all cells via paste
    fireEvent.paste(getCell(1), {
      clipboardData: { getData: () => '111111' },
    });
    // Click submit immediately (no timer needed for button click)
    const btn = screen.getByRole('button', { name: 'auth.otp.submit' });
    fireEvent.click(btn);
    expect(onComplete).toHaveBeenCalledWith('111111');
  });
});
