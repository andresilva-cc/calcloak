import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { ParseKeys } from 'i18next';
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import type { CalendarResponse, CalendarsResponse } from '@calcloak/shared/types';

import { api } from '../api.js';
import { getUserFriendlyError } from '../lib/error.js';
import { WizardLayout } from '../components/layouts/WizardLayout.js';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { GradientSeparator } from '../components/ui/gradient-separator.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { RadioGroup, RadioGroupItem } from '../components/ui/radio-group.js';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../components/ui/tooltip.js';

type Calendar = CalendarResponse;

interface CalendarsByAccount {
  [email: string]: Calendar[];
}

function CalendarRowSkeleton(): React.ReactElement {
  return (
    <div className="flex items-center gap-3 py-2" aria-hidden="true">
      <div className="h-4 w-4 animate-pulse rounded bg-surface-hover" />
      <div className="h-4 w-40 animate-pulse rounded bg-surface-hover" />
    </div>
  );
}

function groupByAccount(calendars: Calendar[]): CalendarsByAccount {
  const groups: CalendarsByAccount = {};
  for (const cal of calendars) {
    const existing = groups[cal.accountEmail];
    if (existing !== undefined) {
      existing.push(cal);
    }
    else {
      groups[cal.accountEmail] = [cal];
    }
  }
  return groups;
}

const KIND_BADGE_KEYS: Record<string, ParseKeys> = {
  holiday: 'setup.calendars.calendar_kind_holiday',
  birthday: 'setup.calendars.calendar_kind_birthday',
  subscribed: 'setup.calendars.calendar_kind_subscribed',
  shared: 'setup.calendars.calendar_kind_shared',
  group: 'setup.calendars.calendar_kind_shared',
};

function CalendarKindBadges({
  cal,
}: {
  cal: Calendar;
}): React.ReactElement | null {
  const { t } = useTranslation();
  const badges: React.ReactElement[] = [];

  const kindKey = cal.calendarKind !== null ? KIND_BADGE_KEYS[cal.calendarKind] : undefined;
  if (kindKey !== undefined) {
    badges.push(
      <Badge key="kind" variant="neutral" className="shrink-0">
        {t(kindKey)}
      </Badge>,
    );
  }

  if (cal.isWritable === false) {
    badges.push(
      <Badge key="readonly" variant="neutral" className="shrink-0">
        {t('setup.calendars.read_only_badge')}
      </Badge>,
    );
  }

  if (cal.accessRole === 'freeBusyReader') {
    badges.push(
      <Badge key="freebusy" variant="neutral" className="shrink-0">
        {t('setup.calendars.freebusy_source_badge')}
      </Badge>,
    );
  }

  if (badges.length === 0) {
    return null;
  }

  return <span className="flex items-center gap-1 ml-1">{badges}</span>;
}

