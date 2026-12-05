import type * as Sentry from '@sentry/react';

import { CHUNK_RELOAD_KEY, isChunkLoadError } from './chunkReload.js';

type SentryEvent = Parameters<NonNullable<Parameters<typeof Sentry.init>[0]['beforeSend']>>[0];
type SentryHint = Parameters<NonNullable<Parameters<typeof Sentry.init>[0]['beforeSend']>>[1];

/**
 * Sentry beforeSend filter: suppress handled chunk-load errors that trigger an
 * auto-reload (first occurrence), but capture them when recovery has already
 * been attempted and failed (broken-deploy case).
 */
export function makeChunkErrorBeforeSend(
  storage: Pick<Storage, 'getItem'>,
  sentry: Pick<typeof Sentry, 'setTag' | 'addBreadcrumb'>,
) {
  return function beforeSend(event: SentryEvent, hint: SentryHint): SentryEvent | null {
    const err = hint.originalException;
    if (isChunkLoadError(err)) {
      if (storage.getItem(CHUNK_RELOAD_KEY) !== null) {
        // Guard set → reload already happened but error persists → broken deploy.
        sentry.setTag('chunk_reload', 'failed_recovery');
        sentry.addBreadcrumb({
          category: 'chunk-reload',
          level: 'error',
          message: 'Chunk load error persists after auto-reload; broken deploy suspected.',
        });
        return event;
      }
      // First occurrence — auto-reload about to fire; drop with a minimal breadcrumb.
      sentry.addBreadcrumb({
        category: 'chunk-reload',
        level: 'warning',
        message: 'Chunk load error auto-recovery triggered; suppressed from Sentry.',
      });
      return null;
    }
    return event;
  };
}
