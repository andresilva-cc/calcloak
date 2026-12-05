import * as Sentry from '@sentry/node';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import type { createRepository } from '../db/repository.js';
import type { Calendar, EventLink } from '../db/schema.js';
import type * as schema from '../db/schema.js';
import logger from '../lib/logger.js';
import { DeltaSyncFailedError, NotFoundError, PermissionError, SyncTokenExpiredError } from '../providers/errors.js';
import { classifyError } from './errorCodes.js';
import type { BusyBlockType, CalendarEvent, CalendarProvider } from '../providers/types.js';
import { CircuitBreakerError } from './errors.js';
import { createNotification } from './notifications.js';
import type { SyncMappingWithCalendars, SyncResult } from './types.js';

type Db = PostgresJsDatabase<typeof schema>;

export type SyncMappingResult = SyncResult & {
  forwardResult: SyncResult;
  reverseResult: SyncResult;
  /** Set when the bulk-delete safety threshold was tripped for a direction. */
  safetyTripped?: {
    direction: string;
    deltaDeletes: number;
    eventLinkCount: number;
  };
};

/**
 * Thresholds for the bulk-delete safety gate (Q8).
 * Trip condition: deltaDeletes >= SAFETY_MIN_DELETES AND deltaDeletes >= SAFETY_DELETE_RATIO * eventLinkCount
 */
export const SAFETY_MIN_DELETES = 50;
export const SAFETY_DELETE_RATIO = 0.40;

export type SyncConfig = {
  window_days: number;
  max_events_per_cycle: number;
  // Heap-safety ceiling on the Pass-1 incremental buffer, NOT the mass-create breaker.
  max_buffered_events: number;
  sync_free_events: boolean;
};

function getStartString(event: CalendarEvent): string {
  return 'date' in event.start ? event.start.date : event.start.dateTime;
}

function getEndString(event: CalendarEvent): string {
  return 'date' in event.end ? event.end.date : event.end.dateTime;
}

function isAllDayString(startStr: string): boolean {
  // All-day dates are in YYYY-MM-DD format (10 chars), not ISO dateTime
  return !startStr.includes('T');
}

/**
 * Returns true if the event's end time is in the past (all-day) or more than
 * 24 hours in the past (timed), relative to the pinned cycleStart.
 *
 * For all-day events: iCal/RFC-5545 all-day end dates are exclusive, so an
 * event on March 1 has end.date = "2026-03-02". It is stale once today >=
 * "2026-03-02" (i.e., end.date <= today). Using `<=` avoids the off-by-one
 * that kept yesterday's all-day event visible all through the current day.
 * see scenario T.28, T.153
 *
 * For timed events: stale when end.dateTime is more than 24h before cycleStart.
 * Uses Date parsing (not string comparison) to handle non-UTC timezone offsets.
 */
function isStaleEvent(event: CalendarEvent, cycleStart: Date): boolean {
  const endStr = getEndString(event);
  if (isAllDayString(endStr)) {
    const today = cycleStart.toISOString().slice(0, 10);
    return endStr <= today;
  }
  const cutoff = cycleStart.getTime() - 24 * 60 * 60 * 1000;
  return new Date(endStr).getTime() < cutoff;
}

/**
 * Returns true when a Calcloak-managed destination block has drifted from the
 * expected "Busy" template, meaning it needs to be reverted (Q1 logic).
 *
 * Compares the stored destination block (as returned by listManagedEvents with
 * drift fields populated) against the source event's start/end times.
 *
 * CANONICAL FIELD LIST — every field checked here MUST also be:
 *   1. set to its clean-state value by createBusyBlock (both Google and Microsoft)
 *   2. explicitly reset by updateBusyBlock (both Google and Microsoft)
 * Failure to keep all three in sync causes a permanent revert loop (false-positive drift).
 *
 * Fields checked:
 * - summary must be "Busy"
 * - transparency must be "opaque"
 * - start/end must match the source event's start/end
 * - description/location/attendees/conferencing/colorId/customReminders/msCategories
 *   must all be absent/falsy (the template sets none of these)
 */
function hasDrift(destEvent: CalendarEvent, sourceEvent: CalendarEvent): boolean {
  if (destEvent.summary !== 'Busy') return true;
  if (destEvent.transparency !== 'opaque') return true;

  // Time drift: compare start/end times in a format-agnostic way.
  // Timed events: normalize to epoch ms so different ISO serializations of the
  // same instant (e.g. "Z" vs "+00:00") are treated as equal.
  // All-day events: compare date strings directly (YYYY-MM-DD, no timezone).
  // A timed-vs-all-day type mismatch is always drift (isAllDayString differs → NaN path).
  const destStart = getStartString(destEvent);
  const sourceStart = getStartString(sourceEvent);
  const destEnd = getEndString(destEvent);
  const sourceEnd = getEndString(sourceEvent);
  const destStartIsAllDay = isAllDayString(destStart);
  const sourceStartIsAllDay = isAllDayString(sourceStart);
  if (destStartIsAllDay !== sourceStartIsAllDay) return true;
  if (destStartIsAllDay) {
    // All-day: date-string comparison is sufficient and correct
    if (destStart !== sourceStart || destEnd !== sourceEnd) return true;
  }
  else {
    // Timed: epoch equality is format-agnostic
    if (
      new Date(destStart).getTime() !== new Date(sourceStart).getTime()
        || new Date(destEnd).getTime() !== new Date(sourceEnd).getTime()
    ) return true;
  }

  // Drift-detection fields (present when populated by listManagedEvents)
  if (destEvent.description != null && destEvent.description !== '') return true;
  if (destEvent.location != null && destEvent.location !== '') return true;
  if (destEvent.hasAttendees === true) return true;
  if (destEvent.hasConferencing === true) return true;
  if (destEvent.colorId != null && destEvent.colorId !== '') return true;
  if (destEvent.hasCustomReminders === true) return true;
  if (Array.isArray(destEvent.msCategories) && destEvent.msCategories.length > 0) return true;

  return false;
}

async function handleCreateEvent(
  event: CalendarEvent,
  mappingId: string,
  destCalendarExternalId: string,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
  createLimit: number,
  direction: string,
  busyBlockType: BusyBlockType = 'default',
): Promise<void> {
  const destinationEventId = await destProvider.createBusyBlock({
    calendarId: destCalendarExternalId,
    start: event.start,
    end: event.end,
    sourceEventId: event.id,
    busyBlockType,
  });

  await repo.createEventLink({
    syncMappingId: mappingId,
    sourceEventId: event.id,
    destinationEventId,
    sourceStart: getStartString(event),
    sourceEnd: getEndString(event),
    sourceStatus: event.status,
    recurringEventId: event.recurringEventId ?? null,
    direction,
  });

  logger.info(
    { sourceEventId: event.id, destinationEventId, direction },
    'Created busy block',
  );

  result.created++;

  if (result.created >= createLimit) {
    logger.error(
      { mappingId, created: result.created, max: createLimit },
      'Circuit breaker tripped: too many events created in a single cycle',
    );
    throw new CircuitBreakerError(mappingId, result.created);
  }
}

