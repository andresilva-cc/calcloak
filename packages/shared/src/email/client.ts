import type { ReactElement } from 'react';

import { captureException } from '@sentry/core';
import { render } from '@react-email/render';
import pino from 'pino';
import { Resend } from 'resend';

const logger = pino({ name: 'shared-email' });

let resendClient: Resend | null = null;

function getResendClient(): Resend {
  if (!resendClient) {
    resendClient = new Resend(process.env['RESEND_API_KEY']);
  }
  return resendClient;
}

export async function sendEmail({
  to,
  subject,
  react,
}: {
  to: string;
  subject: string;
  react: ReactElement;
}): Promise<{ sent: boolean; skipped?: boolean }> {
  const apiKey = process.env['RESEND_API_KEY'];
  const from = process.env['EMAIL_FROM'];

  if (!apiKey || !from) {
    logger.info('email send skipped: RESEND_API_KEY or EMAIL_FROM not configured');
    return { sent: false, skipped: true };
  }

  try {
    const html = await render(react);
    const client = getResendClient();
    const { error } = await client.emails.send({ from, to, subject, html });
    if (error) {
      captureException(error);
      logger.error({ err: error }, 'email send failed');
      return { sent: false };
    }
    return { sent: true };
  }
  catch (err) {
    captureException(err);
    logger.error({ err }, 'email send failed');
    return { sent: false };
  }
}
