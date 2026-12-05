// Load-bearing re-export shim: webhooks.ts and its tests mock this path
// (vi.mock('../../observability/webhook-metrics.js', ...)). Do NOT remove or
// redirect without updating webhooks.ts imports and the test mock target.
export { incrementWebhookArrival, sumWebhookArrivals, WEBHOOK_ARRIVAL_WINDOW_MINUTES } from '@calcloak/shared/observability/webhook-metrics';
