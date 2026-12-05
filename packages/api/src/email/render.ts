import type { ReactElement } from 'react';

import enUS from './locales/en-US.json' with { type: 'json' };
import ptBR from './locales/pt-BR.json' with { type: 'json' };
import ApprovalEmail from './templates/ApprovalEmail.js';
import MagicLinkEmail from './templates/MagicLinkEmail.js';
import WelcomeEmail from './templates/WelcomeEmail.js';

export interface MagicLinkEmailStrings {
  subject: string;
  preview: string;
  heading: string;
  body: string;
  cta: string;
  otpLabel: string;
  urlFallback: string;
  footerReason: string;
}

export interface EmailStrings {
  layout: {
    footer: {
      sentBy: string;
      contact: string;
    };
  };
  magic_link: MagicLinkEmailStrings;
  welcome: {
    subject: string;
    preview: string;
    heading: string;
    body: string;
    cta: string;
    secondary: string;
    footerReason: string;
  };
  approval: {
    subject: string;
    preview: string;
    heading: string;
    body: string;
    cta: string;
    secondary: string;
    footerReason: string;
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

export function buildWelcomeEmail(
  locale: string | null,
  params: { appUrl: string },
): { subject: string; react: ReactElement } {
  const strings = getEmailStrings(locale);
  const resolvedLocale = locale ?? 'en-US';

  return {
    subject: strings.welcome.subject,
    react: WelcomeEmail({
      locale: resolvedLocale,
      appUrl: params.appUrl,
      strings: strings.welcome,
      layoutStrings: strings.layout.footer,
    }),
  };
}

export function buildApprovalEmail(
  locale: string | null,
  params: { appUrl: string },
): { subject: string; react: ReactElement } {
  const strings = getEmailStrings(locale);
  const resolvedLocale = locale ?? 'en-US';

  return {
    subject: strings.approval.subject,
    react: ApprovalEmail({
      locale: resolvedLocale,
      appUrl: params.appUrl,
      strings: strings.approval,
      layoutStrings: strings.layout.footer,
    }),
  };
}

export function buildMagicLinkEmail(
  locale: string | null,
  params: { magicLinkUrl: string; otp: string },
): { subject: string; react: ReactElement } {
  const strings = getEmailStrings(locale);
  const resolvedLocale = locale ?? 'en-US';

  return {
    subject: strings.magic_link.subject,
    react: MagicLinkEmail({
      locale: resolvedLocale,
      magicLinkUrl: params.magicLinkUrl,
      otp: params.otp,
      strings: strings.magic_link,
      layoutStrings: strings.layout.footer,
    }),
  };
}
