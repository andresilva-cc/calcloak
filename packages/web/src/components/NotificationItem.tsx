import { AlertCircle, AlertTriangle, Info, X } from 'lucide-react';
import type React from 'react';
import { formatDistanceToNow } from 'date-fns';
import { enUS } from 'date-fns/locale';
import { useTranslation } from 'react-i18next';

import type { NotificationResponse } from '@calcloak/shared/types';

import { DATE_FNS_LOCALES } from '../lib/date-locales.js';
import { cn } from '../lib/utils.js';

export type Notification = NotificationResponse;

interface NotificationItemProps {
  notification: Notification;
  onMarkRead: (id: string) => void;
  onNavigate: (url: string, notification: Notification) => void;
  onDismiss: (id: string) => void;
}

function SeverityIcon({ severity }: { severity: Notification['severity'] }): React.ReactElement {
  if (severity === 'error') {
    return <AlertCircle className="h-5 w-5 shrink-0 text-error" aria-hidden="true" />;
  }
  if (severity === 'warning') {
    return <AlertTriangle className="h-5 w-5 shrink-0 text-warning" aria-hidden="true" />;
  }
  return <Info className="h-5 w-5 shrink-0 text-accent" aria-hidden="true" />;
}

// t() is strictly typed to known keys, but notification keys come from the DB as plain strings.
// Cast to a generic TFunction to allow dynamic key translation at runtime.
type TFunctionLoose = (key: string, options?: Record<string, string>) => string;

export function NotificationItem({ notification, onMarkRead, onNavigate, onDismiss }: NotificationItemProps): React.ReactElement {
  const { t: tTyped, i18n } = useTranslation();
  const t = tTyped as unknown as TFunctionLoose;
  const isRead = notification.readAt !== null;

  function safeNavigate(url: string): void {
    if (url.startsWith('/')) {
      onNavigate(url, notification);
    }
  }

  function handleReadAndNavigate(): void {
    if (!isRead) {
      onMarkRead(notification.id);
    }
    if (notification.actionUrl) {
      safeNavigate(notification.actionUrl);
    }
  }

  function handleDismiss(): void {
    onDismiss(notification.id);
  }

  const dateFnsLocale = DATE_FNS_LOCALES[i18n.language] ?? enUS;
  const timestamp = formatDistanceToNow(new Date(notification.createdAt), { addSuffix: true, locale: dateFnsLocale });

  return (
    <div
      className={cn(
        'group flex items-center gap-3 px-4 py-3 transition-colors',
        isRead
          ? 'bg-surface hover:bg-surface-hover'
          : 'border-l-2 border-l-accent bg-surface-hover hover:bg-surface-hover',
      )}
    >
      <SeverityIcon severity={notification.severity} />
      {/* Row content — primary read/navigate button + optional action button, stacked vertically */}
      <div className="min-w-0 flex-1">
        {/* Primary action: mark read + navigate (if actionUrl present) */}
        <button
          type="button"
          onClick={handleReadAndNavigate}
          className="w-full cursor-pointer text-left"
        >
          <div className="flex items-start justify-between gap-2">
            <p
              className={cn(
                'truncate text-sm text-primary',
                isRead ? 'font-medium' : 'font-semibold',
              )}
            >
              {t(notification.title, notification.params ?? undefined)}
            </p>
            <span
              className="shrink-0 text-xs text-muted"
              title={notification.createdAt}
              aria-label={t('notifications.timestamp_aria', { time: timestamp })}
            >
              {timestamp}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-secondary">
            {t(notification.description, notification.params ?? undefined)}
          </p>
        </button>
        {/* Action button — independently focusable sibling below the primary button */}
        {notification.actionLabel != null && notification.actionUrl != null && (
          <button
            type="button"
            onClick={handleReadAndNavigate}
            className="mt-1 cursor-pointer text-xs font-medium text-accent underline-offset-4 hover:underline"
          >
            {t(notification.actionLabel)}
          </button>
        )}
      </div>
      {/* Dismiss button — sibling of the content area, not nested inside primary */}
      <button
        type="button"
        aria-label={t('notifications.dismiss_aria')}
        onClick={handleDismiss}
        className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded opacity-0 transition-opacity hover:bg-surface-hover focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
      >
        <X className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
      </button>
    </div>
  );
}