// Initial scans create at most one block per fetched event, so only exceeding that count is runaway.
function initialSyncCreateLimit(config: SyncConfig, createdBefore: number, fetched: number): number {
  return createdBefore + Math.max(config.max_events_per_cycle, fetched + 1);
}

async function handleDeleteEvent(
  existingLink: EventLink,
  mappingId: string,
  destCalendarExternalId: string,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
): Promise<void> {
  await destProvider.deleteBusyBlock({
    calendarId: destCalendarExternalId,
    eventId: existingLink.destinationEventId,
  });

  await repo.deleteEventLink(existingLink.id);

  logger.info(
    { sourceEventId: existingLink.sourceEventId, destinationEventId: existingLink.destinationEventId },
    'Deleted busy block',
  );

  result.deleted++;
}

async function handleUpdateEvent(
  event: CalendarEvent,
  existingLink: EventLink,
  mappingId: string,
  destCalendarExternalId: string,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
  config: SyncConfig,
  busyBlockType: BusyBlockType = 'default',
): Promise<void> {
  const newStart = getStartString(event);
  const newEnd = getEndString(event);

  // Check if nothing changed
  if (
    newStart === existingLink.sourceStart
    && newEnd === existingLink.sourceEnd
    && event.status === existingLink.sourceStatus
  ) {
    result.skipped++;
    return;
  }

  // Check if event type changed (all-day <-> timed)
  const currentIsAllDay = isAllDayString(existingLink.sourceStart);
  const newIsAllDay = isAllDayString(newStart);

  if (currentIsAllDay !== newIsAllDay) {
    // Partial-failure note: if deleteBusyBlock succeeds but createBusyBlock throws,
    // the EventLink will point to a deleted destination event. On the next sync cycle,
    // the update path will re-attempt the delete (404-tolerant) then recreate. Recovery
    // depends on the provider's deleteBusyBlock being idempotent on missing events.
    await destProvider.deleteBusyBlock({
      calendarId: destCalendarExternalId,
      eventId: existingLink.destinationEventId,
    });

    const newDestinationEventId = await destProvider.createBusyBlock({
      calendarId: destCalendarExternalId,
      start: event.start,
      end: event.end,
      sourceEventId: event.id,
      busyBlockType,
    });

    await repo.updateEventLink(existingLink.id, {
      destinationEventId: newDestinationEventId,
      sourceStart: newStart,
      sourceEnd: newEnd,
      sourceStatus: event.status,
    });

    logger.info(
      {
        sourceEventId: event.id,
        oldDestinationEventId: existingLink.destinationEventId,
        newDestinationEventId,
      },
      'Recreated busy block due to event type change (all-day <-> timed)',
    );

    result.deleted++;
    result.created++;

    if (result.created >= config.max_events_per_cycle) {
      logger.error(
        { mappingId, created: result.created, max: config.max_events_per_cycle },
        'Circuit breaker tripped: too many events created in a single cycle',
      );
      throw new CircuitBreakerError(mappingId, result.created);
    }

    return;
  }

  // Same type — patch in place
  try {
    await destProvider.updateBusyBlock({
      calendarId: destCalendarExternalId,
      eventId: existingLink.destinationEventId,
      start: event.start,
      end: event.end,
      currentIsAllDay,
    });
  }
  catch (err) {
    if (!(err instanceof NotFoundError)) {
      throw err;
    }
    // Destination event was deleted — recreate it (Q1 restore-on-delete for the
    // incremental update path). The source event still exists; absence of the
    // dest block is not intent.
    const newDestinationEventId = await destProvider.createBusyBlock({
      calendarId: destCalendarExternalId,
      start: event.start,
      end: event.end,
      sourceEventId: event.id,
      busyBlockType,
    });

    await repo.updateEventLink(existingLink.id, {
      destinationEventId: newDestinationEventId,
      sourceStart: newStart,
      sourceEnd: newEnd,
      sourceStatus: event.status,
    });

    logger.info(
      { sourceEventId: event.id, oldDestinationEventId: existingLink.destinationEventId, newDestinationEventId },
      'Recreated missing busy block (Q1 restore-on-delete via incremental update path)',
    );

    result.restored++;
    return;
  }

  await repo.updateEventLink(existingLink.id, {
    sourceStart: newStart,
    sourceEnd: newEnd,
    sourceStatus: event.status,
  });

  logger.info(
    { sourceEventId: event.id, destinationEventId: existingLink.destinationEventId },
    'Updated busy block',
  );

  result.updated++;
}

/**
 * Reconcile API-returned instances against existing EventLinks.
 * The `instances` parameter must be pre-filtered by the caller:
 * cancelled, transparent, and Calcloak-managed instances should be
 * excluded before passing to this function.
 */
export async function reconcileInstances(
  instances: CalendarEvent[],
  existingLinks: EventLink[],
  mappingId: string,
  destCalendarExternalId: string,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
  config: SyncConfig,
  direction: string,
  cycleStart: Date,
  busyBlockType: BusyBlockType = 'default',
): Promise<void> {
  const instanceMap = new Map(instances.map(i => [i.id, i]));
  const linkMap = new Map(existingLinks.map(l => [l.sourceEventId, l]));

  // Create: instances in API result but no EventLink — skip stale instances
  for (const instance of instances) {
    if (!linkMap.has(instance.id)) {
      if (isStaleEvent(instance, cycleStart)) {
        result.skipped++;
        continue;
      }
      await handleCreateEvent(instance, mappingId, destCalendarExternalId, destProvider, repo, result, config.max_events_per_cycle, direction, busyBlockType);
    }
  }

  // Update: instances in both — check for changes, skip stale instances
  for (const link of existingLinks) {
    const instance = instanceMap.get(link.sourceEventId);
    if (instance) {
      if (isStaleEvent(instance, cycleStart)) {
        result.skipped++;
        continue;
      }
      await handleUpdateEvent(instance, link, mappingId, destCalendarExternalId, destProvider, repo, result, config, busyBlockType);
    }
  }

  // Delete: EventLinks with no corresponding instance in the API result
  for (const link of existingLinks) {
    if (!instanceMap.has(link.sourceEventId)) {
      await handleDeleteEvent(link, mappingId, destCalendarExternalId, destProvider, repo, result);
    }
  }
}

