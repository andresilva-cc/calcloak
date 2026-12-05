export class CircuitBreakerError extends Error {
  constructor(mappingId: string, count: number) {
    super(`Circuit breaker tripped for mapping ${mappingId}: created ${String(count)} events, exceeding max_events_per_cycle`);
    this.name = 'CircuitBreakerError';
  }
}
