import type { Context } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { auditEvents } from '@calcloak/shared/schema';

import { getClientIpOrNull } from './clientIp.js';
import { logger } from './logger.js';

type Db = ReturnType<typeof getDb>;

export const AuditEventType = {
  LOGIN_FAILED: 'login_failed',
  LOGOUT: 'logout',
  MAGIC_LINK_REQUESTED: 'magic_link_requested',
  MAGIC_LINK_VERIFIED: 'magic_link_verified',
  INVITE_REDEEMED: 'invite_redeemed', // used by PR3 invite-redemption route
  USER_DELETED: 'user_deleted',
  USER_DATA_EXPORTED: 'user_data_exported',
  OAUTH_CONNECTED: 'oauth_connected',
  OAUTH_DISCONNECTED: 'oauth_disconnected',
  OAUTH_RECONNECT_MISMATCH: 'oauth_reconnect_mismatch',
  ACCOUNT_REFRESHED: 'account_refreshed',
  ADMIN_USER_VIEWED: 'admin_user_viewed',
  ADMIN_USERS_LISTED: 'admin_users_listed',
  ADMIN_USER_APPROVED: 'admin_user_approved',
} as const;

export type AuditEventTypeValue = typeof AuditEventType[keyof typeof AuditEventType];

export interface AuditEventParams {
  userId: string | null;
  eventType: AuditEventTypeValue;
  externalSystem?: string;
  metadata?: Record<string, unknown>;
}

export async function auditEvent(c: Context, params: AuditEventParams, db: Db): Promise<void> {
  try {
    const ip = getClientIpOrNull(c);
    const userAgent = c.req.header('User-Agent') ?? null;

    await db.insert(auditEvents).values({
      userId: params.userId,
      eventType: params.eventType,
      ip,
      userAgent,
      externalSystem: params.externalSystem ?? null,
      metadata: params.metadata ?? null,
    });
  }
  catch (err) {
    logger.warn({ err, eventType: params.eventType }, 'Failed to write audit event — non-fatal');
  }
}