async function processRecurringParent(
  event: CalendarEvent,
  mappingId: string,
  srcCalendarExternalId: string,
  destCalendarExternalId: string,
  srcProvider: CalendarProvider,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
  config: SyncConfig,
  direction: string,
  cycleStart: Date,
  userId?: string,
  busyBlockType: BusyBlockType = 'default',
): Promise<void> {
  const existingLinks = await repo.getEventLinksByRecurringEventIdAndDirection(mappingId, event.id, direction);

  // Deleted parent: remove all instance busy blocks
  if (event.status === 'cancelled') {
    for (const link of existingLinks) {
      await handleDeleteEvent(link, mappingId, destCalendarExternalId, destProvider, repo, result);
    }
    return;
  }

  // Expand instances within the configured window, anchored to cycleStart
  const timeMin = cycleStart.toISOString();
  const timeMax = new Date(cycleStart.getTime() + config.window_days * 24 * 60 * 60 * 1000).toISOString();

  const instances = await srcProvider.listInstances({
    calendarId: srcCalendarExternalId,
    recurringEventId: event.id,
    timeMin,
    timeMax,
  });

  // Build link maps for tagged-instance check (Q5): batch-fetch once for all instances.
  const instanceIds = instances.map(i => i.id);
  const [srcLinksForInstances, destLinksForInstances] = await Promise.all([
    repo.getEventLinksBySourceIds(mappingId, direction, instanceIds),
    userId !== undefined
      ? repo.getEventLinksByDestinationIds(userId, instanceIds)
      : Promise.resolve([]),
  ]);
  const instanceSrcLinkSet = new Set(srcLinksForInstances.map(l => l.sourceEventId));
  const instanceDestLinkSet = new Set(destLinksForInstances.map(l => l.destinationEventId));

  // Filter out cancelled/transparent instances; apply Q5 link-authority check for tagged ones.
  // Track instance IDs excluded because they have a backing link — their EventLinks must be
  // excluded from existingLinks too so reconcileInstances does not delete them as orphans.
  const managedWithLinkIds = new Set<string>();
  const activeInstances = instances.filter((i) => {
    if (i.status === 'cancelled') return false;
    if (i.transparency === 'transparent' && !config.sync_free_events) return false;
    if (i.isCalcloakManaged) {
      // Skip only if an EventLink proves Calcloak created this event.
      if (instanceSrcLinkSet.has(i.id) || instanceDestLinkSet.has(i.id)) {
        managedWithLinkIds.add(i.id);
        return false;
      }
      // Orphan: tag present but no link anywhere — log and process as real.
      logger.warn(
        { sourceEventId: i.id, mappingId },
        'Q5: Calcloak-tagged recurring instance has no EventLink (orphan); processing as real event',
      );
    }
    return true;
  });

  // Remove links for managed-with-link instances so reconcileInstances does not
  // treat them as orphans and call handleDeleteEvent on their busy blocks.
  const reconcileLinks = managedWithLinkIds.size > 0
    ? existingLinks.filter(l => !managedWithLinkIds.has(l.sourceEventId))
    : existingLinks;

  await reconcileInstances(activeInstances, reconcileLinks, mappingId, destCalendarExternalId, destProvider, repo, result, config, direction, cycleStart, busyBlockType);
}

/**
 * @param existingManagedBySourceId - Map of sourceEventId → managed CalendarEvent for existing
 *   Calcloak-managed blocks in the destination calendar (as returned by listManagedEvents with
 *   drift fields populated). When a source event's ID is found in this map the block is either
 *   reused (reconnect deduplication) or restored/reverted if it drifted (Q1). Pass an empty
 *   Map to skip deduplication and always create new blocks.
 * @param existingManagedById - Map of destination event ID → managed CalendarEvent. Used to
 *   look up the current state of a link's destination block (Q1 drift/restore detection).
 *   Must be built from the same listManagedEvents response as existingManagedBySourceId.
 * @param pageSrcLinkMap - Map of sourceEventId → EventLink for this mapping+direction, built
 *   from a batched query for this page's event IDs (Q5 prefetch).
 * @param pageDestLinkSet - Set of destinationEventIds across all mappings, built from a batched
 *   query for this page's event IDs (Q5 cross-mapping defense).
 */
