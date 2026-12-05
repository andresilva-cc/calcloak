export const SYNC_ERROR_KEY_MAP: Record<string, string> = {
  auth_expired: 'sync_errors.auth_expired',
  permission_denied: 'sync_errors.permission_denied',
  calendar_not_found: 'sync_errors.calendar_not_found',
  rate_limited: 'sync_errors.rate_limited',
  provider_unreachable: 'sync_errors.provider_unreachable',
  provider_error: 'sync_errors.provider_error',
  unknown_error: 'sync_errors.unknown_error',
  cleanup_partial_failure: 'sync_errors.cleanup_partial_failure',
  circuit_breaker: 'sync_errors.circuit_breaker',
};
