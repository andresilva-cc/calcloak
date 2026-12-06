import { Inbox, Search } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { formatDistanceToNow } from 'date-fns';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../AuthContext.js';
import { api } from '../api.js';
import { DATE_FNS_LOCALES } from '../lib/date-locales.js';
import { getUserFriendlyError } from '../lib/error.js';
import { AuthenticatedLayout } from '../components/layouts/AuthenticatedLayout.js';
import { Alert, AlertDescription } from '../components/ui/alert.js';
import { Avatar } from '../components/ui/avatar.js';
import { Button } from '../components/ui/button.js';
import { EmptyState } from '../components/ui/empty-state.js';
import { Input } from '../components/ui/input.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { Spinner } from '../components/ui/spinner.js';

const PAGE_SIZE = 50;
const SEARCH_THRESHOLD = 20;
const SEARCH_DEBOUNCE_MS = 300;

interface PendingUser {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: string;
}

interface AdminUsersResponse {
  users: PendingUser[];
  hasMore: boolean;
  limit: number;
  offset: number;
}

function SkeletonRows(): React.ReactElement {
  return (
    <>
      {[1, 2, 3].map(n => (
        <div key={n} className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="h-8 w-8 rounded-full shrink-0" />
          <div className="flex-1 min-w-0 space-y-1.5">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3 w-24" />
          </div>
          <Skeleton className="h-8 w-20 shrink-0" />
        </div>
      ))}
    </>
  );
}

