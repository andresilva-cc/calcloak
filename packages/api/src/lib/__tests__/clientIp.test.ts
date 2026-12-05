import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getClientIp, getClientIpOrNull } from '../clientIp.js';

// Helper: create a Hono context with the given headers, capture it, return it.
async function makeContext(headers: Record<string, string> = {}) {
  const app = new Hono();
  let ctx: Parameters<typeof getClientIp>[0] | undefined;
  app.get('/test', (c) => {
    ctx = c;
    return c.text('ok');
  });
  await app.request('/test', { headers });
  return ctx!;
}

describe('getClientIp / getClientIpOrNull — trusted proxy model', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // ─── getClientIpOrNull ──────────────────────────────────────────────────────

  describe('getClientIpOrNull', () => {
    it('returns null when X-Forwarded-For header is absent', async () => {
      const c = await makeContext({});
      expect(getClientIpOrNull(c)).toBeNull();
    });

    it('returns the single IP when only one value is present', async () => {
      const c = await makeContext({ 'X-Forwarded-For': '1.2.3.4' });
      expect(getClientIpOrNull(c)).toBe('1.2.3.4');
    });

    it('returns the rightmost IP (proxy-appended) when multiple values are present', async () => {
      const c = await makeContext({ 'X-Forwarded-For': '10.0.0.1, 172.16.0.1, 1.2.3.4' });
      expect(getClientIpOrNull(c)).toBe('1.2.3.4');
    });

    it('trims whitespace around IP values', async () => {
      const c = await makeContext({ 'X-Forwarded-For': '  10.0.0.1 ,  1.2.3.4  ' });
      expect(getClientIpOrNull(c)).toBe('1.2.3.4');
    });
  });

  // ─── getClientIp ───────────────────────────────────────────────────────────

  describe('getClientIp', () => {
    it('returns "unknown" when X-Forwarded-For header is absent', async () => {
      const c = await makeContext({});
      expect(getClientIp(c)).toBe('unknown');
    });

    it('returns the single IP when only one value is present', async () => {
      const c = await makeContext({ 'X-Forwarded-For': '5.6.7.8' });
      expect(getClientIp(c)).toBe('5.6.7.8');
    });

    it('returns the rightmost IP (proxy-appended) when multiple values are present', async () => {
      const c = await makeContext({ 'X-Forwarded-For': '192.168.1.1, 10.0.0.1, 5.6.7.8' });
      expect(getClientIp(c)).toBe('5.6.7.8');
    });
  });

  // ─── Security: spoofing resistance ─────────────────────────────────────────

  describe('spoofing resistance', () => {
    it('attacker prepending a spoofed IP does NOT change the derived client IP', async () => {
      // Attacker sends X-Forwarded-For: attacker-controlled-ip
      // The trusted proxy appends the real connecting IP.
      // Result header: "attacker-ip, real-client-ip"
      // The derived IP must be the rightmost (real-client-ip), never the leftmost (attacker-ip).
      const realClientIp = '5.6.7.8';
      const attackerIp = '1.1.1.1';

      const spoofed = await makeContext({ 'X-Forwarded-For': `${attackerIp}, ${realClientIp}` });
      const legitimate = await makeContext({ 'X-Forwarded-For': realClientIp });

      expect(getClientIp(spoofed)).toBe(realClientIp);
      expect(getClientIp(legitimate)).toBe(realClientIp);
      // Both cases yield the same bucket — the spoof had no effect.
      expect(getClientIp(spoofed)).toBe(getClientIp(legitimate));
    });

    it('attacker prepending multiple spoofed IPs does NOT change the derived client IP', async () => {
      const realClientIp = '9.8.7.6';
      const c = await makeContext({ 'X-Forwarded-For': `fake1, fake2, fake3, ${realClientIp}` });
      expect(getClientIp(c)).toBe(realClientIp);
    });

    it('leftmost IP is never used (it is always attacker-controllable)', async () => {
      const c = await makeContext({ 'X-Forwarded-For': 'evil.ip, real.client' });
      expect(getClientIp(c)).not.toBe('evil.ip');
      expect(getClientIp(c)).toBe('real.client');
    });
  });

  // ─── TRUSTED_PROXY_COUNT ───────────────────────────────────────────────────

  describe('TRUSTED_PROXY_COUNT', () => {
    it('with 2 proxies, takes the second entry from the right', async () => {
      vi.stubEnv('TRUSTED_PROXY_COUNT', '2');
      const c = await makeContext({ 'X-Forwarded-For': 'fake, 5.6.7.8, 10.0.0.2' });
      expect(getClientIpOrNull(c)).toBe('5.6.7.8');
    });

    it('with 0 proxies, ignores X-Forwarded-For entirely', async () => {
      vi.stubEnv('TRUSTED_PROXY_COUNT', '0');
      const c = await makeContext({ 'X-Forwarded-For': '1.1.1.1' });
      expect(getClientIpOrNull(c)).toBeNull();
    });

    it('falls back to 1 for invalid values', async () => {
      vi.stubEnv('TRUSTED_PROXY_COUNT', 'abc');
      const c = await makeContext({ 'X-Forwarded-For': '1.1.1.1, 5.6.7.8' });
      expect(getClientIpOrNull(c)).toBe('5.6.7.8');
    });
  });
});