function SourceCalendarsContent({
  loading,
  calendars,
  destinationId,
  selectedSources,
  onToggle,
}: {
  loading: boolean;
  calendars: Calendar[];
  destinationId: string | null;
  selectedSources: Set<string>;
  onToggle: (id: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  if (loading) {
    return (
      <>
        <CalendarRowSkeleton />
        <CalendarRowSkeleton />
        <CalendarRowSkeleton />
      </>
    );
  }

  const groups = groupByAccount(calendars);

  if (calendars.length === 0) {
    return (
      <p className="text-sm text-secondary">
        {t('setup.calendars.no_calendars')}
      </p>
    );
  }

  return (
    <TooltipProvider>
      <>
        {Object.entries(groups).map(([accountEmail, cals]) => (
          <div key={accountEmail} className="space-y-2">
            <p className="text-xs font-medium text-accent">
              {accountEmail}
            </p>
            {cals.map((cal) => {
              const isDestination = cal.id === destinationId;
              const isFreeBusy = cal.accessRole === 'freeBusyReader';
              const isDisabled = isDestination || isFreeBusy;
              const isChecked = selectedSources.has(cal.id);

              const disabledTooltip = isDestination
                ? t('setup.calendars.destination_aria')
                : isFreeBusy
                  ? t('setup.calendars.freebusy_source_tooltip')
                  : undefined;

              const reasonId = isDisabled ? `src-reason-${cal.id}` : undefined;

              const row = (
                <label
                  key={cal.id}
                  className={`flex items-start gap-3 px-5 py-3 -mx-5 text-sm text-primary transition-colors hover:bg-surface-hover ${
                    isDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
                  }`}
                >
                  <Checkbox
                    checked={isChecked}
                    disabled={isDisabled}
                    aria-disabled={isDisabled || undefined}
                    aria-describedby={reasonId}
                    onCheckedChange={() => { onToggle(cal.id); }}
                  />
                  <span className="flex flex-col">
                    <span className="flex items-center gap-1">
                      <span>{cal.name}</span>
                      <CalendarKindBadges cal={cal} />
                    </span>
                    {disabledTooltip !== undefined && (
                      <span id={reasonId} className="mt-0.5 text-xs text-secondary">
                        {disabledTooltip}
                      </span>
                    )}
                  </span>
                </label>
              );

              if (disabledTooltip !== undefined) {
                return (
                  <Tooltip key={cal.id}>
                    <TooltipTrigger asChild>
                      {row}
                    </TooltipTrigger>
                    <TooltipContent>
                      {disabledTooltip}
                    </TooltipContent>
                  </Tooltip>
                );
              }

              return (
                <React.Fragment key={cal.id}>
                  {row}
                </React.Fragment>
              );
            })}
          </div>
        ))}
      </>
    </TooltipProvider>
  );
}

function DestinationCalendarsContent({
  loading,
  calendars,
  destinationId,
  selectedSources,
  onSelect,
}: {
  loading: boolean;
  calendars: Calendar[];
  destinationId: string | null;
  selectedSources: Set<string>;
  onSelect: (id: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  if (loading) {
    return (
      <>
        <CalendarRowSkeleton />
        <CalendarRowSkeleton />
        <CalendarRowSkeleton />
      </>
    );
  }

  const groups = groupByAccount(calendars);

  if (calendars.length === 0) {
    return (
      <p className="text-sm text-secondary">
        {t('setup.calendars.no_writable')}
      </p>
    );
  }

  return (
    <TooltipProvider>
      <RadioGroup value={destinationId ?? ''} onValueChange={onSelect}>
        {Object.entries(groups).map(([accountEmail, cals]) => (
          <div key={accountEmail} className="space-y-2">
            <p className="text-xs font-medium text-accent">
              {accountEmail}
            </p>
            {cals.map((cal) => {
              const isSource = selectedSources.has(cal.id);
              // Fail-closed: require explicit writable evidence — owner/writer accessRole or isWritable===true.
              // Catches freeBusyReader, legacy null isWritable, and plain readers.
              const isNotWritable = !(
                cal.isWritable === true
                || cal.accessRole === 'owner'
                || cal.accessRole === 'writer'
              );
              const isDisabled = isSource || isNotWritable;

              const disabledTooltip = isSource
                ? t('setup.calendars.source_aria')
                : isNotWritable
                  ? t('setup.calendars.read_only_dest_tooltip')
                  : undefined;

              const reasonId = isDisabled ? `dest-reason-${cal.id}` : undefined;

              const row = (
                <label
                  key={cal.id}
                  className={`flex items-start gap-3 px-5 py-3 -mx-5 text-sm text-primary transition-colors hover:bg-surface-hover ${
                    isDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
                  }`}
                >
                  <RadioGroupItem
                    value={cal.id}
                    disabled={isDisabled}
                    aria-disabled={isDisabled || undefined}
                    aria-describedby={reasonId}
                  />
                  <span className="flex flex-col">
                    <span className="flex items-center gap-1">
                      <span>{cal.name}</span>
                      <CalendarKindBadges cal={cal} />
                    </span>
                    {disabledTooltip !== undefined && (
                      <span id={reasonId} className="mt-0.5 text-xs text-secondary">
                        {disabledTooltip}
                      </span>
                    )}
                  </span>
                </label>
              );

              if (disabledTooltip !== undefined) {
                return (
                  <Tooltip key={cal.id}>
                    <TooltipTrigger asChild>
                      {row}
                    </TooltipTrigger>
                    <TooltipContent>
                      {disabledTooltip}
                    </TooltipContent>
                  </Tooltip>
                );
              }

              return (
                <React.Fragment key={cal.id}>
                  {row}
                </React.Fragment>
              );
            })}
          </div>
        ))}
      </RadioGroup>
    </TooltipProvider>
  );
}

export function SetupCalendarsPage(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [calendarNeedsReauth, setCalendarNeedsReauth] = useState(false);
  const [selectedSources, setSelectedSources] = useState<Set<string>>(new Set());
  const [destinationId, setDestinationId] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState(false);

  const wizardSteps = [
    { label: t('setup.wizard_steps.accounts') },
    { label: t('setup.wizard_steps.calendars') },
    { label: t('setup.wizard_steps.mappings') },
    { label: t('setup.wizard_steps.confirm') },
  ];

  function loadCalendars(): void {
    setLoading(true);
    setLoadError(null);
    setCalendarNeedsReauth(false);
    api.get<CalendarsResponse>('/calendars')
      .then((data) => {
        setCalendars(data.calendars ?? []);
        if ((data.reauthAccounts ?? []).length > 0) {
          setCalendarNeedsReauth(true);
        }
      })
      .catch((err) => {
        setLoadError(getUserFriendlyError(err, t('setup.calendars.load_error_title')));
      })
      .finally(() => {
        setLoading(false);
      });
  }

  useEffect(() => {
    loadCalendars();
  }, []);

  function toggleSource(calId: string): void {
    if (calId === destinationId) {
      return;
    }
    setSelectedSources((prev) => {
      const next = new Set(prev);
      if (next.has(calId)) {
        next.delete(calId);
      }
      else {
        next.add(calId);
      }
      return next;
    });
    setConflictError(false);
  }

  function selectDestination(calId: string): void {
    if (selectedSources.has(calId)) {
      setConflictError(true);
      return;
    }
    setDestinationId(calId);
    setConflictError(false);
  }

  function handleNext(): void {
    if (destinationId !== null && selectedSources.has(destinationId)) {
      setConflictError(true);
      return;
    }
    localStorage.setItem('setup_sources', JSON.stringify([...selectedSources]));
    localStorage.setItem('setup_destination', destinationId ?? '');
    void navigate('/setup/mappings');
  }

  const canProceed = selectedSources.size > 0 && destinationId !== null && !conflictError;

  return (
    <WizardLayout steps={wizardSteps} currentStep={2}>
      <div className="space-y-6">
        <div>
          <h1 className="font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
            {t('setup.calendars.title')}
          </h1>
        </div>

        {/* M.20: account needs reauth */}
        {calendarNeedsReauth && (
          <Alert variant="error" data-testid="calendars-reauth-alert">
            <AlertTitle>{t('setup.calendars.reauth_title')}</AlertTitle>
            <AlertDescription>
              {t('setup.calendars.reauth_body')}
              {' '}
              <a
                href="/accounts"
                className="cursor-pointer underline underline-offset-2"
              >
                {t('setup.calendars.reauth_cta')}
              </a>
            </AlertDescription>
          </Alert>
        )}

        {loadError !== null && (
          <Alert variant="error">
            <AlertTitle>{t('setup.calendars.load_error_title')}</AlertTitle>
            <AlertDescription>
              {loadError}
              {' '}
              <button
                type="button"
                className="cursor-pointer underline underline-offset-2"
                onClick={loadCalendars}
              >
                {t('common.retry')}
              </button>
            </AlertDescription>
          </Alert>
        )}

        {conflictError && (
          <Alert variant="warning">
            {t('setup.calendars.conflict_error')}
          </Alert>
        )}

        {/* Content card: overlines always visible; content area shows skeleton or loaded data */}
        <div className="rounded-xl border border-subtle bg-surface p-6 space-y-6">
          {/* Source calendars section */}
          <div>
            <p className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-xs font-semibold uppercase tracking-overline">
              {t('setup.calendars.source_heading')}
            </p>
            <p className="mt-1 text-xs text-secondary">
              {t('setup.calendars.source_subtitle')}
            </p>
            <div className="mt-4 space-y-5">
              <SourceCalendarsContent
                loading={loading}
                calendars={calendars}
                destinationId={destinationId}
                selectedSources={selectedSources}
                onToggle={toggleSource}
              />
            </div>
          </div>

          <GradientSeparator className="max-w-[560px] mx-auto" />

          {/* Destination calendar section */}
          <div>
            <p className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-xs font-semibold uppercase tracking-overline">
              {t('setup.calendars.destination_heading')}
            </p>
            <p className="mt-1 text-xs text-secondary">
              {t('setup.calendars.destination_subtitle')}
            </p>
            <div className="mt-4 space-y-5">
              <DestinationCalendarsContent
                loading={loading}
                calendars={calendars}
                destinationId={destinationId}
                selectedSources={selectedSources}
                onSelect={selectDestination}
              />
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between pt-2">
          <Button
            variant="default"
            onClick={() => { void navigate('/setup/accounts'); }}
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            {t('common.back')}
          </Button>
          <Button
            variant="primary"
            onClick={handleNext}
            disabled={!canProceed || loading}
          >
            {t('common.next')}
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </WizardLayout>
  );
}
