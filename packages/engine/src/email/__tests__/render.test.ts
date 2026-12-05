import { render } from '@react-email/render';
import { describe, expect, it } from 'vitest';

import enUS from '../locales/en-US.json' with { type: 'json' };
import ptBR from '../locales/pt-BR.json' with { type: 'json' };
import { buildActionRequiredEmail, getEmailStrings } from '../render.js';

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

  it('returns en-US for null', () => {
    expect(getEmailStrings(null)).toBe(enUS);
  });

  it('returns en-US for unknown locale "de"', () => {
    expect(getEmailStrings('de')).toBe(enUS);
  });
});

describe('buildActionRequiredEmail', () => {
  const CTA = 'https://app.example.com/accounts';

  it('returns the en-US subject for null locale (account_disconnected)', () => {
    const { subject } = buildActionRequiredEmail(null, 'account_disconnected', { provider: 'Google', email: 'x@y.com' }, CTA);
    expect(subject).toContain('Google');
    expect(subject).not.toContain('{provider}');
  });

  it('returns the pt-BR subject for "pt-BR" locale (account_disconnected)', () => {
    const { subject } = buildActionRequiredEmail('pt-BR', 'account_disconnected', { provider: 'Google', email: 'x@y.com' }, CTA);
    expect(subject).toBe(ptBR.account_disconnected.subject.replace('{provider}', 'Google').replace('{email}', 'x@y.com'));
  });

  it('returns a truthy React element for each notification type', () => {
    const types = ['account_disconnected', 'access_revoked', 'permission_lost', 'source_permission_lost', 'safety_threshold'] as const;
    for (const type of types) {
      const params: Record<string, string> = {
        provider: 'Google',
        email: 'x@y.com',
        calendarName: 'Personal',
        deltaDeletes: '55',
      };
      const { react } = buildActionRequiredEmail(null, type, params, CTA);
      expect(react).toBeTruthy();
    }
  });
});

describe('buildActionRequiredEmail — render safety', () => {
  const BASE = 'https://app.example.com';

  it('account_disconnected en-US renders without oklch() and contains CTA url', async () => {
    const { react } = buildActionRequiredEmail(null, 'account_disconnected', { provider: 'Google', email: 'u@example.com' }, `${BASE}/accounts`);
    const html = await render(react);
    expect(html).not.toContain('oklch(');
    expect(html).toContain(`${BASE}/accounts`);
  });

  it('account_disconnected pt-BR renders without oklch() and contains pt-BR heading (no unreplaced tokens)', async () => {
    const { react } = buildActionRequiredEmail('pt-BR', 'account_disconnected', { provider: 'Google', email: 'u@example.com' }, `${BASE}/accounts`);
    const html = await render(react);
    expect(html).not.toContain('oklch(');
    expect(html).not.toContain('{provider}');
    expect(html).not.toContain('{email}');
    expect(html).toContain('Google');
  });

  it('source_permission_lost substitutes calendarName, no unreplaced tokens', async () => {
    const MAPPING_URL = `${BASE}/mappings?highlight=mapping-1`;
    const { react } = buildActionRequiredEmail(null, 'source_permission_lost', { calendarName: 'My Calendar' }, MAPPING_URL);
    const html = await render(react);
    expect(html).not.toContain('{calendarName}');
    expect(html).toContain('My Calendar');
  });

  it('safety_threshold substitutes deltaDeletes, no unreplaced tokens', async () => {
    const MAPPING_URL = `${BASE}/mappings?highlight=mapping-2`;
    const { react } = buildActionRequiredEmail(null, 'safety_threshold', { deltaDeletes: '77' }, MAPPING_URL);
    const html = await render(react);
    expect(html).not.toContain('{deltaDeletes}');
    expect(html).toContain('77');
  });

  it('access_revoked renders without leftover tokens, no oklch(), and CTA url present', async () => {
    const CTA_URL = `${BASE}/accounts`;
    const { react } = buildActionRequiredEmail(null, 'access_revoked', { provider: 'Microsoft', email: 'u@work.com' }, CTA_URL);
    const html = await render(react);
    expect(html).not.toMatch(/\{\w+\}/);
    expect(html).not.toContain('oklch(');
    expect(html).toContain(CTA_URL);
    expect(html).toContain('Microsoft');
    expect(html).toContain('u@work.com');
  });

  it('source_permission_lost pt-BR renders with pt-BR string and no leftover tokens', async () => {
    const MAPPING_URL = `${BASE}/mappings?highlight=mapping-3`;
    const { react } = buildActionRequiredEmail('pt-BR', 'source_permission_lost', { calendarName: 'Pessoal' }, MAPPING_URL);
    const html = await render(react);
    expect(html).not.toMatch(/\{\w+\}/);
    expect(html).toContain('Pessoal');
    expect(html).toContain(ptBR.source_permission_lost.heading.replace('{calendarName}', 'Pessoal').slice(0, 15));
  });

  it('safety_threshold pt-BR renders with pt-BR string and no leftover tokens', async () => {
    const MAPPING_URL = `${BASE}/mappings?highlight=mapping-4`;
    const { react } = buildActionRequiredEmail('pt-BR', 'safety_threshold', { deltaDeletes: '99' }, MAPPING_URL);
    const html = await render(react);
    expect(html).not.toMatch(/\{\w+\}/);
    expect(html).toContain('99');
    expect(html).toContain(ptBR.safety_threshold.heading);
  });
});
