import type { ReactElement } from 'react';

import enUS from './locales/en-US.json' with { type: 'json' };
import ptBR from './locales/pt-BR.json' with { type: 'json' };
import ActionRequiredEmail from './templates/ActionRequiredEmail.js';
import logger from '../lib/logger.js';

export type NotificationType =
  | 'account_disconnected'
  | 'access_revoked'
  | 'permission_lost'
  | 'source_permission_lost'
  | 'safety_threshold';

export interface EmailStrings {
  layout: {
    footer: {
      sentBy: string;
      contact: string;
      reason: string;
    };
  };
  account_disconnected: {
    subject: string;
    preview: string;
    heading: string;
    body: string;
    cta: string;
  };
  access_revoked: {
    subject: string;
    preview: string;
    heading: string;
    body: string;
    cta: string;
  };
  permission_lost: {
    subject: string;
    preview: string;
    heading: string;
    body: string;
    cta: string;
  };
  source_permission_lost: {
    subject: string;
    preview: string;
    heading: string;
    body: string;
    cta: string;
  };
  safety_threshold: {
    subject: string;
    preview: string;
    heading: string;
    body: string;
    cta: string;
  };
}

// Type-check that both JSON files satisfy the shape
const _checkEnUS: EmailStrings = enUS;
const _checkPtBR: EmailStrings = ptBR;
void _checkEnUS;
void _checkPtBR;

export function getEmailStrings(locale: string | null): EmailStrings {
  if (locale !== null && locale.startsWith('pt')) {
    return ptBR;
  }
  return enUS;
}

function substitute(template: string, params: Record<string, string>, type: NotificationType): string {
  const result = template.replace(/\{(\w+)\}/g, (_, key: string) => params[key] ?? `{${key}}`);
  const unresolved = result.match(/\{\w+\}/);
  if (unresolved) {
    logger.warn({ type, token: unresolved[0] }, 'Email template has unresolved token after substitution');
  }
  return result;
}

function substituteSlots(
  slots: { subject: string; preview: string; heading: string; body: string; cta: string },
  params: Record<string, string>,
  type: NotificationType,
): { subject: string; preview: string; heading: string; body: string; cta: string } {
  return {
    subject: substitute(slots.subject, params, type),
    preview: substitute(slots.preview, params, type),
    heading: substitute(slots.heading, params, type),
    body: substitute(slots.body, params, type),
    cta: slots.cta,
  };
}

export function buildActionRequiredEmail(
  locale: string | null,
  type: NotificationType,
  params: Record<string, string>,
  ctaUrl: string,
): { subject: string; react: ReactElement } {
  const strings = getEmailStrings(locale);
  const resolvedLocale = locale ?? 'en-US';
  const raw = strings[type];
  const slots = substituteSlots(raw, params, type);

  return {
    subject: slots.subject,
    react: ActionRequiredEmail({
      locale: resolvedLocale,
      ctaUrl,
      strings: {
        preview: slots.preview,
        heading: slots.heading,
        body: slots.body,
        cta: slots.cta,
      },
      layoutStrings: strings.layout.footer,
    }),
  };
}
