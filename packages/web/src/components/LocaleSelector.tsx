import { Globe } from 'lucide-react';
import type React from 'react';
import { useTranslation } from 'react-i18next';

import { LOCALE_STORAGE_KEY, SUPPORTED_LOCALES } from '../i18n/config.js';
import type { SupportedLocale } from '../i18n/config.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select.js';

const LOCALE_LABELS: Record<SupportedLocale, string> = {
  'en-US': 'English',
  'pt-BR': 'Português',
};

interface LocaleSelectorProps {
  iconOnly?: boolean;
}

export function LocaleSelector({ iconOnly = false }: LocaleSelectorProps): React.ReactElement {
  const { t, i18n } = useTranslation();
  const currentLocale = i18n.language as SupportedLocale;

  function handleLocaleChange(locale: string): void {
    const typedLocale = locale as SupportedLocale;
    i18n.changeLanguage(typedLocale).catch(() => {
      // Non-critical
    });
    localStorage.setItem(LOCALE_STORAGE_KEY, typedLocale);
    document.documentElement.lang = typedLocale;
  }

  if (iconOnly) {
    return (
      <nav aria-label={t('locale_selector.nav_aria')}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('locale_selector.nav_aria')}
              className="flex cursor-pointer items-center justify-center rounded-md border-none bg-transparent p-1 text-secondary transition-colors duration-150 hover:text-primary data-[state=open]:text-primary data-[state=open]:bg-surface-hover"
            >
              <Globe size={20} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {SUPPORTED_LOCALES.map(locale => (
              <DropdownMenuItem
                key={locale}
                lang={locale}
                onSelect={() => { handleLocaleChange(locale); }}
                className={`cursor-pointer ${locale === currentLocale ? 'text-accent font-medium' : ''}`}
              >
                {LOCALE_LABELS[locale]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>
    );
  }

  return (
    <nav aria-label={t('locale_selector.nav_aria')}>
      <Select value={currentLocale} onValueChange={handleLocaleChange}>
        <SelectTrigger
          aria-label={t('locale_selector.nav_aria')}
          className="h-auto w-auto border-none bg-transparent px-2 py-1 text-xs text-secondary hover:bg-surface-hover hover:text-primary focus-visible:ring-accent"
        >
          <Globe size={14} aria-hidden="true" className="mr-1.5 text-muted shrink-0" />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SUPPORTED_LOCALES.map(locale => (
            <SelectItem key={locale} value={locale} lang={locale} className="text-xs">
              {LOCALE_LABELS[locale]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </nav>
  );
}
