import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockEmailsSend = vi.fn();
const MockResend = vi.fn().mockImplementation(() => ({
  emails: { send: mockEmailsSend },
}));

vi.mock('resend', () => ({
  Resend: MockResend,
}));

vi.mock('@react-email/render', () => ({
  render: vi.fn().mockResolvedValue('<html>test</html>'),
}));

vi.mock('@sentry/core', () => ({
  captureException: vi.fn(),
}));

vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  }),
}));

let sendEmail: (args: { to: string; subject: string; react: ReturnType<typeof createElement> }) => Promise<{ sent: boolean; skipped?: boolean }>;

describe('sendEmail — client', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    ({ sendEmail } = await import('../client.js'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('(a) missing env vars → skipped', () => {
    it('returns {skipped:true} and never constructs Resend when RESEND_API_KEY is unset', async () => {
      vi.stubEnv('RESEND_API_KEY', undefined as unknown as string);
      vi.stubEnv('EMAIL_FROM', 'Calcloak <noreply@example.com>');

      ({ sendEmail } = await import('../client.js'));

      const result = await sendEmail({ to: 'a@b.com', subject: 'Hi', react: createElement('div') });

      expect(result).toEqual({ sent: false, skipped: true });
      expect(MockResend).not.toHaveBeenCalled();
      expect(mockEmailsSend).not.toHaveBeenCalled();
    });

    it('returns {skipped:true} and never constructs Resend when EMAIL_FROM is unset', async () => {
      vi.stubEnv('RESEND_API_KEY', 'key-test-123');
      vi.stubEnv('EMAIL_FROM', undefined as unknown as string);

      ({ sendEmail } = await import('../client.js'));

      const result = await sendEmail({ to: 'a@b.com', subject: 'Hi', react: createElement('div') });

      expect(result).toEqual({ sent: false, skipped: true });
      expect(MockResend).not.toHaveBeenCalled();
      expect(mockEmailsSend).not.toHaveBeenCalled();
    });
  });

  describe('(b) both env vars set → calls Resend', () => {
    beforeEach(() => {
      vi.stubEnv('RESEND_API_KEY', 'key-test-123');
      vi.stubEnv('EMAIL_FROM', 'Calcloak <noreply@example.com>');
      mockEmailsSend.mockResolvedValue({ data: { id: 'email-id' }, error: null });
    });

    it('calls emails.send once with correct from/to/subject and non-empty html', async () => {
      ({ sendEmail } = await import('../client.js'));

      const result = await sendEmail({ to: 'user@example.com', subject: 'Test subject', react: createElement('div') });

      expect(result).toEqual({ sent: true });
      expect(mockEmailsSend).toHaveBeenCalledOnce();

      const callArgs = (mockEmailsSend.mock.calls as unknown as Array<[{ from: string; to: string; subject: string; html: string }]>)[0]?.[0];
      expect(callArgs?.from).toBe('Calcloak <noreply@example.com>');
      expect(callArgs?.to).toBe('user@example.com');
      expect(callArgs?.subject).toBe('Test subject');
      // html must be the exact value returned by the @react-email/render mock
      expect(callArgs?.html).toBe('<html>test</html>');
    });
  });

  describe('(c) emails.send rejects → resolves {sent:false} and captures to Sentry', () => {
    beforeEach(() => {
      vi.stubEnv('RESEND_API_KEY', 'key-test-123');
      vi.stubEnv('EMAIL_FROM', 'Calcloak <noreply@example.com>');
    });

    it('resolves {sent:false} without throwing when send rejects', async () => {
      mockEmailsSend.mockRejectedValueOnce(new Error('network error'));

      ({ sendEmail } = await import('../client.js'));

      const result = await sendEmail({ to: 'user@example.com', subject: 'Test', react: createElement('div') });

      expect(result).toEqual({ sent: false });

      const sentry = await import('@sentry/core');
      expect(vi.mocked(sentry.captureException)).toHaveBeenCalledOnce();
    });
  });

  describe('(d) emails.send resolves with API error → {sent:false} and captures to Sentry', () => {
    beforeEach(() => {
      vi.stubEnv('RESEND_API_KEY', 'key-test-123');
      vi.stubEnv('EMAIL_FROM', 'Calcloak <noreply@example.com>');
    });

    it('resolves {sent:false} and calls captureException when Resend returns an error object', async () => {
      const apiError = { name: 'rate_limit_exceeded' as const, message: 'Too many requests', statusCode: 429 };
      mockEmailsSend.mockResolvedValueOnce({ data: null, error: apiError });

      ({ sendEmail } = await import('../client.js'));

      const result = await sendEmail({ to: 'user@example.com', subject: 'Test', react: createElement('div') });

      expect(result).toEqual({ sent: false });
      expect(result).not.toEqual({ sent: true });

      const sentry = await import('@sentry/core');
      expect(vi.mocked(sentry.captureException)).toHaveBeenCalledOnce();
      expect(vi.mocked(sentry.captureException)).toHaveBeenCalledWith(apiError);
    });
  });
});
