// disposable-email-domains is a static JSON array of blocked domain strings.
// Pure function: no async, no Redis, no network — O(1) Set lookup after module load.
// Using a static list instead of a live API avoids per-request latency and
// external dependency at the cost of occasional staleness (acceptable at this scale).
import blocklist from 'disposable-email-domains';

const BLOCKED_DOMAINS = new Set(blocklist);

/**
 * Returns true if the email's domain is a known disposable/throwaway provider.
 * Input is assumed to be a valid email (format already validated by the caller).
 */
export function isDisposableEmail(email: string): boolean {
  const atIdx = email.lastIndexOf('@');
  if (atIdx === -1) return false;
  const domain = email.slice(atIdx + 1).toLowerCase();
  return BLOCKED_DOMAINS.has(domain);
}
