import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getRedis } from '@calcloak/shared/redis';

import type { getDb } from '@calcloak/shared/db';
import { sessions, users } from '@calcloak/shared/schema';

import { consumeMagicOtp, consumeMagicToken, createMagicToken } from '../auth/magicToken.js';
import { signAccessToken } from '../auth/jwt.js';
import { createSession, deleteSession, rotateSession } from '../auth/sessions.js';
import { findOrCreateUser } from '../auth/users.js';
import { authMiddleware } from '../middleware/auth.js';
import { ErrorCode } from '../middleware/errorHandler.js';
import { auditEvent, AuditEventType } from '../lib/audit.js';
import { clearAttempts, isBlocked, recordFailedAttempt } from '../lib/authAttempts.js';
import { checkMagicLinkEmailLimit, checkMagicLinkIpLimit, checkVerifyIpLimit } from '../lib/magicLinkAttempts.js';
import { getClientIp } from '../lib/clientIp.js';
import { isDisposableEmail } from '../lib/disposableEmail.js';
import { isInviteOnlyRegistration } from '../lib/inviteOnly.js';
import { logger } from '../lib/logger.js';
import { isValidEmail } from '../lib/validation.js';
import { requireRedisUrl } from '../lib/redis.js';
import { sendEmail } from '@calcloak/shared/email';
import { buildMagicLinkEmail } from '../email/render.js';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

export const authRouter = new Hono<{ Variables: AppVariables }>();

// A user whose account deletion is in progress must not get a new session.
function accountDeletionInProgress(c: Context<{ Variables: AppVariables }>, userId: string, db: Db): Response {
  void auditEvent(c, { userId, eventType: AuditEventType.LOGIN_FAILED, metadata: { reason: 'account_deletion_in_progress' } }, db);
  clearNonceCookie(c);
  return c.json(
    { error: { code: ErrorCode.FORBIDDEN, message: 'This account is being deleted.', status: 403 } },
    403,
  );
}

function isProduction(): boolean {
  return process.env['NODE_ENV'] === 'production';
}

function setRefreshCookie(c: Parameters<typeof setCookie>[0], sessionId: string): void {
  const prod = isProduction();
  setCookie(c, 'refresh_token', sessionId, {
    httpOnly: true,
    secure: prod,
    sameSite: prod ? 'Strict' : 'Lax',
    maxAge: 604800,
    path: '/',
  });
}

function clearRefreshCookie(c: Parameters<typeof setCookie>[0]): void {
  const prod = isProduction();
  setCookie(c, 'refresh_token', '', {
    httpOnly: true,
    secure: prod,
    sameSite: prod ? 'Strict' : 'Lax',
    maxAge: 0,
    path: '/',
  });
}

function setNonceCookie(c: Parameters<typeof setCookie>[0], nonce: string): void {
  const prod = isProduction();
  setCookie(c, 'ml_nonce', nonce, {
    httpOnly: true,
    secure: prod,
    // SameSite=Lax so the cookie survives the email-client redirect (cross-site GET)
    sameSite: 'Lax',
    maxAge: 1200, // 20 min (slightly longer than token TTL to handle clock skew)
    path: '/',
  });
}

function clearNonceCookie(c: Parameters<typeof setCookie>[0]): void {
  deleteCookie(c, 'ml_nonce', { path: '/' });
}

// GET /v1/auth/config — public, no authentication required
authRouter.get('/config', (c) => {
  const inviteOnly = isInviteOnlyRegistration();
  c.header('Cache-Control', 'private, max-age=300');
  return c.json({ inviteOnly });
});

