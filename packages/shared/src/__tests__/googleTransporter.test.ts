import { Gaxios } from 'gaxios';
import { OAuth2Client } from 'google-auth-library';
import { describe, expect, it } from 'vitest';

import { createGoogleOAuthClient, useNativeFetchTransporter } from '../googleTransporter.js';

describe('useNativeFetchTransporter', () => {
  it('sets a Gaxios transporter backed by native fetch', () => {
    const client = new OAuth2Client('client-id', 'client-secret');

    const result = useNativeFetchTransporter(client);

    expect(result).toBe(client);
    expect(client.transporter).toBeInstanceOf(Gaxios);
    expect((client.transporter as Gaxios).defaults.fetchImplementation).toBe(globalThis.fetch);
  });

  it('overrides the default node-fetch-backed transporter', () => {
    const client = new OAuth2Client('client-id', 'client-secret');
    const defaultTransporter = client.transporter;

    useNativeFetchTransporter(client);

    expect(client.transporter).not.toBe(defaultTransporter);
  });
});

describe('createGoogleOAuthClient', () => {
  it('returns an OAuth2Client with a native-fetch transporter', () => {
    const client = createGoogleOAuthClient('client-id', 'client-secret', 'https://example.com/callback');

    expect(client).toBeInstanceOf(OAuth2Client);
    expect(client.transporter).toBeInstanceOf(Gaxios);
    expect((client.transporter as Gaxios).defaults.fetchImplementation).toBe(globalThis.fetch);
  });

  it('works without a redirectUri', () => {
    const client = createGoogleOAuthClient('client-id', 'client-secret');

    expect(client).toBeInstanceOf(OAuth2Client);
    expect(client.transporter).toBeInstanceOf(Gaxios);
  });
});
