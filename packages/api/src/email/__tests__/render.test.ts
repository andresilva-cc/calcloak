import { render } from '@react-email/render';
import { describe, expect, it, vi } from 'vitest';

import enUS from '../locales/en-US.json' with { type: 'json' };
import ptBR from '../locales/pt-BR.json' with { type: 'json' };
import { buildApprovalEmail, buildMagicLinkEmail, buildWelcomeEmail, getEmailStrings } from '../render.js';

describe('getEmailStrings', () => {
  it('returns pt-BR for "pt-BR"', () => {
    expect(getEmailStrings('pt-BR')).toBe(ptBR);
  });

  it('returns pt-BR for bare "pt" prefix', () => {
    expect(getEmailStrings('pt')).toBe(ptBR);
  });

  it('returns en-US for "en-US"', () => {
    expect(getEmailStrings('en-US')).toBe(enUS);
  });

  it('returns en-US for null (no locale)', () => {
    expect(getEmailStrings(null)).toBe(enUS);
  });

  it('returns en-US for unknown locale "de"', () => {
    expect(getEmailStrings('de')).toBe(enUS);
  });
});

describe('buildApprovalEmail', () => {
  const APP_URL = 'https://app.example.com/login';

  it('returns the en-US subject for null locale', () => {
    const result = buildApprovalEmail(null, { appUrl: APP_URL });
    expect(result.subject).toBe(enUS.approval.subject);
  });

  it('returns the pt-BR subject for "pt-BR" locale', () => {
    const result = buildApprovalEmail('pt-BR', { appUrl: APP_URL });
    expect(result.subject).toBe(ptBR.approval.subject);
  });

  it('returns a truthy React element', () => {
    const result = buildApprovalEmail(null, { appUrl: APP_URL });
    expect(result.react).toBeTruthy();
  });

  it('renders without oklch()', async () => {
    const { react } = buildApprovalEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    expect(html).not.toContain('oklch(');
  });

  it('rendered HTML contains the en-US heading text (apostrophe html-escaped)', async () => {
    const { react } = buildApprovalEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    // "You're in!" — apostrophe is HTML-escaped; check for the stable suffix
    expect(html).toContain('re in!');
  });

  it('renders pt-BR heading', async () => {
    const { react } = buildApprovalEmail('pt-BR', { appUrl: APP_URL });
    const html = await render(react);
    // "Você entrou!" — check for stable part
    expect(html).toContain('entrou!');
  });

  it('pt-BR renders without oklch()', async () => {
    const { react } = buildApprovalEmail('pt-BR', { appUrl: APP_URL });
    const html = await render(react);
    expect(html).not.toContain('oklch(');
  });

  it('rendered HTML contains the CTA appUrl', async () => {
    const { react } = buildApprovalEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    expect(html).toContain(APP_URL);
  });
});

describe('buildWelcomeEmail', () => {
  it('returns the en-US subject for null locale', () => {
    const result = buildWelcomeEmail(null, { appUrl: 'https://app.example.com' });
    expect(result.subject).toBe(enUS.welcome.subject);
  });

  it('returns the pt-BR subject for "pt-BR" locale', () => {
    const result = buildWelcomeEmail('pt-BR', { appUrl: 'https://app.example.com' });
    expect(result.subject).toBe(ptBR.welcome.subject);
  });

  it('returns a truthy React element', () => {
    const result = buildWelcomeEmail(null, { appUrl: 'https://app.example.com' });
    expect(result.react).toBeTruthy();
  });
});

describe('buildMagicLinkEmail', () => {
  it('returns a subject string', () => {
    const result = buildMagicLinkEmail(null, {
      magicLinkUrl: 'https://app.example.com/auth/callback?token=abc',
      otp: '123456',
    });
    expect(typeof result.subject).toBe('string');
    expect(result.subject.length).toBeGreaterThan(0);
  });

  it('returns a truthy React element', () => {
    const result = buildMagicLinkEmail(null, {
      magicLinkUrl: 'https://app.example.com/auth/callback?token=abc',
      otp: '123456',
    });
    expect(result.react).toBeTruthy();
  });
});

describe('render safety', () => {
  const APP_URL = 'https://app.example.com';

  it('WelcomeEmail en-US renders without oklch() and contains heading', async () => {
    const { react } = buildWelcomeEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    expect(html).not.toContain('oklch(');
    expect(html).toContain(enUS.welcome.heading);
  });

  it('WelcomeEmail pt-BR renders without oklch() and contains pt-BR heading', async () => {
    const { react } = buildWelcomeEmail('pt-BR', { appUrl: APP_URL });
    const html = await render(react);
    expect(html).not.toContain('oklch(');
    expect(html).toContain(ptBR.welcome.heading);
  });
});

describe('MagicLinkEmail — calcloak-code dark mode and class', () => {
  const OTP = '867530';
  const MAGIC_URL = 'https://app.example.com/auth/callback?token=tok';

  it('rendered HTML contains dark .calcloak-code rule with background-color and color', async () => {
    const { react } = buildMagicLinkEmail(null, { magicLinkUrl: MAGIC_URL, otp: OTP });
    const html = await render(react);
    // The rule must set both properties inside the dark media query block
    expect(html).toContain('.calcloak-code {');
    const codeRuleIdx = html.indexOf('.calcloak-code {');
    const ruleSnippet = html.slice(codeRuleIdx, codeRuleIdx + 200);
    expect(ruleSnippet).toContain('background-color');
    expect(ruleSnippet).toContain('color');
  });

  it('the OTP element carries class="calcloak-code"', async () => {
    const { react } = buildMagicLinkEmail(null, { magicLinkUrl: MAGIC_URL, otp: OTP });
    const html = await render(react);
    expect(html).toContain('class="calcloak-code"');
  });

  it('MagicLinkEmail rendered HTML contains no oklch()', async () => {
    const { react } = buildMagicLinkEmail(null, { magicLinkUrl: MAGIC_URL, otp: OTP });
    const html = await render(react);
    expect(html).not.toContain('oklch(');
  });
});

describe('dark mode rendering', () => {
  const APP_URL = 'https://app.example.com';

  it('WelcomeEmail contains dark-mode style block with prefers-color-scheme: dark', async () => {
    const { react } = buildWelcomeEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    expect(html).toContain('prefers-color-scheme: dark');
    expect(html).toContain('.calcloak-cta');
  });

  it('WelcomeEmail contains color-scheme meta tag', async () => {
    const { react } = buildWelcomeEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    expect(html).toContain('name="color-scheme"');
    expect(html).toContain('name="supported-color-schemes"');
  });

  it('WelcomeEmail contains light-mode inline fallback styles', async () => {
    const { react } = buildWelcomeEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    expect(html).toContain('#3a3a4c');
  });

  it('WelcomeEmail contains real logo (apple-touch-icon.png)', async () => {
    vi.stubEnv('WEB_BASE_URL', 'https://cal.example.com');
    const { react } = buildWelcomeEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    vi.unstubAllEnvs();
    expect(html).toContain('apple-touch-icon.png');
  });

  it('WelcomeEmail contains Outlook.com data-ogsc overrides', async () => {
    const { react } = buildWelcomeEmail(null, { appUrl: APP_URL });
    const html = await render(react);
    expect(html).toContain('[data-ogsc]');
    expect(html).toContain('[data-ogsb]');
  });
});
