/**
 * covers the DURATION-based sustained-outage escalation signal — a single blip, or an
 * instantaneous fan-out burst (one Redis reconnect forwards to every BullMQ Queue/Worker
 * 'error' listener at once), must NOT escalate; only errors occurring continuously for at
 * least the sustained-duration threshold do. Uses fake timers since the module reads
 * Date.now() directly (no setTimeout involved).
 *
 * Test timestamps are chosen so consecutive calls stay within RESET_GAP_MS of each other
 * (keeping the episode alive) while still landing exactly on the SUSTAINED_MS/COOLDOWN_MS
 * boundaries being asserted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockLoggerWarn = vi.fn();
const mockLoggerError = vi.fn();
vi.mock('../../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: mockLoggerError,
  },
}));

const mockCaptureMessage = vi.fn();
const mockSetTag = vi.fn();
vi.mock('@sentry/node', () => ({
  captureMessage: mockCaptureMessage,
  withScope: vi.fn((callback: (scope: { setTag: (key: string, value: string) => void }) => void) => {
    callback({ setTag: mockSetTag });
  }),
}));

const SUSTAINED_MS = 60_000;
const RESET_GAP_MS = 30_000;
const COOLDOWN_MS = 120_000;

describe('recordTransientNetworkError', () => {
  beforeEach(() => {
    vi.resetModules();
    mockLoggerWarn.mockClear();
    mockLoggerError.mockClear();
    mockCaptureMessage.mockClear();
    mockSetTag.mockClear();
    vi.useFakeTimers();
    vi.stubEnv('TRANSIENT_ERROR_SUSTAINED_MS', String(SUSTAINED_MS));
    vi.stubEnv('TRANSIENT_ERROR_RESET_GAP_MS', String(RESET_GAP_MS));
    vi.stubEnv('TRANSIENT_ERROR_ESCALATION_COOLDOWN_MS', String(COOLDOWN_MS));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('does not escalate for a single blip', async () => {
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    vi.setSystemTime(0);
    recordTransientNetworkError();

    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('does not escalate for an instantaneous fan-out burst (many listeners, same instant)', async () => {
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    // One Redis reconnect blip forwards to ~15 BullMQ Queue/Worker 'error' listeners at once —
    // simulate all of them recording in the same tick. A count-based design would false-trigger
    // here; the duration-based design collapses this to duration ≈ 0.
    vi.setSystemTime(1_000_000);
    for (let i = 0; i < 15; i++) {
      recordTransientNetworkError();
    }

    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('escalates once errors have been occurring continuously past the sustained-duration threshold', async () => {
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    // Keepalive calls spaced <= RESET_GAP_MS apart keep this ONE continuous episode.
    vi.setSystemTime(0);
    recordTransientNetworkError();
    vi.setSystemTime(RESET_GAP_MS);
    recordTransientNetworkError();

    vi.setSystemTime(SUSTAINED_MS - 1);
    recordTransientNetworkError();
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    // Crosses the threshold — escalates now.
    vi.setSystemTime(SUSTAINED_MS);
    recordTransientNetworkError();

    expect(mockCaptureMessage).toHaveBeenCalledWith(expect.stringContaining('60s'), 'error');
    expect(mockSetTag).toHaveBeenCalledWith('alert_class', 'sustained_transient_errors');
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: SUSTAINED_MS }),
      expect.stringContaining('sustained outage'),
    );
  });

  it('dedupes escalation within the cooldown', async () => {
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    vi.setSystemTime(0);
    recordTransientNetworkError();
    vi.setSystemTime(RESET_GAP_MS);
    recordTransientNetworkError();
    vi.setSystemTime(SUSTAINED_MS);
    recordTransientNetworkError();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);

    // Keep the episode going, still within the cooldown — must not re-escalate.
    vi.setSystemTime(SUSTAINED_MS + RESET_GAP_MS);
    recordTransientNetworkError();
    vi.setSystemTime(SUSTAINED_MS + COOLDOWN_MS - 1);
    recordTransientNetworkError();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  it('re-arms and escalates again once the cooldown elapses (same ongoing episode)', async () => {
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    vi.setSystemTime(0);
    recordTransientNetworkError();
    vi.setSystemTime(RESET_GAP_MS);
    recordTransientNetworkError();
    vi.setSystemTime(SUSTAINED_MS);
    recordTransientNetworkError();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);

    // Keep feeding keepalive calls (each <= RESET_GAP_MS apart, so the episode never resets)
    // until the cooldown elapses — the outage never actually stopped.
    vi.setSystemTime(SUSTAINED_MS + RESET_GAP_MS);
    recordTransientNetworkError();
    vi.setSystemTime(SUSTAINED_MS + 2 * RESET_GAP_MS);
    recordTransientNetworkError();
    vi.setSystemTime(SUSTAINED_MS + 3 * RESET_GAP_MS);
    recordTransientNetworkError();
    vi.setSystemTime(SUSTAINED_MS + COOLDOWN_MS);
    recordTransientNetworkError();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
  });

  it('starts a fresh episode after a gap exceeding the reset-gap threshold', async () => {
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    vi.setSystemTime(0);
    recordTransientNetworkError();

    // A gap far longer than both the reset-gap AND the sustained-duration threshold, with NO
    // errors in between (the outage genuinely stopped). If the episode incorrectly carried
    // over, this next call's naive "time since first error" would already exceed
    // SUSTAINED_MS and wrongly escalate immediately.
    vi.setSystemTime(SUSTAINED_MS + RESET_GAP_MS + 1);
    recordTransientNetworkError();

    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('falls back to the documented default when an env var is invalid (non-numeric)', async () => {
    vi.stubEnv('TRANSIENT_ERROR_SUSTAINED_MS', 'not-a-number');
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    // Default sustained duration is 60s (RESET_GAP_MS is still validly stubbed at 30s).
    vi.setSystemTime(0);
    recordTransientNetworkError();
    vi.setSystemTime(RESET_GAP_MS);
    recordTransientNetworkError();

    vi.setSystemTime(SUSTAINED_MS - 1);
    recordTransientNetworkError();
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    // Crossing it does escalate, proving the invalid env fell back to the documented default
    // rather than silently becoming 0 (which would escalate on the very first call) or NaN.
    vi.setSystemTime(SUSTAINED_MS);
    recordTransientNetworkError();
    expect(mockCaptureMessage).toHaveBeenCalledOnce();
  });

  it('never throws even if Sentry.captureMessage itself throws (fail-safe invariant)', async () => {
    mockCaptureMessage.mockImplementation(() => {
      throw new Error('Sentry is down too');
    });
    const { recordTransientNetworkError } = await import('../transientErrorEscalation.js');

    vi.setSystemTime(0);
    recordTransientNetworkError();
    vi.setSystemTime(RESET_GAP_MS);
    recordTransientNetworkError();
    vi.setSystemTime(SUSTAINED_MS);

    expect(() => {
      recordTransientNetworkError();
    }).not.toThrow();

    const [warnArg, warnMsg] = (mockLoggerWarn.mock.calls as unknown as [{ err: unknown }, string][])[0] ?? [];
    expect(warnArg?.err).toBeInstanceOf(Error);
    expect(warnMsg).toContain('Failed to record/escalate');
  });

  it('_resetTransientErrorEscalationState clears in-progress episode state', async () => {
    const { recordTransientNetworkError, _resetTransientErrorEscalationState } = await import('../transientErrorEscalation.js');

    vi.setSystemTime(0);
    recordTransientNetworkError();
    vi.setSystemTime(RESET_GAP_MS);
    recordTransientNetworkError();
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    _resetTransientErrorEscalationState();

    // Without the reset, this call's duration (measured from the very first, now-cleared
    // episode start at t=0) would already meet the threshold and escalate immediately.
    vi.setSystemTime(SUSTAINED_MS);
    recordTransientNetworkError();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });
});
