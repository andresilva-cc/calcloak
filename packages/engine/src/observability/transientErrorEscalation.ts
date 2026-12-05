import * as Sentry from '@sentry/node';

import logger from '../lib/logger.js';

// --- Sustained transient-network-error escalation -------------------
//
// DURATION-based signal, not a raw count-in-a-window: a single Redis reconnect blip
// forwards through EVERY BullMQ Queue/Worker 'error' listener at once (~15 of them —
// see withErrorHandler in sync/queue.ts and each worker.on('error', ...) in
// sync/worker.ts), so a count-based threshold would false-trigger on one blip. A
// duration-based episode naturally absorbs that instantaneous fan-out: an episode's
// "start" only advances once errors stop landing continuously.
//
// Deliberately IN-MEMORY (per-instance, module-level state) rather than Redis-backed:
// a Redis-based counter/lock would itself be unavailable during the very Redis outage
// this is meant to detect. Being per-instance (not shared across replicas) is an
// accepted tradeoff — the goal is "notice a sustained problem", not an exact global
// count.
//
// Call recordTransientNetworkError() from every site that already classifies an error
// as transient via isTransientNetworkError() and logs/handles it as non-fatal: the
// process-level unhandledRejection/uncaughtException handlers (index.ts), BullMQ Queue
// 'error' listeners (sync/queue.ts's withErrorHandler), and BullMQ Worker 'error'
// listeners (sync/worker.ts) — that's where a sustained Redis outage actually surfaces
// (workers/queues absorb it locally; it rarely reaches the process handlers).

function readPositiveIntEnv(name: string, defaultValue: number): number {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : defaultValue;
}

// How long transient errors must be occurring continuously before this is treated as
// a sustained outage rather than a blip or an instantaneous fan-out burst.
const SUSTAINED_DURATION_MS = readPositiveIntEnv('TRANSIENT_ERROR_SUSTAINED_MS', 60_000);
// Gap since the last transient error after which the outage is considered "over" —
// the next transient error starts a fresh episode instead of continuing this one.
const EPISODE_RESET_GAP_MS = readPositiveIntEnv('TRANSIENT_ERROR_RESET_GAP_MS', 30_000);
// Minimum time between escalation alerts, so a long outage doesn't spam Sentry.
const ESCALATION_COOLDOWN_MS = readPositiveIntEnv('TRANSIENT_ERROR_ESCALATION_COOLDOWN_MS', 15 * 60 * 1000);

let outageStartedAt: number | undefined;
let lastErrorAt: number | undefined;
let lastEscalatedAt: number | undefined;

export function _resetTransientErrorEscalationState(): void {
  outageStartedAt = undefined;
  lastErrorAt = undefined;
  lastEscalatedAt = undefined;
}

/**
 * Records a transient-network-error occurrence and, once errors have been landing
 * continuously for at least SUSTAINED_DURATION_MS, escalates to a Sentry ERROR (up
 * from whatever per-occurrence warning the caller already logs) describing a
 * sustained outage — at most once per ESCALATION_COOLDOWN_MS. A single blip, or a
 * one-instant fan-out burst across many listeners, leaves the episode duration near
 * zero and never escalates.
 *
 * Must never throw: callers include process crash handlers and BullMQ 'error'
 * listeners, none of which can tolerate this itself becoming an unhandled failure.
 */
export function recordTransientNetworkError(): void {
  try {
    const now = Date.now();

    if (outageStartedAt === undefined || (lastErrorAt !== undefined && now - lastErrorAt > EPISODE_RESET_GAP_MS)) {
      outageStartedAt = now;
    }
    lastErrorAt = now;

    const duration = now - outageStartedAt;
    const withinCooldown = lastEscalatedAt !== undefined && now - lastEscalatedAt < ESCALATION_COOLDOWN_MS;
    if (duration < SUSTAINED_DURATION_MS || withinCooldown) {
      return;
    }

    lastEscalatedAt = now;
    const msg = `Transient network errors have been occurring continuously for ${Math.round(duration / 1000)}s — possible sustained outage, not a one-off blip`;
    logger.error({ durationMs: duration }, msg);
    Sentry.withScope((scope) => {
      scope.setTag('alert_class', 'sustained_transient_errors');
      scope.setTag('transient_error_duration_ms', String(duration));
      Sentry.captureMessage(msg, 'error');
    });
  }
  catch (err) {
    logger.warn({ err }, 'Failed to record/escalate transient network error (best-effort)');
  }
}
