/* @jsxRuntime automatic */
import { Button, Heading, Section, Text } from '@react-email/components';

import { EmailLayout, bodyTextStyle, ctaButtonStyle, ctaWrapStyle, headingStyle } from '@calcloak/shared/email/components';

export interface ApprovalEmailStrings {
  preview: string;
  heading: string;
  body: string;
  cta: string;
  secondary: string;
  footerReason: string;
}

export interface ApprovalEmailLayoutStrings {
  sentBy: string;
  contact: string;
}

export interface ApprovalEmailProps {
  locale: string;
  appUrl: string;
  strings: ApprovalEmailStrings;
  layoutStrings: ApprovalEmailLayoutStrings;
}

export default function ApprovalEmail({ locale, appUrl, strings, layoutStrings }: ApprovalEmailProps) {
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
        <Button href={appUrl} className="calcloak-cta" style={ctaButtonStyle}>
          {strings.cta}
        </Button>
      </Section>

      <Text className="calcloak-text" style={bodyTextStyle}>
        {strings.secondary}
      </Text>
    </EmailLayout>
  );
}
