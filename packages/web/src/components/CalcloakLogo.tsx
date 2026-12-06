import { CalcloakLogo as BrandLogo } from '@calcloak/ui/calcloak-logo';
import type React from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

interface CalcloakLogoProps {
  /** 'horizontal' = mark left of wordmark (header); 'vertical' = mark above wordmark (login/register) */
  variant: 'horizontal' | 'vertical';
  /** Size of the mark in pixels */
  markSize?: number;
  /** Additional CSS classes applied to the wrapping <a> element */
  className?: string;
}

/** Calcloak brand logo (from @calcloak/ui) linked to the home route. */
export function CalcloakLogo({ variant, markSize = 24, className }: CalcloakLogoProps): React.ReactElement {
  const { t } = useTranslation();
  return (
    <BrandLogo variant={variant} markSize={markSize} className={className} asChild>
      <Link to="/" aria-label={t('logo.home_aria')} />
    </BrandLogo>
  );
}