async function processInitialSyncEvents(
  events: CalendarEvent[],
  mappingId: string,
  destCalendarExternalId: string,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
  config: SyncConfig,
  createLimit: number,
  direction: string,
  existingManagedBySourceId: Map<string, CalendarEvent>,
  existingManagedById: Map<string, CalendarEvent>,
  pageSrcLinkMap: Map<string, EventLink>,
  pageDestLinkSet: Set<string>,
  busyBlockType: BusyBlockType = 'default',
): Promise<void> {
  for (const event of events) {
    if (event.isCalcloakManaged) {
      // Q5: skip only if an EventLink proves Calcloak created this event.
      if (pageSrcLinkMap.has(event.id) || pageDestLinkSet.has(event.id)) {
        result.skipped++;
        continue;
      }
      // Orphan: tag present but no link anywhere — log and process as real.
      logger.warn(
        { sourceEventId: event.id, mappingId },
        'Q5: Calcloak-tagged source event has no EventLink (orphan); processing as real event',
      );
    }
    if (event.status === 'cancelled') {
      result.skipped++;
      continue;
    }
    if (event.transparency === 'transparent' && !config.sync_free_events) {
      result.skipped++;
      continue;
    }

    const existingLink = await repo.getEventLinkBySourceIdAndDirection(mappingId, event.id, direction);

    if (existingLink) {
      // Q1 window-refresh drift detection: source event is present (in-window) and has
      // an EventLink. Check whether the managed destination block still matches the
      // "Busy" template. If the block is missing or has drifted, restore/revert it.
      // Reconciliation handles the complementary case (source absent → delete link).
      // Look up by the link's destinationEventId (the event's own calendar ID) — NOT by
      // sourceEventId — so that a block that lost its calcloak_source_event_id tag is still
      // found and only a genuinely absent block triggers a restore.
      const existingManagedEvent = existingManagedById.get(existingLink.destinationEventId);

      if (!existingManagedEvent) {
        // Dest block is missing (deleted) but source still exists → restore it (Q1 D.1/D.2)
        try {
          const newDestinationEventId = await destProvider.createBusyBlock({
            calendarId: destCalendarExternalId,
            start: event.start,
            end: event.end,
            sourceEventId: event.id,
            busyBlockType,
          });

          await repo.updateEventLink(existingLink.id, {
            destinationEventId: newDestinationEventId,
            sourceStart: getStartString(event),
            sourceEnd: getEndString(event),
            sourceStatus: event.status,
          });

          logger.info(
            { sourceEventId: event.id, oldDestinationEventId: existingLink.destinationEventId, newDestinationEventId, direction },
            'Restored missing busy block (Q1 restore-on-delete via window-refresh)',
          );

          result.restored++;
        }
        catch (err) {
          if (err instanceof CircuitBreakerError) {
            throw err;
          }
          logger.error({ sourceEventId: event.id, err }, 'Failed to restore missing busy block during window-refresh');
          result.errors++;
        }
        continue;
      }

      if (hasDrift(existingManagedEvent, event)) {
        // Dest block drifted from template → revert it (Q1 D.13–D.27 etc.)
        try {
          const currentIsAllDay = isAllDayString(existingLink.sourceStart);
          const newIsAllDay = isAllDayString(getStartString(event));

          if (currentIsAllDay !== newIsAllDay) {
            // Type change: delete old and create new (mirrors handleUpdateEvent type-change path)
            await destProvider.deleteBusyBlock({
              calendarId: destCalendarExternalId,
              eventId: existingManagedEvent.id,
            });

            const newDestinationEventId = await destProvider.createBusyBlock({
              calendarId: destCalendarExternalId,
              start: event.start,
              end: event.end,
              sourceEventId: event.id,
              busyBlockType,
            });

            await repo.updateEventLink(existingLink.id, {
              destinationEventId: newDestinationEventId,
              sourceStart: getStartString(event),
              sourceEnd: getEndString(event),
              sourceStatus: event.status,
            });

            logger.info(
              { sourceEventId: event.id, oldDestinationEventId: existingManagedEvent.id, newDestinationEventId, direction },
              'Reverted drifted busy block (Q1 revert via window-refresh, type change)',
            );
          }
          else {
            await destProvider.updateBusyBlock({
              calendarId: destCalendarExternalId,
              eventId: existingManagedEvent.id,
              start: event.start,
              end: event.end,
              currentIsAllDay,
            });

            // Also update the link's sourceStart/End in case times drifted
            await repo.updateEventLink(existingLink.id, {
              sourceStart: getStartString(event),
              sourceEnd: getEndString(event),
              sourceStatus: event.status,
            });

            logger.info(
              { sourceEventId: event.id, destinationEventId: existingManagedEvent.id, direction },
              'Reverted drifted busy block (Q1 revert via window-refresh)',
            );
          }

          result.reverted++;
        }
        catch (err) {
          if (err instanceof CircuitBreakerError) {
            throw err;
          }
          if (err instanceof NotFoundError) {
            // Block was deleted between listManagedEvents and the update — treat as a restore
            try {
              const newDestinationEventId = await destProvider.createBusyBlock({
                calendarId: destCalendarExternalId,
                start: event.start,
                end: event.end,
                sourceEventId: event.id,
                busyBlockType,
              });
              await repo.updateEventLink(existingLink.id, {
                destinationEventId: newDestinationEventId,
                sourceStart: getStartString(event),
                sourceEnd: getEndString(event),
                sourceStatus: event.status,
              });
              logger.info(
                { sourceEventId: event.id, destinationEventId: newDestinationEventId, direction },
                'Restored busy block that was deleted between listManagedEvents and revert attempt',
              );
              result.restored++;
            }
            catch (createErr) {
              logger.error({ sourceEventId: event.id, err: createErr }, 'Failed to restore busy block after race condition');
              result.errors++;
            }
            continue;
          }
          logger.error({ sourceEventId: event.id, err }, 'Failed to revert drifted busy block during window-refresh');
          result.errors++;
        }
        continue;
      }

      // Block is clean — no API write needed
      result.skipped++;
      continue;
    }

    try {
      // Reconnect deduplication: if a managed block already exists in the destination
      // with a matching calcloak_source_event_id, reuse it instead of creating a duplicate.
      const existingManagedEvent = existingManagedBySourceId.get(event.id);
      if (existingManagedEvent) {
        await repo.createEventLink({
          syncMappingId: mappingId,
          sourceEventId: event.id,
          destinationEventId: existingManagedEvent.id,
          sourceStart: getStartString(event),
          sourceEnd: getEndString(event),
          sourceStatus: event.status,
          recurringEventId: event.recurringEventId ?? null,
          direction,
        });
        logger.info(
          { sourceEventId: event.id, destinationEventId: existingManagedEvent.id, direction },
          'Reused existing managed block (reconnect deduplication)',
        );
        result.reused++;
        continue;
      }
      await handleCreateEvent(event, mappingId, destCalendarExternalId, destProvider, repo, result, createLimit, direction, busyBlockType);
    }
    catch (err) {
      if (err instanceof CircuitBreakerError) {
        throw err;
      }
      logger.error({ sourceEventId: event.id, err }, 'Failed to process event during initial sync');
      result.errors++;
    }
  }
}

/**
 * Threshold for the window-refresh reconciliation safety gate (window-refresh orphan cleanup).
 * If candidates >= this fraction of in-window links, skip deletes and emit a warning.
 * Distinct from Q8 bulk-delete gate (SAFETY_DELETE_RATIO / SAFETY_MIN_DELETES).
 */
export const RECONCILIATION_GATE_RATIO = 0.80;

/**
 * Return type of runInitialSync.
 * - exhausted: true when all pages were consumed (reconciliation ran, syncToken advanced).
 * - exhausted: false when the page loop was capped by eventBudget (reconciliation did NOT run,
 *   syncToken was NOT advanced — caller persists stoppedPageToken only).
 * - stoppedPageToken: the nextPageToken to resume from on a partial run (null when exhausted).
 */
export type InitialSyncOutcome = {
  exhausted: boolean;
  stoppedPageToken: string | null;
};

export interface RunInitialSyncOptions {
  initialPageToken?: string;
  eventBudget?: number;
  windowOverride?: { timeMin: string; timeMax: string };
  skipSyncTokenWrite?: boolean;
}