// POST /v1/auth/magic-link
// Unified sign-in/sign-up: sends a magic-link email for any valid address.
// Enumeration-safe: identical work + response for known and unknown emails.
authRouter.post('/magic-link', async (c) => {
  const clientIp = getClientIp(c);
  const redis = getRedis(requireRedisUrl());

  let body: unknown;
  try {
    body = await c.req.json();
  }
  catch (err) {
    logger.warn({ err, bodyLength: c.req.header('Content-Length') }, 'magic-link: invalid JSON body');
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid JSON body', status: 400 } },
      400,
    );
  }

  if (typeof body !== 'object' || body === null) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Request body must be an object', status: 400 } },
      400,
    );
  }

  const { email } = body as Record<string, unknown>;

  // Email format validation: not a secret — 400 is safe here
  if (typeof email !== 'string' || !isValidEmail(email)) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'email must be a valid email address', status: 400 } },
      400,
    );
  }

  // Per-IP rate limit (5 per 10 min)
  const ipAllowed = await checkMagicLinkIpLimit(redis, clientIp);
  if (!ipAllowed) {
    return c.json(
      { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests. Try again later.', status: 429 } },
      429,
    );
  }

  // Per-email rate limit (3 per 10 min)
  const emailAllowed = await checkMagicLinkEmailLimit(redis, email);
  if (!emailAllowed) {
    return c.json(
      { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests. Try again later.', status: 429 } },
      429,
    );
  }

  // Disposable-email check: silently skip token creation and email sending for
  // throwaway domains to prevent resource allocation for throwaway addresses.
  // DESIGN CHOICE: return the same 200 "Check your email" response — revealing
  // "disposable blocked" differently would be an enumeration vector. The uniform
  // response leaks nothing about whether the domain was on the blocklist.
  if (isDisposableEmail(email)) {
    logger.debug({ domain: email.split('@')[1] }, 'magic-link: disposable domain — skipping');
    return c.json({ message: 'Check your email for a sign-in link.' }, 200);
  }

  const db = c.get('db');

  // Constant-work: look up user but always call createMagicToken regardless of result.
  const rows = await db.select().from(users).where(eq(users.email, email));
  const existingUser = rows[0];

  // Always create the token (same Redis work for known and unknown emails)
  const { rawToken, nonce, otp } = await createMagicToken(redis, email);

  // Set browser-nonce cookie — used to bind the link-click to the originating browser
  setNonceCookie(c, nonce);

  // Fire-and-forget: send magic-link email. No-ops without Resend env.
  const magicLinkUrl = `${process.env['WEB_BASE_URL'] ?? ''}/auth/callback?token=${rawToken}`;
  const magicEmail = buildMagicLinkEmail(existingUser?.locale ?? null, { magicLinkUrl, otp });
  void sendEmail({ to: email, subject: magicEmail.subject, react: magicEmail.react });

  // Local self-hosting without an email provider: print the sign-in link so the
  // operator can still log in. Never in production (the link is a credential).
  if (!isProduction() && !(process.env['RESEND_API_KEY'] && process.env['EMAIL_FROM'])) {
    logger.warn(`magic-link (email not configured, dev only): ${magicLinkUrl} — code ${otp}`);
  }

  // Audit — fire-and-forget (non-fatal)
  void auditEvent(
    c,
    { userId: existingUser?.id ?? null, eventType: AuditEventType.MAGIC_LINK_REQUESTED },
    db,
  );

  // OTP is NOT logged — it is a credential; stripped here and redacted in PINO_REDACT
  logger.debug({ email: email.slice(0, 3) + '***' }, 'magic-link: token issued');

  return c.json({ message: 'Check your email for a sign-in link.' }, 200);
});

