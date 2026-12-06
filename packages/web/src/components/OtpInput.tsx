import type React from 'react';
import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { Alert } from './ui/alert.js';
import { Button } from './ui/button.js';
import { Spinner } from './ui/spinner.js';
import { cn } from '../lib/utils.js';

interface OtpInputProps {
  value: string[];
  onChange: (digits: string[]) => void;
  onComplete: (code: string) => void;
  disabled?: boolean;
  error?: string | null;
  locked?: boolean;
  verifying?: boolean;
  onRequestNewLink?: () => void;
}

const DIGIT_COUNT = 6;

/**
 * Segmented 6-cell OTP input.
 * - auto-advance on digit entry
 * - backspace/arrow nav
 * - paste-distribute
 * - autoComplete="one-time-code" on cell 0
 * - role="group" + per-cell aria-labels
 * - auto-submit 120ms after 6th digit
 */
export function OtpInput({
  value,
  onChange,
  onComplete,
  disabled = false,
  error = null,
  locked = false,
  verifying = false,
  onRequestNewLink,
}: OtpInputProps): React.ReactElement {
  const { t } = useTranslation();
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const submitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleSubmit = useCallback(
    (digits: string[]) => {
      if (submitTimerRef.current !== null) {
        clearTimeout(submitTimerRef.current);
      }
      if (digits.every(d => d !== '') && digits.length === DIGIT_COUNT) {
        submitTimerRef.current = setTimeout(() => {
          onComplete(digits.join(''));
        }, 120);
      }
    },
    [onComplete],
  );

  function focusCell(index: number): void {
    inputRefs.current[index]?.focus();
  }

  function handleKeyDown(index: number, e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (index > 0) focusCell(index - 1);
    }
    else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (index < DIGIT_COUNT - 1) focusCell(index + 1);
    }
    else if (e.key === 'Backspace') {
      e.preventDefault();
      const next = [...value];
      if (next[index] !== '') {
        next[index] = '';
        onChange(next);
      }
      else if (index > 0) {
        next[index - 1] = '';
        onChange(next);
        focusCell(index - 1);
      }
    }
  }

  function handleChange(index: number, e: React.ChangeEvent<HTMLInputElement>): void {
    const raw = e.target.value.replace(/\D/g, '');
    if (raw === '') return;
    const digit = raw[raw.length - 1] ?? '';
    const next = [...value];
    next[index] = digit;
    onChange(next);
    if (index < DIGIT_COUNT - 1) {
      focusCell(index + 1);
    }
    scheduleSubmit(next);
  }

  function handlePaste(e: React.ClipboardEvent<HTMLInputElement>): void {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, DIGIT_COUNT);
    if (pasted.length === 0) return;
    const next = [...value];
    for (let i = 0; i < pasted.length; i++) {
      next[i] = pasted[i] ?? '';
    }
    onChange(next);
    const lastFilled = Math.min(pasted.length - 1, DIGIT_COUNT - 1);
    focusCell(lastFilled);
    scheduleSubmit(next);
  }

  const allFilled = value.every(d => d !== '') && value.length === DIGIT_COUNT;

  return (
    <fieldset className="border-0 p-0">
      <legend className="mb-3 text-sm font-medium text-primary">
        {t('auth.otp.label')}
      </legend>

      <div
        role="group"
        aria-label={t('auth.otp.aria_group')}
        className="flex justify-center gap-2"
      >
        {Array.from({ length: DIGIT_COUNT }, (_, i) => (
          <input
            key={i}
            ref={(el) => {
              inputRefs.current[i] = el;
            }}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={1}
            value={value[i] ?? ''}
            autoComplete={i === 0 ? 'one-time-code' : 'off'}
            aria-label={t('auth.otp.cell_label', { n: i + 1 })}
            aria-describedby={error !== null ? 'otp-error' : undefined}
            disabled={disabled || verifying || locked}
            onChange={(e) => { handleChange(i, e); }}
            onKeyDown={(e) => { handleKeyDown(i, e); }}
            onPaste={handlePaste}
            className={cn(
              'h-12 w-10 min-[360px]:w-10 rounded-lg border bg-surface text-center font-mono text-lg text-primary transition-[border-color,box-shadow] duration-150',
              'focus-visible:outline-none focus-visible:border-focus-ring focus-visible:shadow-[var(--shadow-focus-accent)]',
              'disabled:cursor-not-allowed disabled:bg-canvas disabled:opacity-50',
              value[i] !== '' ? 'border-emphasis' : 'border-subtle',
              error !== null ? 'border-error focus-visible:border-error focus-visible:shadow-[var(--shadow-focus-error)]' : '',
            )}
          />
        ))}
      </div>

      {locked && (
        <Alert variant="error" className="mt-4">
          {t('auth.otp.locked')}
        </Alert>
      )}

      {!locked && error !== null && (
        <p id="otp-error" aria-live="polite" className="mt-2 text-center text-sm text-error">
          {error}
        </p>
      )}

      {locked
        ? (
            onRequestNewLink !== undefined && (
              <Button
                type="button"
                variant="primary"
                size="lg"
                className="mt-4 w-full"
                onClick={onRequestNewLink}
              >
                {t('auth.callback.request_new_link')}
              </Button>
            )
          )
        : (
            <Button
              type="button"
              variant="primary"
              size="lg"
              className="mt-4 w-full"
              disabled={!allFilled || verifying || disabled}
              onClick={() => { if (allFilled) onComplete(value.join('')); }}
            >
              {verifying
                ? (
                    <>
                      <Spinner />
                      {t('auth.otp.verifying')}
                    </>
                  )
                : t('auth.otp.submit')}
            </Button>
          )}
    </fieldset>
  );
}