export async function runInitialSync(
  mapping: SyncMappingWithCalendars,
  srcProvider: CalendarProvider,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
  config: SyncConfig,
  cycleStart: Date,
  direction: 'forward' | 'reverse' = 'forward',
  db?: Db,
  userId?: string,
  options?: RunInitialSyncOptions,
): Promise<InitialSyncOutcome> {
  const busyBlockType: BusyBlockType = (mapping.busyBlockType as BusyBlockType | undefined) ?? 'default';
  // Derive read/write roles from direction
  const readCalendar = direction === 'forward' ? mapping.sourceCalendar : mapping.destinationCalendar;
  const writeCalendar = direction === 'forward' ? mapping.destinationCalendar : mapping.sourceCalendar;
  const readProvider = direction === 'forward' ? srcProvider : destProvider;
  const writeProvider = direction === 'forward' ? destProvider : srcProvider;

  const timeMin = options?.windowOverride ? options.windowOverride.timeMin : cycleStart.toISOString();
  const timeMax = options?.windowOverride
    ? options.windowOverride.timeMax
    : new Date(cycleStart.getTime() + config.window_days * 24 * 60 * 60 * 1000).toISOString();

  logger.info(
    { sourceCalendarId: readCalendar.id, direction, timeMin, timeMax, window_days: config.window_days },
    'Starting initial sync',
  );

  // Build reconnect-dedup / Q1-drift maps: existing managed events in destination.
  // existingManagedBySourceId: keyed by calcloak_source_event_id (reconnect dedup + drift detection via sourceEventId)
  // existingManagedById: keyed by the event's own calendar ID (Q1 lookup by link.destinationEventId)
  const managedEvents = await writeProvider.listManagedEvents({
    calendarId: writeCalendar.externalId,
  });
  const existingManagedBySourceId = new Map<string, CalendarEvent>();
  const existingManagedById = new Map<string, CalendarEvent>();
  for (const managedEvent of managedEvents) {
    existingManagedById.set(managedEvent.id, managedEvent);
    if (managedEvent.sourceEventId) {
      existingManagedBySourceId.set(managedEvent.sourceEventId, managedEvent);
    }
  }

  // Window-refresh reconciliation: accumulate source event IDs seen across all pages (non-cancelled events in window)
  const seenSourceEventIds = new Set<string>();

  // Seed from the caller's saved page cursor (subscribed-poll resume path).
  let pageToken: string | undefined = options?.initialPageToken ?? undefined;
  let nextSyncToken: string | null = null;
  const createdBefore = result.created;
  let fetched = 0;

  do {
    const listResult = await readProvider.listEvents({
      calendarId: readCalendar.externalId,
      timeMin,
      timeMax,
      singleEvents: true,
      pageToken,
    });

    // Track seen source IDs (all non-cancelled events, including managed ones).
    // Managed events with links are still valid sources — reconciliation must not delete those links.
    // Orphan tagged events are now processed as real, so they count too.
    for (const event of listResult.events) {
      if (event.status !== 'cancelled') {
        seenSourceEventIds.add(event.id);
      }
    }

    // Q5 prefetch: batch-fetch link maps for this page's event IDs before the per-event loop.
    const pageEventIds = listResult.events.map(e => e.id);
    const [pageSrcLinks, pageDestLinks] = await Promise.all([
      repo.getEventLinksBySourceIds(mapping.id, direction, pageEventIds),
      userId !== undefined
        ? repo.getEventLinksByDestinationIds(userId, pageEventIds)
        : Promise.resolve([]),
    ]);
    const pageSrcLinkMap = new Map<string, EventLink>(pageSrcLinks.map(l => [l.sourceEventId, l]));
    const pageDestLinkSet = new Set<string>(pageDestLinks.map(l => l.destinationEventId));

    fetched += listResult.events.length;
    await processInitialSyncEvents(
      listResult.events,
      mapping.id,
      writeCalendar.externalId,
      writeProvider,
      repo,
      result,
      config,
      initialSyncCreateLimit(config, createdBefore, fetched),
      direction,
      existingManagedBySourceId,
      existingManagedById,
      pageSrcLinkMap,
      pageDestLinkSet,
      busyBlockType,
    );

    nextSyncToken = listResult.nextSyncToken;
    pageToken = listResult.nextPageToken ?? undefined;

    // Cap: stop paging when the event budget is reached AND there is genuinely
    // a next page to resume from. If pageToken is null/undefined here the feed
    // was fully drained on the capped page — treat as exhausted so reconciliation runs and
    // the syncToken is advanced, avoiding a needless re-poll from scratch.
    // DATA-SAFETY: do NOT run reconciliation and do NOT advance syncToken on a partial run.
    if (options?.eventBudget !== undefined && result.created >= options.eventBudget && pageToken !== undefined) {
      return { exhausted: false, stoppedPageToken: pageToken };
    }
  }
  while (pageToken);

  // ---------------------------------------------------------------------------
  // Window-refresh reconciliation: delete orphaned EventLinks (absent from listEvents response)
  // Must run AFTER the page loop so seenSourceEventIds is complete.
  // ---------------------------------------------------------------------------
  try {
    const inWindowLinks = await repo.getEventLinksInWindow(mapping.id, direction, timeMin, timeMax);
    const candidates = inWindowLinks.filter(link => !seenSourceEventIds.has(link.sourceEventId));

    if (candidates.length > 0 && inWindowLinks.length > 0) {
      const ratio = candidates.length / inWindowLinks.length;

      // Guard: if we hold in-window links but the provider returned ZERO source events,
      // the response is implausibly empty — a provider bug or silent truncation. Skip ALL
      // deletes regardless of the ratio gate (catastrophic-case defence). The ratio gate
      // below then handles the partial-response case (some events returned, many missing).
      // Residual ambiguity: for tiny mappings a partial response and genuine user deletions
      // are indistinguishable below the ratio threshold — the empty-guard covers the
      // catastrophic case; the accepted ambiguity is documented here.
      const emptyResponseSuspected = inWindowLinks.length > 0 && seenSourceEventIds.size === 0;

      if (emptyResponseSuspected || ratio >= RECONCILIATION_GATE_RATIO) {
        // Safety gate tripped — skip deletes, log + Sentry + notification
        logger.warn(
          { mappingId: mapping.id, direction, candidates: candidates.length, inWindowLinks: inWindowLinks.length },
          'Window-refresh reconciliation gate: skipping orphan cleanup (unusually large delete fraction)',
        );
        Sentry.captureMessage('Window-refresh reconciliation gate tripped: skipping orphan cleanup', {
          level: 'warning',
          tags: { mapping_id: mapping.id, direction },
          extra: { candidates: candidates.length, inWindowLinks: inWindowLinks.length },
        });
        if (db != null && userId != null) {
          try {
            await createNotification(db, {
              userId,
              severity: 'warning',
              title: 'notifications.reconciliation_gate_title',
              description: 'notifications.reconciliation_gate_body',
              params: { mappingId: mapping.id },
              actionLabel: 'notifications.action_view_mappings',
              actionUrl: `/mappings?highlight=${mapping.id}`,
            });
          }
          catch (notifErr) {
            logger.error({ mappingId: mapping.id, direction, err: notifErr }, 'Failed to create reconciliation-gate notification; non-fatal');
          }
        }
      }
      else {
        // Delete each orphaned link
        for (const link of candidates) {
          try {
            await handleDeleteEvent(link, mapping.id, writeCalendar.externalId, writeProvider, repo, result);
          }
          catch (err) {
            logger.error({ sourceEventId: link.sourceEventId, mappingId: mapping.id, err }, 'Failed to delete orphaned event link during window-refresh reconciliation');
            result.errors++;
          }
        }
      }
    }
  }
  catch (err) {
    // Reconciliation is non-fatal — log and continue
    logger.error({ mappingId: mapping.id, direction, err }, 'Window-refresh reconciliation failed; non-fatal');
  }

  if (!options?.skipSyncTokenWrite) {
    if (nextSyncToken) {
      if (direction === 'forward') {
        await repo.updateCalendarSyncToken(readCalendar.id, nextSyncToken);
      }
      else {
        await repo.updateSyncMappingReverseSyncToken(mapping.id, nextSyncToken);
      }
    }
    else {
      logger.warn(
        { sourceCalendarId: readCalendar.id, direction },
        'Initial sync did not return a nextSyncToken; token not stored',
      );
    }
  }

  // Intentional: stamp the READ calendar of this direction (sourceCalendar for forward,
  // destinationCalendar for reverse). Do NOT change to mapping.sourceCalendar — that
  // would regress the reverse direction's lastSynced stamp.
  // Skip on intermediate MS date-chunks (skipSyncTokenWrite=true) — only stamp when
  // the full-window pass completes and the syncToken is written.
  if (!options?.skipSyncTokenWrite) {
    await repo.updateCalendarLastSynced(readCalendar.id);
  }

  logger.info(
    { sourceCalendarId: readCalendar.id, direction },
    'Initial sync complete',
  );

  return { exhausted: true, stoppedPageToken: null };
}

/**
 * Result of runDirectionalSync.
 * When `safetyTripped` is true, the sync token was NOT advanced and no
 * provider writes were performed. The mapping has been auto-paused.
 */
