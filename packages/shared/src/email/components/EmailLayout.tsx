/* @jsxRuntime automatic */
import type { CSSProperties, ReactNode } from 'react';

import { Body, Column, Container, Head, Hr, Html, Img, Link, Preview, Row, Section, Text } from '@react-email/components';

import { FONT_FAMILY } from './styles.js';

const DARK_STYLE = `
  :root { color-scheme: light dark; }

  @media (prefers-color-scheme: dark) {
    /* canvas / body */
    .calcloak-canvas { background-color: #16161f !important; }

    /* card + its border (header/body/footer share this plate) */
    .calcloak-card { background-color: #1d1d28 !important; border-color: #2a2a37 !important; }

    /* text */
    .calcloak-heading     { color: #ededf0 !important; }
    .calcloak-text        { color: #c3c3d0 !important; }
    .calcloak-text-strong { color: #ededf0 !important; }
    .calcloak-muted       { color: #9a9aac !important; }
    .calcloak-footer      { color: #7d7d90 !important; }

    /* dividers / hairlines / inner Hr */
    .calcloak-border { border-color: #2a2a37 !important; }

    /* CTA — bg brightens to app accent, text flips to near-black, explicit border */
    .calcloak-cta {
      background-color: #4ba3c4 !important;
      color: #0f0f17 !important;
      border-color: #5bb0cc !important;
    }

    /* inline links + URL fallback */
    .calcloak-link { color: #7cc4dc !important; }

    /* OTP code pill — dark surface + light digits */
    .calcloak-code { background-color: #2a2a37 !important; color: #ededf0 !important; }
  }

  /* Outlook.com (Windows web) — rewrites prefers-color-scheme into [data-ogsc]/[data-ogsb] */
  [data-ogsc] .calcloak-heading     { color: #ededf0 !important; }
  [data-ogsc] .calcloak-text        { color: #c3c3d0 !important; }
  [data-ogsc] .calcloak-text-strong { color: #ededf0 !important; }
  [data-ogsc] .calcloak-muted       { color: #9a9aac !important; }
  [data-ogsc] .calcloak-footer      { color: #7d7d90 !important; }
  [data-ogsc] .calcloak-link        { color: #7cc4dc !important; }
  [data-ogsc] .calcloak-cta         { color: #0f0f17 !important; }
  [data-ogsb] .calcloak-canvas      { background-color: #16161f !important; }
  [data-ogsb] .calcloak-card        { background-color: #1d1d28 !important; }
  [data-ogsb] .calcloak-cta         { background-color: #4ba3c4 !important; }
  [data-ogsb] .calcloak-code        { background-color: #2a2a37 !important; }
  [data-ogsc] .calcloak-code        { color: #ededf0 !important; }
`;

const bodyStyle = {
  backgroundColor: '#f4f4f8',
  margin: 0,
  padding: 0,
  fontFamily: FONT_FAMILY,
} as const;

const outerStyle = {
  width: '100%',
  maxWidth: '600px',
  margin: '0 auto',
  padding: '32px 12px',
} as const;

const cardWrapperStyle = {
  backgroundColor: '#ffffff',
  border: '1px solid #e4e4ec',
  borderRadius: '12px',
  overflow: 'hidden',
} as const;

const headerStyle = {
  padding: '28px 32px 18px 32px',
} as const;

const logoPlateStyle = {
  backgroundColor: '#ffffff',
  padding: '6px',
  borderRadius: '8px',
  display: 'inline-block',
  lineHeight: 0,
  verticalAlign: 'middle',
} as const;

const wordmarkStyle = {
  margin: 0,
  paddingLeft: '10px',
  fontSize: '18px',
  lineHeight: '28px',
  fontWeight: 700,
  letterSpacing: '-0.02em',
  color: '#1a1a2e',
  fontFamily: FONT_FAMILY,
  display: 'inline',
  verticalAlign: 'middle',
} as const;

const gradientDividerStyle = {
  height: '3px',
  lineHeight: '3px',
  fontSize: '1px',
  backgroundColor: '#5bb0cc',
  backgroundImage: 'linear-gradient(90deg, #5bb0cc 0%, #7c9ef5 55%, #a78bfa 100%)',
  margin: 0,
} as const;

const cardBodyStyle = {
  padding: '32px 32px 28px 32px',
} as const;

