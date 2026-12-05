import { describe, expect, it } from 'vitest';

import { buildContentSecurityPolicy } from './csp';

function connectSrc(csp: string): string {
  return csp.split('; ').find(d => d.startsWith('connect-src')) ?? '';
}

describe('buildContentSecurityPolicy', () => {
  it('allows the API origin from an absolute VITE_API_BASE_URL', () => {
    const csp = buildContentSecurityPolicy('https://api.calcloak.com/');
    expect(connectSrc(csp)).toBe('connect-src \'self\' https://api.calcloak.com https://*.ingest.sentry.io https://*.ingest.us.sentry.io');
  });

  it('drops the path and keeps a non-default port', () => {
    expect(connectSrc(buildContentSecurityPolicy('http://localhost:3000/v1'))).toContain('http://localhost:3000 ');
  });

  it('adds nothing extra for a relative or missing API URL', () => {
    for (const value of ['/api', '', undefined]) {
      expect(connectSrc(buildContentSecurityPolicy(value))).toBe('connect-src \'self\' https://*.ingest.sentry.io https://*.ingest.us.sentry.io');
    }
  });

  it('ignores non-http schemes', () => {
    expect(connectSrc(buildContentSecurityPolicy('javascript:alert(1)'))).not.toContain('javascript');
  });

  it('keeps the rest of the policy locked down', () => {
    const csp = buildContentSecurityPolicy('https://api.calcloak.com');
    expect(csp).toContain('default-src \'self\'');
    expect(csp).toContain('base-uri \'self\'');
    expect(csp).toContain('form-action \'self\'');
  });
});
