import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VALID_SECRET = 'a'.repeat(32);

describe('jwt', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('signAccessToken', () => {
    it('returns a JWT string', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { signAccessToken } = await import('../jwt.js');
      const token = await signAccessToken('user-123', 'user');
      expect(typeof token).toBe('string');
      expect(token.split('.')).toHaveLength(3);
    });

    it('throws when JWT_SECRET is shorter than 32 characters', async () => {
      vi.stubEnv('JWT_SECRET', 'short');
      const { signAccessToken } = await import('../jwt.js');
      await expect(signAccessToken('user-123', 'user')).rejects.toThrow(
        /JWT_SECRET must be at least 32 characters/,
      );
    });

    it('throws when JWT_SECRET is not set', async () => {
      vi.stubEnv('JWT_SECRET', undefined as unknown as string);
      const { signAccessToken } = await import('../jwt.js');
      await expect(signAccessToken('user-123', 'user')).rejects.toThrow(
        /JWT_SECRET must be at least 32 characters/,
      );
    });

    it('includes userId and role in token claims', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { signAccessToken, verifyAccessToken } = await import('../jwt.js');
      const token = await signAccessToken('user-abc', 'admin');
      const payload = await verifyAccessToken(token);
      expect(payload.userId).toBe('user-abc');
      expect(payload.role).toBe('admin');
    });
  });

  describe('verifyAccessToken', () => {
    it('successfully verifies a valid token', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { signAccessToken, verifyAccessToken } = await import('../jwt.js');
      const token = await signAccessToken('user-123', 'user');
      const payload = await verifyAccessToken(token);
      expect(payload.userId).toBe('user-123');
      expect(payload.role).toBe('user');
    });

    it('throws on a tampered token', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { signAccessToken, verifyAccessToken } = await import('../jwt.js');
      const token = await signAccessToken('user-123', 'user');
      const parts = token.split('.');
      const tampered = `${parts[0]}.${parts[1]}x.${parts[2]}`;
      await expect(verifyAccessToken(tampered)).rejects.toThrow();
    });

    it('throws on an expired token', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      // Import jose to sign an already-expired token
      const { SignJWT } = await import('jose');
      const { verifyAccessToken } = await import('../jwt.js');
      const secret = new TextEncoder().encode(VALID_SECRET);
      const expiredToken = await new SignJWT({ userId: 'user-123', role: 'user' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
        .setExpirationTime(Math.floor(Date.now() / 1000) - 1800)
        .sign(secret);
      await expect(verifyAccessToken(expiredToken)).rejects.toThrow();
    });

    it('throws when JWT_SECRET is shorter than 32 characters', async () => {
      vi.stubEnv('JWT_SECRET', 'short');
      const { verifyAccessToken } = await import('../jwt.js');
      await expect(verifyAccessToken('sometoken')).rejects.toThrow(
        /JWT_SECRET must be at least 32 characters/,
      );
    });
  });

  describe('algorithm + issuer pinning', () => {
    it('verifyAccessToken rejects a token signed without an issuer claim', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { SignJWT } = await import('jose');
      const { verifyAccessToken } = await import('../jwt.js');
      const secret = new TextEncoder().encode(VALID_SECRET);
      // Sign WITHOUT setIssuer — verifyAccessToken must reject it
      const noIssuerToken = await new SignJWT({ userId: 'user-123', role: 'user' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(secret);
      await expect(verifyAccessToken(noIssuerToken)).rejects.toThrow();
    });

    it('verifyAccessToken rejects a token with a wrong issuer', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { SignJWT } = await import('jose');
      const { verifyAccessToken } = await import('../jwt.js');
      const secret = new TextEncoder().encode(VALID_SECRET);
      const wrongIssuerToken = await new SignJWT({ userId: 'user-123', role: 'user' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setIssuer('evil-issuer')
        .setExpirationTime('15m')
        .sign(secret);
      await expect(verifyAccessToken(wrongIssuerToken)).rejects.toThrow();
    });

    it('verifyAccessToken rejects a genuinely unsigned alg:none token (UnsecuredJWT)', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      // UnsecuredJWT produces a real alg:none token per RFC 7519 §6 — no signature, empty third segment.
      // This test would FAIL if the `algorithms: ['HS256']` constraint were removed from verifyAccessToken,
      // because jose would then accept alg:none tokens and the assertion would not throw.
      const { UnsecuredJWT } = await import('jose');
      const { verifyAccessToken, TOKEN_ISSUER } = await import('../jwt.js');
      const noneToken = new UnsecuredJWT({ userId: 'user-123', role: 'user' })
        .setIssuedAt()
        .setIssuer(TOKEN_ISSUER)
        .setExpirationTime('15m')
        .encode();
      await expect(verifyAccessToken(noneToken)).rejects.toThrow();
    });

    it('signAccessToken produces a token that verifyAccessToken accepts', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { signAccessToken, verifyAccessToken } = await import('../jwt.js');
      const token = await signAccessToken('user-999', 'user');
      const payload = await verifyAccessToken(token);
      expect(payload.userId).toBe('user-999');
      expect(payload.role).toBe('user');
    });
  });

  describe('reset token issuer pinning', () => {
    it('jwtVerify rejects a reset token signed without an issuer', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { SignJWT, jwtVerify } = await import('jose');
      const { TOKEN_ISSUER } = await import('../jwt.js');
      const secret = new TextEncoder().encode(VALID_SECRET);
      const noIssuerToken = await new SignJWT({ purpose: 'password-reset' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setSubject('user-123')
        .setExpirationTime('1h')
        .sign(secret);
      await expect(
        jwtVerify(noIssuerToken, secret, { algorithms: ['HS256'], issuer: TOKEN_ISSUER }),
      ).rejects.toThrow();
    });

    it('jwtVerify rejects a reset token with a wrong issuer', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { SignJWT, jwtVerify } = await import('jose');
      const { TOKEN_ISSUER } = await import('../jwt.js');
      const secret = new TextEncoder().encode(VALID_SECRET);
      const wrongIssuerToken = await new SignJWT({ purpose: 'password-reset' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setIssuer('wrong-issuer')
        .setSubject('user-123')
        .setExpirationTime('1h')
        .sign(secret);
      await expect(
        jwtVerify(wrongIssuerToken, secret, { algorithms: ['HS256'], issuer: TOKEN_ISSUER }),
      ).rejects.toThrow();
    });

    it('jwtVerify accepts a reset token with the correct issuer', async () => {
      vi.stubEnv('JWT_SECRET', VALID_SECRET);
      const { SignJWT, jwtVerify } = await import('jose');
      const { TOKEN_ISSUER } = await import('../jwt.js');
      const secret = new TextEncoder().encode(VALID_SECRET);
      const validToken = await new SignJWT({ purpose: 'password-reset' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setIssuer(TOKEN_ISSUER)
        .setSubject('user-123')
        .setExpirationTime('1h')
        .sign(secret);
      const { payload } = await jwtVerify(validToken, secret, { algorithms: ['HS256'], issuer: TOKEN_ISSUER });
      expect(payload['purpose']).toBe('password-reset');
      expect(payload['sub']).toBe('user-123');
    });
  });
});
