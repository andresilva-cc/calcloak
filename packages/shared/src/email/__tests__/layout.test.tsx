/* @jsxRuntime automatic */
import { render } from '@react-email/render';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EmailLayout, resolveContactLine } from '../components/EmailLayout.js';

const FOOTER = {
  sentBy: 'Sent by Calcloak.',
  reason: 'You received this because you created a Calcloak account.',
  contact: 'support@example.com',
};

describe('EmailLayout', () => {
  it('sets lang="en" for en-US locale', async () => {
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'preview', footer: FOOTER, children: null }),
    );
    expect(html).toContain('lang="en"');
  });

  it('sets lang="pt-BR" for pt-BR locale', async () => {
    const html = await render(
      EmailLayout({ locale: 'pt-BR', previewText: 'preview', footer: FOOTER, children: null }),
    );
    expect(html).toContain('lang="pt-BR"');
  });

  it('emits color-scheme meta tags', async () => {
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'preview', footer: FOOTER, children: null }),
    );
    expect(html).toContain('name="color-scheme"');
    expect(html).toContain('name="supported-color-schemes"');
  });

  it('emits dark-mode style block', async () => {
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'preview', footer: FOOTER, children: null }),
    );
    expect(html).toContain('prefers-color-scheme: dark');
    expect(html).toContain('.calcloak-cta');
    expect(html).toContain('[data-ogsc]');
    expect(html).toContain('[data-ogsb]');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('loads the logo from this instance\'s WEB_BASE_URL (plate approach)', async () => {
    vi.stubEnv('WEB_BASE_URL', 'https://cal.example.com/');
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'preview', footer: FOOTER, children: null }),
    );
    expect(html).toContain('https://cal.example.com/apple-touch-icon.png');
  });

  it('omits the logo when WEB_BASE_URL is unset', async () => {
    vi.stubEnv('WEB_BASE_URL', '');
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'preview', footer: FOOTER, children: null }),
    );
    expect(html).not.toContain('apple-touch-icon.png');
    expect(html).toContain('Calcloak');
  });

  it('does not contain oklch()', async () => {
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'preview', footer: FOOTER, children: null }),
    );
    expect(html).not.toContain('oklch(');
  });

  it('renders footer text', async () => {
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'test preview', footer: FOOTER, children: null }),
    );
    expect(html).toContain(FOOTER.sentBy);
    expect(html).toContain(FOOTER.reason);
    expect(html).toContain(FOOTER.contact);
  });

  it('renders contact email as a mailto: link (bare address)', async () => {
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'test preview', footer: FOOTER, children: null }),
    );
    expect(html).toContain('href="mailto:support@example.com"');
  });

  it('renders contact email as a mailto: link (sentence with surrounding text)', async () => {
    const footer = {
      ...FOOTER,
      contact: 'Questions? Email us at support@example.com.',
    };
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'test preview', footer, children: null }),
    );
    expect(html).toContain('href="mailto:support@example.com"');
    expect(html).toContain('Questions? Email us at');
    // Trailing punctuation after the link must be preserved — the '.' appears
    // as a text node after </a>, so it renders as '</a>.' in the HTML output.
    expect(html).toContain('</a>.');
  });

  it('renders only the FIRST email as a link when the contact string contains multiple addresses', async () => {
    // renderContactLine uses EMAIL_REGEX.exec() which matches the first occurrence only.
    // This test documents that known behavior — only the first address is linked.
    const footer = {
      ...FOOTER,
      contact: 'Email a@example.com or b@example.com for help.',
    };
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'test preview', footer, children: null }),
    );
    expect(html).toContain('href="mailto:a@example.com"');
    expect(html).not.toContain('href="mailto:b@example.com"');
    // Both addresses should still appear as text in the rendered output
    expect(html).toContain('b@example.com');
  });

  it('renders contact line as plain text when no email address is present', async () => {
    const footer = { ...FOOTER, contact: 'Contact us via our support page.' };
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'test preview', footer, children: null }),
    );
    expect(html).toContain('Contact us via our support page.');
    expect(html).not.toContain('href="mailto:');
  });

  it('omits the contact line when it needs SUPPORT_EMAIL and none is configured', async () => {
    const footer = { ...FOOTER, contact: 'Questions? Email us at {{supportEmail}}.' };
    const previous = process.env['SUPPORT_EMAIL'];
    delete process.env['SUPPORT_EMAIL'];
    const html = await render(
      EmailLayout({ locale: 'en-US', previewText: 'test preview', footer, children: null }),
    );
    if (previous !== undefined) process.env['SUPPORT_EMAIL'] = previous;
    expect(html).not.toContain('Questions?');
    expect(html).not.toContain('{{supportEmail}}');
  });
});

describe('resolveContactLine', () => {
  it('fills in the operator support email', () => {
    expect(resolveContactLine('Email us at {{supportEmail}}.', 'ops@example.com')).toBe('Email us at ops@example.com.');
  });

  it('returns null when the placeholder is present but no email is set', () => {
    expect(resolveContactLine('Email us at {{supportEmail}}.', '')).toBeNull();
  });

  it('passes through lines without the placeholder', () => {
    expect(resolveContactLine('Contact your admin.', undefined)).toBe('Contact your admin.');
  });
});