export type DirectionalSyncOutcome =
  | { safetyTripped: false; newSyncToken: string | null }
  | { safetyTripped: true; deltaDeletes: number; eventLinkCount: number };

/**
 * Run a directional sync (forward or reverse) for a mapping.
 *
 * Forward:  srcCalendar=mapping.sourceCalendar, destCalendar=mapping.destinationCalendar
 * Reverse:  srcCalendar=mapping.destinationCalendar, destCalendar=mapping.sourceCalendar
 *
 * The direction parameter controls which EventLinks are created/queried and which
 * sync token column is updated.
 *
 * For the INCREMENTAL path (syncToken !== null), a two-pass approach is used:
 * Pass 1 collects all events and counts real deletions; if the bulk-delete safety
 * threshold is tripped, the mapping is auto-paused and nothing is applied.
 * Pass 2 replays the buffered events through the normal per-event logic.
 *
 * The INITIAL path (syncToken === null) is unchanged.
 */
export async function runDirectionalSync(
  srcCalendar: Calendar,
  destCalendar: Calendar,
  srcProvider: CalendarProvider,
  destProvider: CalendarProvider,
  syncToken: string | null,
  direction: 'forward' | 'reverse',
  mappingId: string,
  repo: ReturnType<typeof createRepository>,
  result: SyncResult,
  config: SyncConfig,
  cycleStart: Date,
  safetyOverride = false,
  userId?: string,
  busyBlockType: BusyBlockType = 'default',
): Promise<DirectionalSyncOutcome> {
  // No sync token — run initial full-window scan for this direction
  if (syncToken === null) {
    const timeMin = cycleStart.toISOString();
    const timeMax = new Date(cycleStart.getTime() + config.window_days * 24 * 60 * 60 * 1000).toISOString();

    logger.info(
      { calendarId: srcCalendar.id, direction, timeMin, timeMax },
      'Starting initial directional sync',
    );

    // Build reconnect-dedup / Q1-drift maps: existing managed events in destination.
    // existingManagedBySourceId: keyed by calcloak_source_event_id (reconnect dedup + drift detection via sourceEventId)
    // existingManagedById: keyed by the event's own calendar ID (Q1 lookup by link.destinationEventId)
    const managedEvents = await destProvider.listManagedEvents({
      calendarId: destCalendar.externalId,
    });
    const existingManagedBySourceId = new Map<string, CalendarEvent>();
    const existingManagedById = new Map<string, CalendarEvent>();
    for (const managedEvent of managedEvents) {
      existingManagedById.set(managedEvent.id, managedEvent);
      if (managedEvent.sourceEventId) {
        existingManagedBySourceId.set(managedEvent.sourceEventId, managedEvent);
      }
    }

    let pageToken: string | undefined;
    let nextSyncToken: string | null = null;
    const createdBefore = result.created;
    let fetched = 0;

    do {
      const listResult = await srcProvider.listEvents({
        calendarId: srcCalendar.externalId,
        timeMin,
        timeMax,
        singleEvents: true,
        pageToken,
      });

      // Q5 prefetch: batch-fetch link maps for this page's event IDs before the per-event loop.
      const pageEventIds = listResult.events.map(e => e.id);
      const [pageSrcLinks, pageDestLinks] = await Promise.all([
        repo.getEventLinksBySourceIds(mappingId, direction, pageEventIds),
        userId !== undefined
          ? repo.getEventLinksByDestinationIds(userId, pageEventIds)
          : Promise.resolve([]),
      ]);
      const pageSrcLinkMap = new Map<string, EventLink>(pageSrcLinks.map(l => [l.sourceEventId, l]));
      const pageDestLinkSet = new Set<string>(pageDestLinks.map(l => l.destinationEventId));

      fetched += listResult.events.length;
      await processInitialSyncEvents(
        listResult.events,
        mappingId,
        destCalendar.externalId,
        destProvider,
        repo,
        result,
        config,
        initialSyncCreateLimit(config, createdBefore, fetched),
        direction,
        existingManagedBySourceId,
        existingManagedById,
        pageSrcLinkMap,
        pageDestLinkSet,
        busyBlockType,
      );

      nextSyncToken = listResult.nextSyncToken;
      pageToken = listResult.nextPageToken ?? undefined;
    }
    while (pageToken);

    if (!nextSyncToken) {
      logger.warn(
        { calendarId: srcCalendar.id, direction },
        'Initial directional sync did not return a nextSyncToken; token not stored',
      );
    }

    return { safetyTripped: false, newSyncToken: nextSyncToken };
  }

  // ---------------------------------------------------------------------------
  // INCREMENTAL SYNC — two-pass bulk-delete safety gate
  // ---------------------------------------------------------------------------

  // Pass 1: page through all listEvents pages and buffer events + nextSyncToken.
  // Count real deletions (cancelled events with an existing EventLink).
  // No provider writes in this pass.

  const bufferedEvents: CalendarEvent[] = [];
  let nextSyncToken: string | null = null;
  let tokenExpired = false;

  try {
    let pageToken: string | undefined;
    do {
      const listResult = await srcProvider.listEvents({
        calendarId: srcCalendar.externalId,
        syncToken,
        pageToken,
      });

      for (const event of listResult.events) {
        bufferedEvents.push(event);
        // Hard cap: abort if buffer grows beyond max_buffered_events to prevent OOM.
        if (bufferedEvents.length >= config.max_buffered_events) {
          logger.error(
            { mappingId, direction, buffered: bufferedEvents.length, max: config.max_buffered_events },
            'Circuit breaker tripped: incremental delta exceeds max_buffered_events',
          );
          throw new CircuitBreakerError(mappingId, bufferedEvents.length);
        }
      }

      nextSyncToken = listResult.nextSyncToken;
      pageToken = listResult.nextPageToken ?? undefined;
    }
    while (pageToken);
  }
  catch (err) {
    if (err instanceof CircuitBreakerError) {
      throw err;
    }
    if (err instanceof SyncTokenExpiredError) {
      logger.warn(
        { calendarId: srcCalendar.id, direction },
        'Sync token expired; clearing token for full re-sync on next cycle',
      );
      tokenExpired = true;
    }
    else if (err instanceof NotFoundError || err instanceof PermissionError) {
      // handleSourceListFailure owns these; re-throw unwrapped so it can attribute by resourceId
      throw err;
    }
    else {
      const code = classifyError(err);
      if (code === 'provider_error' || code === 'provider_unreachable') {
        // Retryable provider error on the delta path — wrap so scheduler can increment
        // per-calendar delta-failure counter and self-heal the deltaLink at threshold.
        throw new DeltaSyncFailedError(srcCalendar.id, direction, err);
      }
      // unknown / rate_limited / auth → existing handling, no token reset
      throw err;
    }
  }

  if (tokenExpired) {
    return { safetyTripped: false, newSyncToken: null };
  }

  // Q5 prefetch: batch-fetch link maps for all buffered event IDs before Pass-1 and Pass-2 loops.
  const bufferedEventIds = bufferedEvents.map(e => e.id);
  const [bufferedSrcLinks, bufferedDestLinks] = await Promise.all([
    repo.getEventLinksBySourceIds(mappingId, direction, bufferedEventIds),
    userId !== undefined
      ? repo.getEventLinksByDestinationIds(userId, bufferedEventIds)
      : Promise.resolve([]),
  ]);
  const bufferedSrcLinkMap = new Map<string, EventLink>(bufferedSrcLinks.map(l => [l.sourceEventId, l]));
  const bufferedDestLinkSet = new Set<string>(bufferedDestLinks.map(l => l.destinationEventId));

  // Count delta-cancellations: cancelled events that have an existing EventLink.
  // A cancelled recurring parent counts as 1 (not per-instance), but only when
  // an EventLink for that series exists in this direction.
  // Q5: tagged events with no EventLink are orphans — treat as real (count them if cancelled).
  let deltaDeletes = 0;
  for (const event of bufferedEvents) {
    if (event.isCalcloakManaged) {
      // Skip the delta-delete count only if we have proof Calcloak created it.
      if (bufferedSrcLinkMap.has(event.id) || bufferedDestLinkSet.has(event.id)) continue;
      // Orphan: no link → treat as real; fall through to normal cancellation counting.
    }
    if (event.status !== 'cancelled') continue;

    if (event.isRecurringParent) {
      // Count as 1 only when at least one instance link exists for this series
      const instanceLinks = await repo.getEventLinksByRecurringEventIdAndDirection(mappingId, event.id, direction);
      if (instanceLinks.length > 0) {
        deltaDeletes++;
      }
      continue;
    }

    const existingLink = bufferedSrcLinkMap.get(event.id);
    if (existingLink) {
      deltaDeletes++;
    }
  }

  // Evaluate the safety threshold — skipped on the one-shot resume bypass
  const eventLinkCount = await repo.countEventLinksByMappingAndDirection(mappingId, direction);
  const tripped
    = !safetyOverride
      && deltaDeletes >= SAFETY_MIN_DELETES
      && deltaDeletes >= SAFETY_DELETE_RATIO * eventLinkCount;

  if (tripped) {
    const percentage = eventLinkCount > 0 ? Math.round((deltaDeletes / eventLinkCount) * 100) : 100;
    logger.error(
      { mappingId, direction, deltaDeletes, eventLinkCount, percentage },
      'Q8 bulk-delete safety threshold tripped; auto-pausing mapping',
    );

    // Auto-pause the mapping — syncToken is NOT advanced (caller must not store it)
    await repo.pauseSyncMapping(mappingId, 'safety_threshold');

    // Sentry instrumentation for tuning from production data
    Sentry.captureMessage('Q8 bulk-delete safety threshold tripped', {
      level: 'warning',
      tags: { mapping_id: mappingId, direction },
      extra: { eventLinkCount, deltaDeletes, percentage },
    });

    return { safetyTripped: true, deltaDeletes, eventLinkCount };
  }

  // ---------------------------------------------------------------------------
  // Pass 2: replay buffered events through the normal per-event logic.
  // All existing behavior (handleDelete/Update/Create, recurring-parent,
  // staleness filter, transparency transition, Calcloak-managed skip,
  // CircuitBreakerError) is preserved exactly.
  // ---------------------------------------------------------------------------

  // Forward-window bounds — loop-invariant, hoisted out of the per-event loop.
  const timeMinMs = cycleStart.getTime();
  const timeMaxMs = timeMinMs + config.window_days * 24 * 60 * 60 * 1000;

  for (const event of bufferedEvents) {
    // Q5 loop prevention: skip only if an EventLink proves Calcloak created this event.
    if (event.isCalcloakManaged) {
      if (bufferedSrcLinkMap.has(event.id) || bufferedDestLinkSet.has(event.id)) {
        result.skipped++;
        continue;
      }
      // Orphan: tag present but no link anywhere — log and process as real.
      logger.warn(
        { sourceEventId: event.id, mappingId },
        'Q5: Calcloak-tagged source event has no EventLink (orphan); processing as real event',
      );
    }

    // Recurring parent events: expand instances and reconcile
    if (event.isRecurringParent) {
      try {
        await processRecurringParent(
          event,
          mappingId,
          srcCalendar.externalId,
          destCalendar.externalId,
          srcProvider,
          destProvider,
          repo,
          result,
          config,
          direction,
          cycleStart,
          userId,
          busyBlockType,
        );
      }
      catch (err) {
        if (err instanceof CircuitBreakerError) {
          throw err;
        }
        logger.error(
          { sourceEventId: event.id, err },
          'Failed to process recurring parent event',
        );
        result.errors++;
      }
      continue;
    }

    try {
      const existingLink = bufferedSrcLinkMap.get(event.id)
        ?? await repo.getEventLinkBySourceIdAndDirection(mappingId, event.id, direction);

      // Delete path: cancelled events
      if (event.status === 'cancelled') {
        if (existingLink) {
          await handleDeleteEvent(existingLink, mappingId, destCalendar.externalId, destProvider, repo, result);
        }
        else {
          logger.warn(
            { sourceEventId: event.id, mappingId },
            'Cancelled event has no EventLink; may have been previously cleaned up',
          );
          result.skipped++;
        }
        continue;
      }

      // Transparency transition: opaque -> transparent (treat as delete)
      if (event.transparency === 'transparent' && !config.sync_free_events) {
        if (existingLink) {
          await handleDeleteEvent(existingLink, mappingId, destCalendar.externalId, destProvider, repo, result);
        }
        else {
          result.skipped++;
        }
        continue;
      }

      // Staleness filter: skip creates and updates for events that ended
      // more than 24 hours ago. Deletes (handled above) are unconditional.
      if (isStaleEvent(event, cycleStart)) {
        result.skipped++;
        continue;
      }

      // Update path: EventLink exists
      if (existingLink) {
        // Event moved beyond the forward window — treat as a delete, not an update.
        // Condition: new start is beyond timeMax AND old start was within the window
        // (guards against phantom-deleting events whose link was created outside the window).
        const eventStartStr = getStartString(event);
        const eventStartMs = new Date(eventStartStr).getTime();
        const prevStartMs = new Date(existingLink.sourceStart).getTime();
        if (eventStartMs > timeMaxMs && prevStartMs >= timeMinMs && prevStartMs <= timeMaxMs) {
          await handleDeleteEvent(existingLink, mappingId, destCalendar.externalId, destProvider, repo, result);
          continue;
        }
        await handleUpdateEvent(event, existingLink, mappingId, destCalendar.externalId, destProvider, repo, result, config, busyBlockType);
        continue;
      }

      // Create path: new event
      await handleCreateEvent(event, mappingId, destCalendar.externalId, destProvider, repo, result, config.max_events_per_cycle, direction, busyBlockType);
    }
    catch (err) {
      if (err instanceof CircuitBreakerError) {
        throw err;
      }
      logger.error(
        { sourceEventId: event.id, err },
        'Failed to process event',
      );
      result.errors++;
    }
  }

  if (!nextSyncToken) {
    logger.warn(
      { calendarId: srcCalendar.id, direction },
      'API did not return a nextSyncToken on the final page; sync token not updated',
    );
  }

  return { safetyTripped: false, newSyncToken: nextSyncToken };
}