const footerHrStyle = {
  borderColor: '#e4e4ec',
  borderWidth: '1px 0 0 0',
  borderStyle: 'solid',
  margin: 0,
} as const;

const footerStyle = {
  padding: '20px 32px 24px 32px',
} as const;

const footerTextStyle = {
  margin: '0 0 4px 0',
  fontSize: '12px',
  lineHeight: '18px',
  color: '#8a8a99',
  fontFamily: FONT_FAMILY,
} as const;

interface FooterStrings {
  sentBy: string;
  reason?: string;
  contact: string;
}

interface EmailLayoutProps {
  locale: string;
  previewText: string;
  footer: FooterStrings;
  children: ReactNode;
}

const EMAIL_REGEX = /[\w.+-]+@[\w.-]+\.\w+/;
const SUPPORT_EMAIL_PLACEHOLDER = '{{supportEmail}}';

// The contact line may reference the operator's SUPPORT_EMAIL; without one it's omitted.
export function resolveContactLine(contact: string, supportEmail = process.env['SUPPORT_EMAIL']): string | null {
  if (!contact.includes(SUPPORT_EMAIL_PLACEHOLDER)) return contact;
  const email = supportEmail?.trim();
  return email ? contact.replace(SUPPORT_EMAIL_PLACEHOLDER, email) : null;
}

// Served by this instance's web app; without WEB_BASE_URL the header shows the wordmark only.
function logoUrl(): string | null {
  const base = process.env['WEB_BASE_URL']?.trim().replace(/\/+$/, '');
  return base ? `${base}/apple-touch-icon.png` : null;
}

function renderContactLine(contact: string, textStyle: CSSProperties) {
  const match = EMAIL_REGEX.exec(contact);
  if (!match) {
    return <Text className="calcloak-footer" style={textStyle}>{contact}</Text>;
  }
  const address = match[0];
  const idx = match.index;
  const before = contact.slice(0, idx);
  const after = contact.slice(idx + address.length);
  return (
    <Text className="calcloak-footer" style={textStyle}>
      {before}
      <Link href={`mailto:${address}`} className="calcloak-link" style={{ color: '#2d8aa0', textDecoration: 'underline' }}>{address}</Link>
      {after}
    </Text>
  );
}

export function EmailLayout({ locale, previewText, footer, children }: EmailLayoutProps) {
  const contactLine = resolveContactLine(footer.contact);
  const lang = locale.startsWith('pt') ? 'pt-BR' : 'en';
  const logo = logoUrl();

  return (
    <Html lang={lang}>
      <Head>
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <style dangerouslySetInnerHTML={{ __html: DARK_STYLE }} />
      </Head>
      <Preview>{previewText}</Preview>
      <Body className="calcloak-canvas" style={bodyStyle}>
        <Container style={outerStyle}>
          <Section className="calcloak-card" style={cardWrapperStyle}>

            {/* Header */}
            <Section style={headerStyle}>
              <Row>
                {logo && (
                  <Column style={{ width: '50px' }}>
                    <span style={logoPlateStyle}>
                      <Img
                        src={logo}
                        width="36"
                        height="36"
                        alt="Calcloak"
                        style={{ display: 'block', border: 0, outline: 'none', textDecoration: 'none' }}
                      />
                    </span>
                  </Column>
                )}
                <Column>
                  <Text className="calcloak-wordmark calcloak-text-strong" style={wordmarkStyle}>Calcloak</Text>
                </Column>
              </Row>
            </Section>

            {/* Gradient hairline */}
            <Section className="calcloak-gradient" style={gradientDividerStyle} />

            {/* Body card */}
            <Section style={cardBodyStyle}>
              {children}
            </Section>

            {/* Footer */}
            <Hr className="calcloak-border" style={footerHrStyle} />
            <Section style={footerStyle}>
              <Text className="calcloak-footer" style={footerTextStyle}>{footer.sentBy}</Text>
              {footer.reason !== undefined && footer.reason !== '' && (
                <Text className="calcloak-footer" style={footerTextStyle}>{footer.reason}</Text>
              )}
              {contactLine !== null && renderContactLine(contactLine, footerTextStyle)}
            </Section>

          </Section>
        </Container>
      </Body>
    </Html>
  );
}