export function AdminPendingPage(): React.ReactElement {
  const { t, i18n } = useTranslation();
  useAuth(); // keep context wired; AdminRoute handles the redirect guard

  const [users, setUsers] = useState<PendingUser[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [approvingIds, setApprovingIds] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear debounce timer on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
      }
    };
  }, []);

  // Debounce search input
  function handleSearchChange(e: React.ChangeEvent<HTMLInputElement>): void {
    const val = e.target.value;
    setSearchQuery(val);
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
    }
    debounceRef.current = setTimeout(() => {
      setDebouncedQuery(val);
      setOffset(0);
    }, SEARCH_DEBOUNCE_MS);
  }

  useEffect(() => {
    let cancelled = false;

    async function fetchPage(pageOffset: number, append: boolean): Promise<void> {
      if (!append) setLoading(true);
      setLoadError(null);
      try {
        const params = new URLSearchParams({
          status: 'pending_invite',
          limit: String(PAGE_SIZE),
          offset: String(pageOffset),
        });
        if (debouncedQuery) params.set('email', debouncedQuery);

        const data = await api.get<AdminUsersResponse>(`/admin/users?${params.toString()}`);
        if (cancelled) return;
        if (append) {
          setUsers(prev => [...prev, ...data.users]);
        }
        else {
          setUsers(data.users);
        }
        setHasMore(data.hasMore);
        // Total count from first page (no search) for the subtitle
        if (!debouncedQuery && pageOffset === 0) {
          setTotalCount(data.users.length);
        }
      }
      catch (err) {
        if (cancelled) return;
        setLoadError(getUserFriendlyError(err, t('admin.pending.load_error')));
      }
      finally {
        if (!cancelled) {
          setLoading(false);
          setIsSearching(false);
        }
      }
    }

    if (offset === 0) {
      void fetchPage(0, false);
    }
    else {
      void fetchPage(offset, true);
    }

    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, offset]); // t is intentionally excluded — it's stable in production and unstable in tests

  // When search changes reset offset
  useEffect(() => {
    setIsSearching(true);
  }, [debouncedQuery]);

  function handleLoadMore(): void {
    setOffset(prev => prev + PAGE_SIZE);
  }

  async function handleApprove(user: PendingUser): Promise<void> {
    setApprovingIds(prev => new Set(prev).add(user.id));
    try {
      await api.post(`/admin/users/${user.id}/approve`);
      setUsers(prev => prev.filter(u => u.id !== user.id));
      setTotalCount(prev => Math.max(0, prev - 1));
      toast.success(t('admin.pending.approved_toast', { email: user.email }));
    }
    catch {
      toast.error(t('admin.pending.approve_error'));
    }
    finally {
      setApprovingIds((prev) => {
        const next = new Set(prev);
        next.delete(user.id);
        return next;
      });
    }
  }

  const dateFnsLocale = DATE_FNS_LOCALES[i18n.language]
    ?? DATE_FNS_LOCALES['en-US'];

  const showSearch = totalCount > SEARCH_THRESHOLD || debouncedQuery !== '';
  const isEmpty = !loading && users.length === 0;
  const isEmptySearch = isEmpty && debouncedQuery !== '';

  return (
    <AuthenticatedLayout>
      {/* Page header */}
      <div className="mb-6">
        <p className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-xs font-heading font-semibold uppercase tracking-overline mb-1">
          {t('admin.pending.overline')}
        </p>
        <h1 className="font-heading text-[24px] font-semibold text-primary">
          {t('admin.pending.title')}
        </h1>
        <p className="mt-1 text-sm text-secondary">
          {t('admin.pending.subtitle', { count: totalCount })}
          {hasMore && '+'}
        </p>
      </div>

      {/* Search — only when list is large enough */}
      {showSearch && (
        <div className="mb-4">
          <label htmlFor="pending-search" className="sr-only">
            {t('admin.pending.search_label')}
          </label>
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted pointer-events-none" aria-hidden="true" />
            <Input
              id="pending-search"
              type="search"
              value={searchQuery}
              onChange={handleSearchChange}
              placeholder={t('admin.pending.search_placeholder')}
              className="pl-9"
            />
          </div>
        </div>
      )}

      {/* Load error */}
      {loadError !== null && (
        <Alert variant="error" className="mb-4">
          <AlertDescription className="flex items-center justify-between gap-3">
            <span>{t('admin.pending.load_error')}</span>
            <Button
              variant="default"
              size="sm"
              onClick={() => {
                setOffset(0);
                setLoading(true);
              }}
            >
              {t('admin.pending.retry')}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* List container */}
      <div className="bg-surface border border-subtle rounded-xl overflow-hidden">
        {loading || isSearching
          ? <SkeletonRows />
          : (
              isEmpty
                ? (
                    <EmptyState
                      icon={<Inbox className="h-6 w-6" />}
                      heading={isEmptySearch ? t('admin.pending.no_matches') : t('admin.pending.empty_heading')}
                      description={isEmptySearch ? undefined : t('admin.pending.empty_body')}
                    />
                  )
                : (
                    <ul className="divide-y divide-subtle">
                      {users.map((user) => {
                        const approving = approvingIds.has(user.id);
                        const relTime = formatDistanceToNow(new Date(user.createdAt), {
                          addSuffix: true,
                          locale: dateFnsLocale,
                        });
                        return (
                          <li
                            key={user.id}
                            className="flex items-center gap-3 px-4 py-3 hover:bg-surface-hover"
                          >
                            <Avatar name={user.email} size="sm" className="shrink-0" />
                            <div className="flex-1 min-w-0">
                              {user.displayName !== null && (
                                <p className="text-sm text-primary font-medium truncate">
                                  {user.displayName}
                                </p>
                              )}
                              <p className={user.displayName !== null ? 'text-xs text-muted truncate' : 'text-sm font-medium text-primary truncate'}>
                                {user.email}
                              </p>
                              <p
                                className="text-xs text-muted sm:hidden"
                                title={user.createdAt}
                              >
                                {t('admin.pending.signed_up', { relativeTime: relTime })}
                              </p>
                            </div>
                            <p
                              className="hidden sm:block text-xs text-muted shrink-0"
                              title={user.createdAt}
                            >
                              {t('admin.pending.signed_up', { relativeTime: relTime })}
                            </p>
                            <Button
                              variant="primary"
                              size="sm"
                              className="ml-auto shrink-0"
                              disabled={approving}
                              onClick={() => { void handleApprove(user); }}
                            >
                              {approving
                                ? (
                                    <>
                                      <Spinner size="sm" className="mr-1.5" />
                                      {t('admin.pending.approving')}
                                    </>
                                  )
                                : t('admin.pending.approve')}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  )
            )}
      </div>

      {/* Load more */}
      {hasMore && !loading && (
        <div className="mt-4 flex justify-center">
          <Button variant="default" onClick={handleLoadMore}>
            {t('admin.pending.load_more')}
          </Button>
        </div>
      )}
    </AuthenticatedLayout>
  );
}
