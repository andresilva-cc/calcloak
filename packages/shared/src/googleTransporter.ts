import { Gaxios } from 'gaxios';
import { OAuth2Client } from 'google-auth-library';

// node-fetch (gaxios' default fetchImplementation) deterministically fails Google's gzip
// token-endpoint responses with ERR_STREAM_PREMATURE_CLOSE; native fetch does not. There is
// no global gaxios override — OAuth2Client owns its own transporter — so apply this per-client.
// Trade-off: bypasses gaxios's built-in HTTPS_PROXY/HTTP_PROXY and mTLS `agent` support — revisit if/when O.27 (self-hosting proxy support) is implemented.
export function useNativeFetchTransporter<T extends OAuth2Client>(client: T): T {
  client.transporter = new Gaxios({ fetchImplementation: globalThis.fetch });
  return client;
}

// Single choke point for Google OAuth2Client construction — every call site must go
// through this (not `new OAuth2Client(...)` directly) so the native-fetch transporter
// can never be forgotten.
export function createGoogleOAuthClient(clientId: string, clientSecret: string, redirectUri?: string): OAuth2Client {
  return useNativeFetchTransporter(new OAuth2Client(clientId, clientSecret, redirectUri));
}