/**
 * Kept as an alias for backward compatibility with existing tests.
 * Delegates to runSyncMapping using the same provider for both source and destination.
 * Note: cycleStart is pinned inside runSyncMapping at invocation time.
 */
export async function syncMappingCreatePass(
  mapping: SyncMappingWithCalendars,
  provider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  config: SyncConfig,
  userId?: string,
): Promise<SyncResult> {
  return runSyncMapping(mapping, provider, provider, repo, config, undefined, userId);
}

export async function runSyncMapping(
  mapping: SyncMappingWithCalendars,
  srcProvider: CalendarProvider,
  destProvider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  config: SyncConfig,
  db?: Db,
  userId?: string,
): Promise<SyncMappingResult> {
  // Defense-in-depth: skip paused mappings even if passed directly (webhook/manual path).
  // The eligibility query already excludes paused mappings, so this is a safety net.
  if (mapping.pausedAt != null) {
    logger.info({ mappingId: mapping.id }, 'Skipping paused mapping');
    const empty: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    return buildMappingResult(empty, { ...empty });
  }

  const cycleStart = new Date();

  const forwardResult: SyncResult = {
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: 0,
    reused: 0,
    restored: 0,
    reverted: 0,
  };

  const reverseResult: SyncResult = {
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: 0,
    reused: 0,
    restored: 0,
    reverted: 0,
  };

  const sourceCalendar = mapping.sourceCalendar;
  const syncToken = sourceCalendar.syncToken;

  if (syncToken === null) {
    await runInitialSync(mapping, srcProvider, destProvider, repo, forwardResult, config, cycleStart, 'forward', db, userId);

    // For bidirectional mappings, also run the reverse initial scan when there is no
    // reverse token yet. Without this, a brand-new bidirectional mapping would skip
    // the reverse direction entirely on the first cycle.
    if (mapping.bidirectional) {
      const mappingBusyBlockType: BusyBlockType = (mapping.busyBlockType as BusyBlockType | undefined) ?? 'default';
      const reverseOutcome = await runDirectionalSync(
        mapping.destinationCalendar,
        mapping.sourceCalendar,
        destProvider,
        srcProvider,
        mapping.reverseSyncToken,
        'reverse',
        mapping.id,
        repo,
        reverseResult,
        config,
        cycleStart,
        false,
        userId,
        mappingBusyBlockType,
      );

      // Safety gate cannot trip on the initial path (syncToken===null goes through initial scan)
      // but we extract the token for correctness via the discriminated union.
      const reverseToken = reverseOutcome.safetyTripped ? null : reverseOutcome.newSyncToken;

      if (reverseToken !== null) {
        await repo.updateSyncMappingReverseSyncToken(mapping.id, reverseToken);
      }
      else if (mapping.reverseSyncToken === null) {
        logger.warn(
          { mappingId: mapping.id },
          'Reverse initial scan did not return a nextSyncToken; reverse sync token not stored',
        );
      }
    }

    return buildMappingResult(forwardResult, reverseResult);
  }

  // Consume the one-shot safety override atomically upfront so that a mid-cycle crash
  // leaves the flag already cleared — next cycle re-evaluates normally (safe: stays paused
  // if still a mass-delete). Apply the same override to BOTH directions so a reverse-trip
  // resume is not re-tripped on the very next cycle.
  const safetyOverride = await repo.consumeSafetyOverride(mapping.id);
  const syncBusyBlockType: BusyBlockType = (mapping.busyBlockType as BusyBlockType | undefined) ?? 'default';
  const forwardOutcome = await runDirectionalSync(
    mapping.sourceCalendar,
    mapping.destinationCalendar,
    srcProvider,
    destProvider,
    syncToken,
    'forward',
    mapping.id,
    repo,
    forwardResult,
    config,
    cycleStart,
    safetyOverride,
    userId,
    syncBusyBlockType,
  );

  if (forwardOutcome.safetyTripped) {
    // Mapping is now paused — do not advance token, do not run reverse
    logger.info({ mappingId: mapping.id }, 'Forward sync tripped safety threshold; mapping auto-paused');
    return buildMappingResult(forwardResult, reverseResult, { ...forwardOutcome, direction: 'forward' });
  }

  // Persist forward sync token
  if (forwardOutcome.newSyncToken !== null) {
    await repo.updateCalendarSyncToken(mapping.sourceCalendar.id, forwardOutcome.newSyncToken);
  }
  else {
    // Token expired — clear it so next cycle does a full re-scan
    await repo.updateCalendarSyncToken(mapping.sourceCalendar.id, null);
  }

  await repo.updateCalendarLastSynced(mapping.sourceCalendar.id);

  // Reverse sync (bidirectional mappings only)
  if (mapping.bidirectional) {
    const reverseOutcome = await runDirectionalSync(
      mapping.destinationCalendar,
      mapping.sourceCalendar,
      destProvider,
      srcProvider,
      mapping.reverseSyncToken,
      'reverse',
      mapping.id,
      repo,
      reverseResult,
      config,
      cycleStart,
      safetyOverride,
      userId,
      syncBusyBlockType,
    );

    if (reverseOutcome.safetyTripped) {
      logger.info({ mappingId: mapping.id }, 'Reverse sync tripped safety threshold; mapping auto-paused');
      return buildMappingResult(forwardResult, reverseResult, { ...reverseOutcome, direction: 'reverse' });
    }

    if (reverseOutcome.newSyncToken !== null) {
      await repo.updateSyncMappingReverseSyncToken(mapping.id, reverseOutcome.newSyncToken);
    }
    else if (mapping.reverseSyncToken !== null) {
      // Token expired — clear it so next cycle does a full re-scan
      await repo.updateSyncMappingReverseSyncToken(mapping.id, null);
    }
    else {
      logger.warn(
        { mappingId: mapping.id },
        'Reverse sync did not return a nextSyncToken; reverse sync token not stored',
      );
    }
  }

  return buildMappingResult(forwardResult, reverseResult);
}

function buildMappingResult(
  forward: SyncResult,
  reverse: SyncResult,
  trip?: Extract<DirectionalSyncOutcome, { safetyTripped: true }> & { direction: string },
): SyncMappingResult {
  return {
    created: forward.created + reverse.created,
    updated: forward.updated + reverse.updated,
    deleted: forward.deleted + reverse.deleted,
    skipped: forward.skipped + reverse.skipped,
    errors: forward.errors + reverse.errors,
    reused: forward.reused + reverse.reused,
    restored: forward.restored + reverse.restored,
    reverted: forward.reverted + reverse.reverted,
    forwardResult: forward,
    reverseResult: reverse,
    ...(trip
      ? { safetyTripped: { direction: trip.direction, deltaDeletes: trip.deltaDeletes, eventLinkCount: trip.eventLinkCount } }
      : {}),
  };
}
