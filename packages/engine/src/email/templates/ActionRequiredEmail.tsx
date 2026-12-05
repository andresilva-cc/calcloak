/* @jsxRuntime automatic */
import { Button, Heading, Section, Text } from '@react-email/components';

import { EmailLayout, bodyTextStyle, ctaButtonStyle, ctaWrapStyle, headingStyle } from '@calcloak/shared/email/components';

export interface ActionRequiredEmailStrings {
  preview: string;
  heading: string;
  body: string;
  cta: string;
}

export interface ActionRequiredEmailLayoutStrings {
  sentBy: string;
  contact: string;
  reason: string;
}

export interface ActionRequiredEmailProps {
  locale: string;
  ctaUrl: string;
  strings: ActionRequiredEmailStrings;
  layoutStrings: ActionRequiredEmailLayoutStrings;
}

export default function ActionRequiredEmail({ locale, ctaUrl, strings, layoutStrings }: ActionRequiredEmailProps) {
  return (
    <EmailLayout
      locale={locale}
      previewText={strings.preview}
      footer={{ sentBy: layoutStrings.sentBy, reason: layoutStrings.reason, contact: layoutStrings.contact }}
    >
      <Heading as="h1" className="calcloak-heading" style={headingStyle}>
        {strings.heading}
      </Heading>

      <Text className="calcloak-text" style={bodyTextStyle}>
        {strings.body}
      </Text>

      <Section style={ctaWrapStyle}>
        <Button href={ctaUrl} className="calcloak-cta" style={ctaButtonStyle}>
          {strings.cta}
        </Button>
      </Section>
    </EmailLayout>
  );
}
