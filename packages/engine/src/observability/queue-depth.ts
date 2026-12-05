import * as Sentry from '@sentry/node';
import { Queue } from 'bullmq';

import { getBullmqConnection } from '@calcloak/shared/redis';

import logger from '../lib/logger.js';
import { ALL_QUEUE_NAMES, type QueueName, withErrorHandler } from '../sync/queue.js';

export const QUEUE_DEPTH_INTERVAL_MS = 60_000;

// Alert thresholds: key = queue name, value = { waiting?, failed? }
// Any queue not listed here uses the default failed threshold.
const FAILED_DEFAULT = 5;
const WAITING_THRESHOLDS: Partial<Record<QueueName, number>> = {
  sync: 100,
};

type JobCounts = {
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
};

// Module-level cache — Queue handles are created once and reused across cycles.
// Closing a Queue calls quit() on the shared ioredis connection; never close per cycle.
let _queueHandles: Queue[] | null = null;

function getQueueHandles(redisUrl: string): Queue[] {
  if (_queueHandles !== null) {
    return _queueHandles;
  }
  _queueHandles = ALL_QUEUE_NAMES.map(name => withErrorHandler(new Queue(name, { connection: getBullmqConnection(redisUrl) }), name));
  return _queueHandles;
}

// For test isolation only — reset the module-level cache between tests.
export function _resetQueueHandles(): void {
  _queueHandles = null;
}

function checkThresholds(name: string, counts: JobCounts): void {
  const waitingThreshold = WAITING_THRESHOLDS[name as QueueName];
  if (waitingThreshold !== undefined && counts.waiting > waitingThreshold) {
    const msg = `Queue ${name} waiting depth (${counts.waiting}) exceeds threshold (${waitingThreshold})`;
    logger.warn(
      { queue: name, waiting: counts.waiting, active: counts.active, delayed: counts.delayed, failed: counts.failed, threshold: waitingThreshold },
      'queue_depth_threshold_breached',
    );
    Sentry.captureMessage(msg, 'warning');
  }

  if (counts.failed > FAILED_DEFAULT) {
    const msg = `Queue ${name} failed count (${counts.failed}) exceeds threshold (${FAILED_DEFAULT})`;
    logger.warn(
      { queue: name, waiting: counts.waiting, active: counts.active, delayed: counts.delayed, failed: counts.failed, threshold: FAILED_DEFAULT },
      'queue_depth_threshold_breached',
    );
    Sentry.captureMessage(msg, 'warning');
  }
}

export async function emitQueueDepths(redisUrl: string): Promise<void> {
  const queues = getQueueHandles(redisUrl);

  for (let i = 0; i < queues.length; i++) {
    const name = ALL_QUEUE_NAMES[i] as string;
    const q = queues[i] as Queue;
    try {
      const counts = await q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
      const jobCounts: JobCounts = {
        waiting: counts['waiting'] ?? 0,
        active: counts['active'] ?? 0,
        delayed: counts['delayed'] ?? 0,
        failed: counts['failed'] ?? 0,
        completed: counts['completed'] ?? 0,
      };
      logger.info({ queue: name, ...jobCounts }, 'queue_depth');
      checkThresholds(name, jobCounts);
    }
    catch (err) {
      logger.warn({ queue: name, err }, 'queue_depth_queue_failed');
    }
  }
}

export function startQueueDepthEmitter(redisUrl: string): NodeJS.Timeout {
  let inFlight = false;

  const interval = setInterval(() => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    void emitQueueDepths(redisUrl).finally(() => {
      inFlight = false;
    });
  }, QUEUE_DEPTH_INTERVAL_MS);
  interval.unref();
  return interval;
}
