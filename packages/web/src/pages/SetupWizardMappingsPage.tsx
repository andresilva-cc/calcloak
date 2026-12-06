import { ArrowRight, ChevronLeft, ChevronRight, Info, Link2 } from 'lucide-react';
import type React from 'react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import type { CalendarResponse } from '@calcloak/shared/types';
import { SYNC_MAPPING_NAME_MAX_LEN } from '@calcloak/shared/types';

import { api } from '../api.js';
import { WizardLayout } from '../components/layouts/WizardLayout.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { Label } from '../components/ui/label.js';

type Calendar = CalendarResponse;

interface PendingMapping {
  sourceCalendar: Calendar;
  destinationCalendar: Calendar;
  name: string;
}

function MappingRowSkeleton(): React.ReactElement {
  return (
    <div className="flex items-center gap-4 py-4 px-6" aria-hidden="true">
      <div className="h-5 w-5 animate-pulse rounded-full bg-surface-hover" />
      <div className="h-4 w-32 animate-pulse rounded bg-surface-hover" />
      <div className="mx-2 h-4 w-4 animate-pulse rounded bg-surface-hover" />
      <div className="h-5 w-5 animate-pulse rounded-full bg-surface-hover" />
      <div className="h-4 w-32 animate-pulse rounded bg-surface-hover" />
    </div>
  );
}

