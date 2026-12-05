/* @jsxRuntime automatic */
import { Button, Heading, Link, Section, Text } from '@react-email/components';

import { EmailLayout, bodyTextStyle, ctaButtonStyle, ctaWrapStyle, headingStyle } from '@calcloak/shared/email/components';

export interface MagicLinkEmailStrings {
  preview: string;
  heading: string;
  body: string;
  cta: string;
  otpLabel: string;
  urlFallback: string;
  footerReason: string;
}

export interface MagicLinkEmailLayoutStrings {
  sentBy: string;
  contact: string;
}

const otpStyle = {
  display: 'inline-block',
  fontFamily: 'monospace, monospace',
  fontSize: '28px',
  fontWeight: 700,
  letterSpacing: '0.12em',
  color: '#1a1a2e',
  backgroundColor: '#f0f0f8',
  border: '1px solid #d0d0e0',
  borderRadius: '8px',
  padding: '10px 20px',
  margin: '8px 0 0 0',
} as const;

const otpSectionStyle = {
  margin: '24px 0 0 0',
} as const;

const urlFallbackStyle = {
  margin: '20px 0 0 0',
  fontSize: '13px',
  lineHeight: '20px',
  color: '#6a6a80',
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
} as const;

export interface MagicLinkEmailProps {
  locale: string;
  magicLinkUrl: string;
  otp: string;
  strings: MagicLinkEmailStrings;
  layoutStrings: MagicLinkEmailLayoutStrings;
}

export default function MagicLinkEmail({ locale, magicLinkUrl, otp, strings, layoutStrings }: MagicLinkEmailProps) {
  return (
    <EmailLayout
      locale={locale}
      previewText={strings.preview}
      footer={{ sentBy: layoutStrings.sentBy, reason: strings.footerReason, contact: layoutStrings.contact }}
    >
      <Heading as="h1" className="calcloak-heading" style={headingStyle}>
        {strings.heading}
      </Heading>

      <Text className="calcloak-text" style={bodyTextStyle}>
        {strings.body}
      </Text>

      <Section style={ctaWrapStyle}>
        <Button href={magicLinkUrl} className="calcloak-cta" style={ctaButtonStyle}>
          {strings.cta}
        </Button>
      </Section>

      <Section style={otpSectionStyle}>
        <Text className="calcloak-muted" style={bodyTextStyle}>
          {strings.otpLabel}
        </Text>
        <Text className="calcloak-code" style={otpStyle}>
          {otp}
        </Text>
      </Section>

      <Text className="calcloak-muted" style={urlFallbackStyle}>
        {strings.urlFallback}
        {' '}
        <Link href={magicLinkUrl} className="calcloak-link" style={{ color: '#2d8aa0' }}>
          {magicLinkUrl}
        </Link>
      </Text>
    </EmailLayout>
  );
}
