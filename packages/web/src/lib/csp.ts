const SENTRY_INGEST = ['https://*.ingest.sentry.io', 'https://*.ingest.us.sentry.io'];

// Relative or missing API URLs are same-origin, which 'self' already covers.
function apiOrigin(apiBaseUrl: string | undefined): string | null {
  if (!apiBaseUrl) return null;
  try {
    const url = new URL(apiBaseUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  }
  catch {
    return null;
  }
}

export function buildContentSecurityPolicy(apiBaseUrl: string | undefined): string {
  const connectSrc = ['\'self\'', apiOrigin(apiBaseUrl), ...SENTRY_INGEST].filter(Boolean).join(' ');
  return [
    'default-src \'self\'',
    'script-src \'self\' https://va.vercel-scripts.com',
    'style-src \'self\' \'unsafe-inline\'',
    'font-src \'self\'',
    `connect-src ${connectSrc}`,
    'worker-src \'self\' blob:',
    'base-uri \'self\'',
    'form-action \'self\'',
  ].join('; ');
}
