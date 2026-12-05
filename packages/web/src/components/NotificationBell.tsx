import { Bell } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import type { NotificationsListResponse } from '@calcloak/shared/types';

import { api } from '../api.js';
import { reconnectAccount } from '../lib/reconnect.js';
import { cn } from '../lib/utils.js';
import { NotificationItem } from './NotificationItem.js';
import type { Notification } from './NotificationItem.js';
import { Spinner } from './ui/spinner.js';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.js';

interface NotificationBellProps {
  onNavigate: (url: string) => void;
}

export function NotificationBell({ onNavigate }: NotificationBellProps): React.ReactElement {
  const { t } = useTranslation();
  const [unreadCount, setUnreadCount] = useState(0);
  const [panelOpen, setPanelOpen] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [panelLoading, setPanelLoading] = useState(false);
  const prevUnreadCount = useRef(0);
  const [unreadAnnouncement, setUnreadAnnouncement] = useState('');

  const fetchUnreadCount = useCallback((): void => {
    if (document.visibilityState !== 'visible') {
      return;
    }
    void api.get<NotificationsListResponse>('/notifications?unread=true')
      .then((data) => {
        setUnreadCount(data.unreadCount);
      })
      .catch((err: unknown) => {
        console.error('Failed to fetch notification count', err);
      });
  }, []);

  useEffect(() => {
    fetchUnreadCount();
    const interval = setInterval(fetchUnreadCount, 30_000);
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        fetchUnreadCount();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [fetchUnreadCount]);

  useEffect(() => {
    if (!panelOpen) {
      return;
    }
    setPanelLoading(true);
    void api.get<NotificationsListResponse>('/notifications')
      .then((data) => {
        setNotifications(data.notifications);
      })
      .catch((err: unknown) => {
        console.error('Failed to fetch notifications', err);
      })
      .finally(() => {
        setPanelLoading(false);
      });
  }, [panelOpen]);

  function handleMarkRead(id: string): void {
    const now = new Date().toISOString();
    setNotifications(prev =>
      prev.map(n => n.id === id ? { ...n, readAt: now } : n),
    );
    setUnreadCount(prev => Math.max(0, prev - 1));
    void api.patch(`/notifications/${id}/read`)
      .catch((err: unknown) => {
        console.error('Failed to mark notification as read', err);
        setNotifications(prev =>
          prev.map(n => n.id === id ? { ...n, readAt: null } : n),
        );
        setUnreadCount(prev => prev + 1);
      });
  }

  function handleMarkAllRead(): void {
    const prevNotifications = notifications;
    const prevCount = unreadCount;
    const now = new Date().toISOString();
    setNotifications(prev => prev.map(n => ({ ...n, readAt: now })));
    setUnreadCount(0);
    void api.post('/notifications/read-all')
      .catch((err: unknown) => {
        console.error('Failed to mark all notifications as read', err);
        setNotifications(prevNotifications);
        setUnreadCount(prevCount);
        toast.error(t('notifications.mark_all_error'));
      });
  }

  function handleDismiss(id: string): void {
    const snapshot = notifications;
    const dismissed = notifications.find(n => n.id === id);
    setNotifications(prev => prev.filter(n => n.id !== id));
    if (dismissed?.readAt === null) {
      setUnreadCount(prev => Math.max(0, prev - 1));
    }
    void api.delete(`/notifications/${id}`)
      .catch((err: unknown) => {
        console.error('Failed to dismiss notification', err);
        setNotifications(snapshot);
        if (dismissed?.readAt === null) {
          setUnreadCount(prev => prev + 1);
        }
      });
  }

  function handleClearAll(): void {
    const snapshot = notifications;
    const prevCount = unreadCount;
    setNotifications([]);
    setUnreadCount(0);
    void api.delete('/notifications')
      .catch((err: unknown) => {
        console.error('Failed to clear notifications', err);
        setNotifications(snapshot);
        setUnreadCount(prevCount);
        toast.error(t('notifications.clear_all_error'));
      });
  }

  function handleNavigate(url: string, notification?: Notification): void {
    setPanelOpen(false);
    // NOTE: coupling to i18n key string — a future structured `actionType` field would be more robust;
    // rename this key deliberately to avoid silent breakage here.
    if (
      notification?.actionLabel === 'notifications.action_reconnect_account'
      && notification.params?.['provider'] != null
    ) {
      const provider = notification.params['provider'] as 'google' | 'microsoft';
      // reconnect identity guard: pass accountId when the notification carries
      // one (added after). Older notifications created before this change won't
      // have it — the guard simply doesn't apply then, same as before.
      const accountId = notification.params['accountId'];
      sessionStorage.setItem('calcloak_reconnect', '1');
      void reconnectAccount(provider, accountId).then((errMsg) => {
        if (errMsg !== null) {
          sessionStorage.removeItem('calcloak_reconnect');
          toast.error(errMsg);
        }
      });
      return;
    }
    onNavigate(url);
  }

  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    // Announce only when unreadCount increases (new notifications arrived)
    if (unreadCount > prevUnreadCount.current) {
      setUnreadAnnouncement(tRef.current('notifications.live_count', { count: unreadCount }));
    }
    else {
      setUnreadAnnouncement('');
    }
    prevUnreadCount.current = unreadCount;
  }, [unreadCount]);

  const bellAriaLabel = unreadCount > 0
    ? t('notifications.bell_aria_unread', { count: unreadCount })
    : t('notifications.bell_aria');

  const badgeText = unreadCount > 9 ? '9+' : String(unreadCount);
  const hasNewUnread = unreadCount > 0 && prevUnreadCount.current === 0;

  return (
    <>
      <Popover open={panelOpen} onOpenChange={setPanelOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={bellAriaLabel}
            className="relative flex h-10 w-10 cursor-pointer items-center justify-center rounded-lg text-secondary transition-colors hover:bg-surface-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas"
          >
            <Bell className="h-5 w-5" aria-hidden="true" />
            {unreadCount > 0 && (
              <span
                className={cn(
                  'absolute -right-1 -top-1 flex min-h-[18px] min-w-[18px] items-center justify-center rounded-full border-2 border-canvas bg-error-fill px-1 text-2xs font-medium text-white',
                  hasNewUnread && 'animate-in zoom-in-0 duration-150',
                )}
                aria-hidden="true"
              >
                {badgeText}
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={8}
          className="w-96 overflow-hidden p-0"
          role="dialog"
          aria-label={t('notifications.panel_aria')}
        >
          {/* Panel header */}
          <div className="flex items-center justify-between border-b border-subtle px-4 py-3">
            <span className="text-sm font-medium text-primary">
              {t('notifications.title')}
            </span>
            <div className="flex items-center gap-3">
              {notifications.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="cursor-pointer text-xs font-medium text-accent underline-offset-4 hover:underline"
                >
                  {t('notifications.clear_all')}
                </button>
              )}
              <button
                type="button"
                onClick={handleMarkAllRead}
                disabled={unreadCount === 0}
                className="cursor-pointer text-xs font-medium text-accent underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:text-muted disabled:no-underline"
              >
                {t('notifications.mark_all_read')}
              </button>
            </div>
          </div>

          {/* Panel content */}
          <div className="max-h-[28rem] overflow-y-auto">
            {panelLoading
              ? (
                  <div className="flex items-center justify-center py-8">
                    <Spinner className="text-muted" label={t('notifications.loading')} />
                  </div>
                )
              : notifications.length === 0
                ? (
                    <div className="flex flex-col items-center justify-center gap-2 py-8">
                      <Bell className="h-6 w-6 text-muted" aria-hidden="true" />
                      <p className="text-sm text-secondary">
                        {t('notifications.empty')}
                      </p>
                    </div>
                  )
                : (
                    <div role="list" aria-label={t('notifications.list_aria')}>
                      {notifications.map((notification, index) => (
                        <React.Fragment key={notification.id}>
                          <div role="listitem">
                            <NotificationItem
                              notification={notification}
                              onMarkRead={handleMarkRead}
                              onNavigate={(url, n) => { handleNavigate(url, n); }}
                              onDismiss={handleDismiss}
                            />
                          </div>
                          {index < notifications.length - 1 && (
                            <div className="h-px bg-subtle" aria-hidden="true" />
                          )}
                        </React.Fragment>
                      ))}
                    </div>
                  )}
          </div>
        </PopoverContent>
      </Popover>

      {/* One-shot live region: announces only when unreadCount increases */}
      <div
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {unreadAnnouncement}
      </div>
    </>
  );
}