export function SetupWizardMappingsPage(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [mappings, setMappings] = useState<PendingMapping[]>([]);
  const [loading, setLoading] = useState(true);

  const wizardSteps = [
    { label: t('setup.wizard_steps.accounts') },
    { label: t('setup.wizard_steps.calendars') },
    { label: t('setup.wizard_steps.mappings') },
    { label: t('setup.wizard_steps.confirm') },
  ];

  useEffect(() => {
    const sourcesRaw = localStorage.getItem('setup_sources');
    const destinationId = localStorage.getItem('setup_destination') ?? '';

    if (!sourcesRaw || !destinationId) {
      void navigate('/setup/calendars');
      return;
    }

    let sourceIds: string[];
    try {
      sourceIds = JSON.parse(sourcesRaw) as string[];
    }
    catch {
      toast.warning(t('setup.mapping.selection_lost'));
      void navigate('/setup/calendars');
      return;
    }

    setLoading(true);
    api.get<Calendar[]>('/calendars')
      .then((allCalendars) => {
        const destination = allCalendars.find(c => c.id === destinationId);
        if (destination === undefined) {
          void navigate('/setup/calendars');
          return;
        }
        const pendingMappings: PendingMapping[] = sourceIds
          .map(sourceId => allCalendars.find(c => c.id === sourceId))
          .filter((cal): cal is Calendar => cal !== undefined)
          .map(source => ({ sourceCalendar: source, destinationCalendar: destination, name: '' }));
        setMappings(pendingMappings);
      })
      .catch(() => {
        void navigate('/setup/calendars');
      })
      .finally(() => {
        setLoading(false);
      });
  }, [navigate, t]);

  function removeMapping(index: number): void {
    setMappings(prev => prev.filter((_, i) => i !== index));
  }

  function updateMappingName(index: number, name: string): void {
    setMappings(prev => prev.map((m, i) => i === index ? { ...m, name } : m));
  }

  // M.7: single-account hint — all calendars from one account
  const uniqueAccountEmails = new Set(mappings.flatMap(m => [m.sourceCalendar.accountEmail, m.destinationCalendar.accountEmail]));
  const isSingleAccount = mappings.length > 0 && uniqueAccountEmails.size === 1;

  function handleNext(): void {
    localStorage.setItem('setup_pending_mappings', JSON.stringify(
      mappings.map(m => ({
        sourceCalendarId: m.sourceCalendar.id,
        destinationCalendarId: m.destinationCalendar.id,
        sourceName: m.sourceCalendar.name,
        destinationName: m.destinationCalendar.name,
        sourceEmail: m.sourceCalendar.accountEmail,
        destinationEmail: m.destinationCalendar.accountEmail,
        sourceProvider: m.sourceCalendar.provider,
        destinationProvider: m.destinationCalendar.provider,
        name: m.name.trim().length > 0 ? m.name.trim() : undefined,
      })),
    ));
    void navigate('/setup/confirm');
  }

  if (loading) {
    return (
      <WizardLayout steps={wizardSteps} currentStep={3}>
        <div className="space-y-6">
          <h1 className="font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
            {t('setup.mapping.title')}
          </h1>
          <div
            aria-busy="true"
            aria-label={t('setup.mapping.title')}
            className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle"
          >
            <MappingRowSkeleton />
            <MappingRowSkeleton />
            <MappingRowSkeleton />
          </div>
        </div>
      </WizardLayout>
    );
  }

  return (
    <WizardLayout steps={wizardSteps} currentStep={3}>
      <div className="space-y-6">
        <div>
          <h1 className="font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
            {t('setup.mapping.title')}
          </h1>
          <p className="mt-2 text-sm text-secondary">
            {t('setup.mapping.subtitle')}
          </p>
        </div>

        {/* M.7: single-account hint */}
        {isSingleAccount && (
          <div
            className="flex items-start gap-2 rounded-lg border border-info/20 bg-info-subtle p-3"
            data-testid="single-account-hint"
          >
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info" aria-hidden="true" />
            <span className="text-xs text-info-foreground">{t('mappings.single_account_hint')}</span>
          </div>
        )}

        {mappings.length === 0
          ? (
              <div className="flex flex-col items-center py-12 text-center">
                <Link2 className="mb-4 h-10 w-10 text-muted" aria-hidden="true" />
                <h3 className="text-base font-semibold text-primary">
                  {t('setup.mapping.no_mappings_title')}
                </h3>
                <p className="mt-2 max-w-xs text-sm text-secondary">
                  {t('setup.mapping.no_mappings_body')}
                </p>
                <Button
                  variant="default"
                  className="mt-6"
                  onClick={() => { void navigate('/setup/calendars'); }}
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                  {t('setup.mapping.no_mappings_cta')}
                </Button>
              </div>
            )
          : (
              <div className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle">
                {mappings.map((mapping, index) => (
                  <div
                    key={`${mapping.sourceCalendar.id}-${mapping.destinationCalendar.id}`}
                    className="flex items-start gap-3 px-5 py-4"
                  >
                    <div className="min-w-0 flex-1 space-y-2">
                      <p className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-primary truncate">
                        <span className="truncate">{mapping.sourceCalendar.name}</span>
                        <ArrowRight className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                        <span className="truncate">{mapping.destinationCalendar.name}</span>
                      </p>
                      <p className="flex items-center gap-1.5 text-sm text-secondary truncate">
                        <span className="truncate">{mapping.sourceCalendar.accountEmail}</span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                        <span className="truncate">{mapping.destinationCalendar.accountEmail}</span>
                      </p>
                      {/* M.15: optional name input per mapping */}
                      <div className="space-y-1">
                        <Label
                          htmlFor={`mapping-name-${index}`}
                          className="text-xs text-secondary"
                        >
                          {t('mappings.name_label')}
                          {' '}
                          <span className="text-muted">
                            (
                            {t('common.optional')}
                            )
                          </span>
                        </Label>
                        <Input
                          id={`mapping-name-${index}`}
                          value={mapping.name}
                          onChange={(e) => { updateMappingName(index, e.target.value); }}
                          maxLength={SYNC_MAPPING_NAME_MAX_LEN}
                          placeholder={t('mappings.name_placeholder')}
                          className="h-7 text-sm py-0"
                          data-testid={`mapping-name-input-${index}`}
                        />
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('setup.mapping.remove_aria', {
                        source: mapping.sourceCalendar.name,
                        destination: mapping.destinationCalendar.name,
                      })}
                      onClick={() => { removeMapping(index); }}
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M18 6 6 18" />
                        <path d="m6 6 12 12" />
                      </svg>
                    </Button>
                  </div>
                ))}
              </div>
            )}

        {mappings.length > 0 && (
          <div className="flex items-center justify-between pt-2">
            <Button
              variant="default"
              onClick={() => { void navigate('/setup/calendars'); }}
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              {t('common.back')}
            </Button>
            <Button
              variant="primary"
              onClick={handleNext}
            >
              {t('common.next')}
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
    </WizardLayout>
  );
}
