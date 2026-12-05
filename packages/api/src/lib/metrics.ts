/**
 * In-process RED metrics registry (Rate / Errors / Duration).
 * Hand-rolled — no external dependency. Resets on process restart (acceptable for v1).
 *
 * Thread-safety: Node.js is single-threaded for JavaScript; no locks needed.
 */

/** Maximum number of duration samples retained per route. Percentiles are over this window. */
const MAX_SAMPLES = 1000;

interface CounterEntry {
  route: string;
  method: string;
  status: number;
  count: number;
}

interface DurationEntry {
  route: string;
  method: string;
  count: number;
  sum: number;
  /** Last MAX_SAMPLES durations in ms, kept for percentile computation. */
  samples: number[];
}

const counters = new Map<string, CounterEntry>();
const durations = new Map<string, DurationEntry>();

function counterKey(route: string, method: string, status: number): string {
  return `${method}|${route}|${status}`;
}

function durationKey(route: string, method: string): string {
  return `${method}|${route}`;
}

export function incrementCounter(route: string, method: string, status: number): void {
  const key = counterKey(route, method, status);
  const entry = counters.get(key);
  if (entry) {
    entry.count += 1;
  }
  else {
    counters.set(key, { route, method, status, count: 1 });
  }
}

export function recordDuration(route: string, method: string, durationMs: number): void {
  const key = durationKey(route, method);
  const entry = durations.get(key);
  if (entry) {
    entry.count += 1;
    entry.sum += durationMs;
    entry.samples.push(durationMs);
    if (entry.samples.length > MAX_SAMPLES) {
      entry.samples.shift();
    }
  }
  else {
    durations.set(key, { route, method, count: 1, sum: durationMs, samples: [durationMs] });
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)] ?? 0;
}

export interface MetricsSnapshot {
  requests: Array<{ route: string; method: string; status: number; count: number }>;
  durations: Array<{
    route: string;
    method: string;
    count: number;
    p50: number;
    p95: number;
    max: number;
  }>;
}

export function getSnapshot(): MetricsSnapshot {
  const requests = Array.from(counters.values()).map(e => ({
    route: e.route,
    method: e.method,
    status: e.status,
    count: e.count,
  }));

  const durationRows = Array.from(durations.values()).map((e) => {
    const sorted = [...e.samples].sort((a, b) => a - b);
    return {
      route: e.route,
      method: e.method,
      count: e.count,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      max: sorted[sorted.length - 1] ?? 0,
    };
  });

  return { requests, durations: durationRows };
}

/** Exported for test isolation only — resets all metrics state. */
export function _resetMetrics(): void {
  counters.clear();
  durations.clear();
}