// POST /v1/auth/verify
// Accepts { token } (link path) or { email, code } (OTP/cross-device path).
// Atomically consumes the token/OTP and creates a session.
authRouter.post('/verify', async (c) => {
  const clientIp = getClientIp(c);
  const redis = getRedis(requireRedisUrl());

  // Per-IP rate limit on /verify (OTP brute-force protection)
  const ipAllowed = await checkVerifyIpLimit(redis, clientIp);
  if (!ipAllowed) {
    return c.json(
      { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests. Try again later.', status: 429 } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await c.req.json();
  }
  catch (err) {
    logger.warn({ err, bodyLength: c.req.header('Content-Length') }, 'verify: invalid JSON body');
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid JSON body', status: 400 } },
      400,
    );
  }

  if (typeof body !== 'object' || body === null) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Request body must be an object', status: 400 } },
      400,
    );
  }

  const { token, email, code } = body as Record<string, unknown>;

  const hasToken = typeof token === 'string' && token.length > 0;
  const hasOtp = typeof email === 'string' && email.length > 0 && typeof code === 'string' && code.length > 0;

  if (!hasToken && !hasOtp) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Provide either token or both email and code', status: 400 } },
      400,
    );
  }

  if (hasToken && hasOtp) {
    return c.json(
      { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Provide either token or both email and code — not both', status: 400 } },
      400,
    );
  }

  const db = c.get('db');

  if (hasToken) {
    // --- Token path (same-browser link click) ---
    // Check nonce BEFORE consuming the token so a wrong/missing nonce does not
    // permanently destroy a valid token (e.g. link-preview fetch, cross-browser open).
    const cookieNonce = getCookie(c, 'ml_nonce');

    // consumeMagicToken is nonce-aware: it only DELs the record when the nonce
    // matches. On mismatch it returns null and leaves the token intact.
    const record = await consumeMagicToken(redis, token, cookieNonce ?? '');
    if (!record) {
      // Could be: wrong nonce (token preserved), expired, or already consumed.
      // checkVerifyIpLimit (above) is the real guard — 256-bit tokens are not brute-forceable.
      void auditEvent(c, { userId: null, eventType: AuditEventType.LOGIN_FAILED, metadata: { reason: 'invalid_magic_token' } }, db);
      clearNonceCookie(c);
      return c.json(
        { error: { code: 'INVALID_OR_EXPIRED_TOKEN', message: 'Invalid or expired token', status: 400 } },
        400,
      );
    }

    const user = await findOrCreateUser(db, record.email);
    if (user.status === 'deleting') {
      return accountDeletionInProgress(c, user.id, db);
    }
    const sessionId = await createSession(db, user.id);
    setRefreshCookie(c, sessionId);
    clearNonceCookie(c);

    void auditEvent(c, { userId: user.id, eventType: AuditEventType.MAGIC_LINK_VERIFIED }, db);
    const accessToken = await signAccessToken(user.id, user.role);
    return c.json({ accessToken }, 200);
  }
  else {
    // --- OTP path (cross-device escape hatch — no nonce check by design) ---
    const emailStr = email as string;

    if (!isValidEmail(emailStr)) {
      return c.json(
        { error: { code: ErrorCode.VALIDATION_ERROR, message: 'email must be a valid email address', status: 400 } },
        400,
      );
    }

    // Check OTP brute-force lockout (JSON-format counter, email-keyed)
    const lockout = await isBlocked(redis, emailStr);
    if (lockout.blocked) {
      return c.json(
        { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many failed attempts. Try again later.', status: 429 } },
        429,
      );
    }

    const record = await consumeMagicOtp(redis, emailStr, code as string);
    if (!record) {
      await recordFailedAttempt(redis, emailStr);
      void auditEvent(c, { userId: null, eventType: AuditEventType.LOGIN_FAILED, metadata: { reason: 'invalid_magic_token' } }, db);
      clearNonceCookie(c);
      return c.json(
        { error: { code: 'INVALID_OR_EXPIRED_TOKEN', message: 'Invalid or expired token', status: 400 } },
        400,
      );
    }

    // Successful verify — clear the brute-force counter
    await clearAttempts(redis, emailStr);

    const user = await findOrCreateUser(db, record.email);
    if (user.status === 'deleting') {
      return accountDeletionInProgress(c, user.id, db);
    }
    const sessionId = await createSession(db, user.id);
    setRefreshCookie(c, sessionId);
    clearNonceCookie(c);

    void auditEvent(c, { userId: user.id, eventType: AuditEventType.MAGIC_LINK_VERIFIED }, db);
    const accessToken = await signAccessToken(user.id, user.role);
    return c.json({ accessToken }, 200);
  }
});

// POST /v1/auth/refresh
authRouter.post('/refresh', async (c) => {
  const oldSessionId = getCookie(c, 'refresh_token');
  if (!oldSessionId) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: 'Missing refresh token', status: 401 } },
      401,
    );
  }

  const db = c.get('db');

  const rotation = await rotateSession(db, oldSessionId);
  if (!rotation) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: 'Session not found or expired', status: 401 } },
      401,
    );
  }

  const userRows = await db
    .select()
    .from(users)
    .where(eq(users.id, rotation.userId));

  const user = userRows[0];
  if (!user) {
    await deleteSession(db, rotation.newSessionId);
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: 'User not found', status: 401 } },
      401,
    );
  }

  setRefreshCookie(c, rotation.newSessionId);
  const accessToken = await signAccessToken(user.id, user.role);
  return c.json({ accessToken }, 200);
});

// POST /v1/auth/logout
authRouter.post('/logout', async (c) => {
  const sessionId = getCookie(c, 'refresh_token');

  if (sessionId) {
    const db = c.get('db');
    const sessionRows = await db.select().from(sessions).where(eq(sessions.id, sessionId));
    const session = sessionRows[0];
    await deleteSession(db, sessionId);
    void auditEvent(c, { userId: session?.userId ?? null, eventType: AuditEventType.LOGOUT }, db);
  }

  clearRefreshCookie(c);
  return c.body(null, 204);
});

// Authenticated routes below
authRouter.use('/me', authMiddleware);
