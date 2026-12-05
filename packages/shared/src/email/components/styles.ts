export const FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

export const headingStyle = {
  margin: '0 0 0 0',
  fontSize: '24px',
  lineHeight: '32px',
  fontWeight: 700,
  letterSpacing: '-0.02em',
  color: '#1a1a2e',
  fontFamily: FONT_FAMILY,
} as const;

export const bodyTextStyle = {
  margin: '12px 0 0 0',
  fontSize: '16px',
  lineHeight: '26px',
  color: '#3a3a4c',
  fontFamily: FONT_FAMILY,
} as const;

export const ctaWrapStyle = {
  textAlign: 'center' as const,
  margin: '28px 0',
} as const;

export const ctaButtonStyle = {
  backgroundColor: '#2d8aa0',
  color: '#ffffff',
  fontSize: '16px',
  fontWeight: 600,
  lineHeight: '16px',
  fontFamily: FONT_FAMILY,
  textDecoration: 'none',
  padding: '14px 28px',
  borderRadius: '8px',
  textAlign: 'center' as const,
  display: 'inline-block',
  border: '1px solid #2d8aa0',
} as const;
