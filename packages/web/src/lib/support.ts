// Instance-operator links. Each is optional and set at build time; when unset,
// the matching link is hidden rather than pointing somewhere that doesn't exist.
function readEnv(key: 'VITE_SUPPORT_EMAIL' | 'VITE_TERMS_URL' | 'VITE_PRIVACY_URL'): string | null {
  const value = (import.meta.env[key] as string | undefined)?.trim();
  return value ? value : null;
}

export function getSupportMailto(): string | null {
  const email = readEnv('VITE_SUPPORT_EMAIL');
  return email ? `mailto:${email}` : null;
}

export function getTermsUrl(): string | null {
  return readEnv('VITE_TERMS_URL');
}

export function getPrivacyUrl(): string | null {
  return readEnv('VITE_PRIVACY_URL');
}
