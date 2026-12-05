import { AlertTriangle, ArrowLeftRight, ArrowRight, Calendar, Check, ChevronDown, Info, Link, MoreHorizontal, Pause, Pencil, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { formatDistance, formatDistanceToNow } from 'date-fns';
import { enUS } from 'date-fns/locale';

import type { ParseKeys } from 'i18next';

import type { AccountResponse, BusyBlockType, CalendarResponse, CalendarsResponse, PatchMappingResponse, SyncMappingResponse } from '@calcloak/shared/types';
import { SYNC_MAPPING_NAME_MAX_LEN } from '@calcloak/shared/types';

import { useAuth } from '../AuthContext.js';
import { api, ApiError } from '../api.js';
import { getMappingCreateErrorKey, getUserFriendlyError } from '../lib/error.js';
import { reconnectAccount } from '../lib/reconnect.js';
import { DATE_FNS_LOCALES } from '../lib/date-locales.js';
import { AuthenticatedLayout } from '../components/layouts/AuthenticatedLayout.js';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog.js';
import { EmptyState } from '../components/ui/empty-state.js';
import { Input } from '../components/ui/input.js';
import { Label } from '../components/ui/label.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { Spinner } from '../components/ui/spinner.js';
import { Switch } from '../components/ui/switch.js';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../components/ui/tooltip.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';

const RESUME_CONFIRM_THRESHOLD_MS = 24 * 60 * 60 * 1000;

const LAST_DEST_IDS_KEY = 'calcloak_last_dest_ids';

interface CreateResult {
  calendarId: string;
  calendarName: string;
  succeeded: boolean;
  error?: string;
}

export function MappingsPage(): React.ReactElement {
  const { t, i18n } = useTranslation();
  const { isPending } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [mappings, setMappings] = useState<SyncMappingResponse[]>([]);
  const [calendars, setCalendars] = useState<CalendarResponse[]>([]);
  // reconnect identity guard: the single authoritative source for "which
  // accounts are broken", built from /accounts (id-keyed, covers both needs_reauth
  // and error). Deliberately NOT derived from /calendars — that endpoint excludes a
  // needs_reauth account's calendars entirely (M.20), so a /calendars-derived set (or
  // a /calendars-based calendarId→accountId map) can never confirm the broken account,
  // and a transient /calendars failure would silently empty it (fail-open). Gating both
  // button visibility AND the accountId passed to reconnectAccount on this one set keeps
  // them from disagreeing.
  const [brokenAccountIds, setBrokenAccountIds] = useState<Set<string>>(new Set());
  const [reconnecting, setReconnecting] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SyncMappingResponse | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [resetTarget, setResetTarget] = useState<SyncMappingResponse | null>(null);
  const [resetting, setResetting] = useState(false);
  const [togglingPauseId, setTogglingPauseId] = useState<string | null>(null);
  const [resumeConfirmTarget, setResumeConfirmTarget] = useState<SyncMappingResponse | null>(null);
  const [deleteCleanupState, setDeleteCleanupState] = useState<'idle' | 'in-progress'>('idle');
  const [newMappingOpen, setNewMappingOpen] = useState(false);
  const [newSourceId, setNewSourceId] = useState('');
  const [newDestIds, setNewDestIds] = useState<string[]>([]);
  const [sourcePopoverOpen, setSourcePopoverOpen] = useState(false);
  const [destPopoverOpen, setDestPopoverOpen] = useState(false);
  const [newBidirectional, setNewBidirectional] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createProgress, setCreateProgress] = useState<{ done: number; total: number } | null>(null);
  const [createResults, setCreateResults] = useState<CreateResult[]>([]);
  const [refreshingCalendars, setRefreshingCalendars] = useState(false);
  const [newMappingName, setNewMappingName] = useState('');
  const [calendarNeedsReauth, setCalendarNeedsReauth] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [newBusyBlockType, setNewBusyBlockType] = useState<'default' | 'outOfOffice' | 'focusTime'>('default');
  // merged "Edit mapping" dialog: Details (name, busy block type) always visible,
  // Calendars (source/destination/direction) collapsed by default.
  const [editTarget, setEditTarget] = useState<SyncMappingResponse | null>(null);
  const [editName, setEditName] = useState('');
  const [editBusyBlockType, setEditBusyBlockType] = useState<BusyBlockType>('default');
  const [editApplyToExisting, setEditApplyToExisting] = useState(false);
  const [editCalendarsOpen, setEditCalendarsOpen] = useState(false);
  const [editSourceId, setEditSourceId] = useState('');
  const [editDestId, setEditDestId] = useState('');
  const [editBidirectional, setEditBidirectional] = useState(false);
  const [editSourcePopoverOpen, setEditSourcePopoverOpen] = useState(false);
  const [editDestPopoverOpen, setEditDestPopoverOpen] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  // records the exact (name, busyBlockType) pair last successfully PATCHed this
  // dialog session. editTarget stays frozen at dialog-open (it's also the baseline for the
  // Calendars section); editNameDirty/editBusyBlockTypeDirty diff against this value instead,
  // once it's set, so a revert back to editTarget's original value after a partial failure is
  // still correctly detected as dirty relative to what's actually persisted, and a retry with
  // no further changes correctly skips resending the PATCH.
  const [editLastPatchedDetails, setEditLastPatchedDetails] = useState<{ name: string | null; busyBlockType: BusyBlockType } | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function loadData(): void {
    // Skip fetch for pending users — /sync-mappings, /calendars, /accounts are requireActive-gated
    if (isPending) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    setCalendarNeedsReauth(false);
    Promise.all([
      api.get<SyncMappingResponse[]>('/sync-mappings'),
      api.get<CalendarsResponse>('/calendars').catch(() => ({ calendars: [] as CalendarResponse[], reauthAccounts: [] })),
      api.get<AccountResponse[]>('/accounts').catch(() => [] as AccountResponse[]),
    ])
      .then(([maps, calData, accounts]) => {
        setMappings(maps);
        setCalendars(calData.calendars ?? []);
        if ((calData.reauthAccounts ?? []).length > 0) {
          setCalendarNeedsReauth(true);
        }
        setBrokenAccountIds(new Set(
          accounts.filter(a => a.status === 'needs_reauth' || a.status === 'error').map(a => a.id),
        ));
      })
      .catch((err) => {
        setLoadError(getUserFriendlyError(err, t('mappings.load_error_title')));
      })
      .finally(() => {
        setLoading(false);
      });
  }

  useEffect(() => {
    loadData();
  }, [isPending]);

  // Auto-open new mapping dialog when navigated with ?new
  useEffect(() => {
    if (searchParams.has('new')) {
      setNewMappingOpen(true);
      setSearchParams({}, { replace: true });
    }
  }, []);

  // apply default destinations when dialog opens after calendar data loads.
  // Delegates to getDefaultDestIds so source-exclusion + writable-validation apply identically
  // on both the handleOpenNewMappingDialog and ?new auto-open paths.
  useEffect(() => {
    if (!newMappingOpen || loading) {
      return;
    }
    setNewDestIds((prev) => {
      if (prev.length > 0) {
        return prev;
      }
      return getDefaultDestIds(newSourceId);
    });
  }, [newMappingOpen, loading]);

  async function handleDelete(): Promise<void> {
    if (deleteTarget === null) {
      return;
    }
    setDeleting(true);
    setDeleteCleanupState('in-progress');
    try {
      await api.post(`/sync-mappings/${deleteTarget.id}/cleanup`);
      const deletedId = deleteTarget.id;
      setMappings(prev => prev.filter(m => m.id !== deletedId));
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(deletedId);
        return next;
      });
      toast.success(t('mappings.mapping_deleted_with_cleanup'));
      setDeleteTarget(null);
      setDeleteCleanupState('idle');
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('mappings.load_error_title')));
      setDeleteCleanupState('idle');
    }
    finally {
      setDeleting(false);
    }
  }

  async function handleReset(): Promise<void> {
    if (resetTarget === null) {
      return;
    }
    setResetting(true);
    try {
      await api.post(`/sync-mappings/${resetTarget.id}/reset`);
      toast.success(t('mappings.reset_started'));
      setResetTarget(null);
      // Reset also clears any existing pause (repository.ts clearPauseStateForReset) —
      // refetch so a mapping that was showing "Paused" doesn't keep rendering stale.
      loadData();
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('mappings.reset_failed')));
    }
    finally {
      setResetting(false);
    }
  }

  async function handleCreate(): Promise<void> {
    setCreateResults([]);
    if (!newSourceId || submittableDestIds.length === 0) {
      return;
    }
    setCreating(true);
    const total = submittableDestIds.length;
    if (total > 2) {
      setCreateProgress({ done: 0, total });
    }
    const results: CreateResult[] = [];
    for (const destId of submittableDestIds) {
      const destCal = calendars.find(c => c.id === destId);
      const calendarName = destCal?.name ?? destId;
      try {
        const trimmedName = newMappingName.trim();
        await api.post('/sync-mappings', {
          sourceCalendarId: newSourceId,
          destinationCalendarId: destId,
          bidirectional: newBidirectional,
          name: trimmedName.length > 0 ? trimmedName : undefined,
          busyBlockType: newBusyBlockType,
        });
        results.push({ calendarId: destId, calendarName, succeeded: true });
      }
      catch (err) {
        const errorKey = getMappingCreateErrorKey(err);
        results.push({
          calendarId: destId,
          calendarName,
          succeeded: false,
          error: errorKey !== null ? t(errorKey) : getUserFriendlyError(err, t('common.error_generic')),
        });
      }
      if (total > 2) {
        setCreateProgress({ done: results.length, total });
      }
    }
    setCreating(false);
    setCreateProgress(null);
    const succeeded = results.filter(r => r.succeeded);
    const failed = results.filter(r => !r.succeeded);
    if (failed.length === 0) {
      try {
        localStorage.setItem(LAST_DEST_IDS_KEY, JSON.stringify(submittableDestIds));
      }
      catch {
        // Safari private mode / storage quota exceeded — non-fatal
      }
      toast.success(t('mappings.mappings_created', { count: succeeded.length }));
      setNewMappingOpen(false);
      setNewSourceId('');
      setNewDestIds([]);
      setNewBidirectional(false);
      setNewMappingName('');
      setNewBusyBlockType('default');
      loadData();
    }
    else if (succeeded.length === 0) {
      toast.error(t('mappings.create_all_failed'));
      setCreateResults(results);
    }
    else {
      toast.warning(t('mappings.create_partial_failed'));
      setCreateResults(results);
    }
  }

  async function handleRefreshCalendars(): Promise<void> {
    if (refreshingCalendars) {
      return;
    }
    setRefreshingCalendars(true);
    const snapshot = calendars.map(c => `${c.id}:${c.name}:${String(c.isWritable)}`).sort().join(',');
    try {
      const accountIds = [...new Set(calendars.map(c => c.accountId))];
      await Promise.all(
        accountIds.map(id => api.post<void>(`/accounts/${id}/refresh-calendars`)),
      );
      // Poll for updated list — worker takes ~1–3s to process
      const MAX_ATTEMPTS = 5;
      const POLL_INTERVAL_MS = 1500;
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        await new Promise<void>(r => setTimeout(r, POLL_INTERVAL_MS));
        const updated = await api.get<CalendarsResponse>('/calendars');
        const newSignature = (updated.calendars ?? []).map(c => `${c.id}:${c.name}:${String(c.isWritable)}`).sort().join(',');
        if (newSignature !== snapshot) {
          if (mountedRef.current) {
            setCalendars(updated.calendars ?? []);
          }
          break;
        }
      }
      toast.success(t('accounts.refresh_calendars_success'));
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('accounts.refresh_calendars_error')));
    }
    finally {
      setRefreshingCalendars(false);
    }
  }

  // populate the merged Edit mapping dialog from the current mapping state.
  function handleOpenEditMapping(mapping: SyncMappingResponse): void {
    setEditTarget(mapping);
    setEditName(mapping.name ?? '');
    setEditBusyBlockType(mapping.busyBlockType ?? 'default');
    setEditApplyToExisting(false);
    setEditCalendarsOpen(false);
    setEditSourceId(mapping.sourceCalendar.id);
    setEditDestId(mapping.destinationCalendar.id);
    setEditBidirectional(mapping.bidirectional);
    setEditSourcePopoverOpen(false);
    setEditDestPopoverOpen(false);
    setEditLastPatchedDetails(null);
  }

  // diff the form and call only what changed: PATCH for name/busy-block-type,
  // repoint for source/destination/direction (any of the three triggers a full rebuild),
  // and — only when calendars are untouched — an optional reset to apply a busy-block-type
  // change to already-created blocks. PATCH always runs first so a later repoint/reset
  // failure can be reported as a partial success instead of a blanket failure.
  async function handleSaveMapping(): Promise<void> {
    if (editTarget === null) {
      return;
    }
    const mappingId = editTarget.id;
    if (!editDetailsDirty && !editCalendarsDirty && !editBusyBlockTypeChangedFromOriginal) {
      setEditTarget(null);
      return;
    }

    const trimmedName = editName.trim();
    const patchedName = trimmedName.length > 0 ? trimmedName : null;
    if (editDetailsDirty && trimmedName.length > SYNC_MAPPING_NAME_MAX_LEN) {
      toast.error(t('mappings.name_too_long'));
      return;
    }

    // Details already persisted (PATCH succeeded, this attempt or an earlier retry) but a
    // later repoint/reset call failed — say so before reporting the rebuild failure, so the
    // user isn't told the whole save failed when half of it landed. editDetailsDirty already
    // diffs against what's actually persisted (see editPersistedDetails above), so a retry
    // where nothing changed since a successful PATCH correctly skips both the resend and
    // this toast, with no separate "already sent" tracking needed here.
    function reportDetailsSavedIfDirty(): void {
      if (editDetailsDirty) {
        toast.success(t('mappings.edit_success'));
      }
    }

    setSavingEdit(true);
    try {
      if (editDetailsDirty) {
        try {
          await api.patch<PatchMappingResponse>(`/sync-mappings/${mappingId}`, {
            name: patchedName,
            busyBlockType: editBusyBlockType,
          });
          setMappings(prev => prev.map(m => m.id === mappingId
            ? { ...m, name: patchedName, busyBlockType: editBusyBlockType }
            : m));
          setEditLastPatchedDetails({ name: patchedName, busyBlockType: editBusyBlockType });
        }
        catch (err) {
          toast.error(getUserFriendlyError(err, t('mappings.edit_failed')));
          return;
        }
      }

      if (editCalendarsDirty) {
        try {
          await api.post(`/sync-mappings/${mappingId}/repoint`, {
            sourceCalendarId: editSourceId,
            destinationCalendarId: editDestId,
            bidirectional: editBidirectional,
          });
          toast.success(t('mappings.repoint_started'));
          setEditTarget(null);
          loadData();
        }
        catch (err) {
          reportDetailsSavedIfDirty();
          // The paused-for-safety/permission conflict and the duplicate-calendar-pair
          // conflict both used to return the same { code: CONFLICT, status: 409 } from the
          // API — status/code alone couldn't tell them apart. The backend now returns a
          // distinct MAPPING_PAUSED code for the paused case (syncMappings.ts) so this stays
          // correct regardless of how either message is worded. Everything else (including
          // CONFLICT-as-duplicate, REVERSE_MAPPING_EXISTS) defers to the specific-code lookup
          // before falling back to the generic 503/failed messages.
          if (err instanceof ApiError && err.code === 'MAPPING_PAUSED') {
            toast.error(t('mappings.repoint_paused_blocked'));
          }
          else if (err instanceof ApiError && err.status === 503) {
            toast.error(t('mappings.repoint_unavailable'));
          }
          else {
            const errorKey = getMappingCreateErrorKey(err);
            toast.error(errorKey !== null ? t(errorKey) : t('mappings.repoint_failed'));
          }
        }
      }
      else if (editBusyBlockTypeChangedFromOriginal && editApplyToExisting && !editPausedForSafety) {
        // Calendars are untouched — repoint (which already tears down and rebuilds) didn't
        // run, so reset is the only way to apply the new type to already-created blocks.
        try {
          await api.post(`/sync-mappings/${mappingId}/reset`);
          toast.success(t('mappings.edit_type_applied'));
          setEditTarget(null);
          // Reset also clears any pause (repository.ts clearPauseStateForReset) — refetch so
          // a mapping that was showing "Paused" doesn't keep rendering stale after this call.
          loadData();
        }
        catch (err) {
          reportDetailsSavedIfDirty();
          toast.error(getUserFriendlyError(err, t('mappings.reset_failed')));
        }
      }
      else {
        toast.success(t('mappings.edit_success'));
        setEditTarget(null);
      }
    }
    finally {
      setSavingEdit(false);
    }
  }

  async function handleReconnect(provider: string, email: string, accountId?: string): Promise<void> {
    setReconnecting(email);
    const err = await reconnectAccount(provider as 'google' | 'microsoft', accountId);
    if (err !== null) {
      toast.error(err);
      setReconnecting(null);
    }
  }

  async function handlePause(mapping: SyncMappingResponse): Promise<void> {
    setTogglingPauseId(mapping.id);
    try {
      await api.post(`/sync-mappings/${mapping.id}/pause`);
      setMappings(prev => prev.map(m => m.id === mapping.id ? { ...m, pausedAt: new Date().toISOString() } : m));
      toast.success(t('mappings.pause_success'));
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('mappings.pause_failed')));
    }
    finally {
      setTogglingPauseId(null);
    }
  }

  async function handleUnpause(mapping: SyncMappingResponse): Promise<void> {
    setTogglingPauseId(mapping.id);
    try {
      await api.post(`/sync-mappings/${mapping.id}/unpause`);
      setMappings(prev => prev.map(m => m.id === mapping.id ? { ...m, pausedAt: null } : m));
      toast.success(t('mappings.resume_success'));
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('mappings.resume_failed')));
    }
    finally {
      setTogglingPauseId(null);
    }
  }

  function handleResumeClick(mapping: SyncMappingResponse): void {
    const pausedAt = mapping.pausedAt;
    if (pausedAt !== null && Date.now() - new Date(pausedAt).getTime() >= RESUME_CONFIRM_THRESHOLD_MS) {
      setResumeConfirmTarget(mapping);
    }
    else {
      void handleUnpause(mapping);
    }
  }

  async function handlePauseInsteadOfDelete(mapping: SyncMappingResponse): Promise<void> {
    setDeleteTarget(null);
    await handlePause(mapping);
  }

  async function handleBulkDelete(): Promise<void> {
    if (selectedIds.size === 0) {
      return;
    }
    setBulkDeleting(true);
    try {
      const ids = [...selectedIds];
      const result = await api.post<{ deleted: string[]; skipped: string[] }>('/sync-mappings/bulk-cleanup', { ids });
      setMappings(prev => prev.filter(m => !result.deleted.includes(m.id)));
      setSelectedIds(new Set());
      setBulkDeleteOpen(false);
      if (result.deleted.length > 0) {
        toast.success(t('mappings.bulk_delete_success' as ParseKeys, { count: result.deleted.length }));
      }
      if (result.skipped.length > 0) {
        toast.warning(t('mappings.bulk_delete_partial_skipped' as ParseKeys, { count: result.skipped.length }));
      }
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('mappings.load_error_title')));
    }
    finally {
      setBulkDeleting(false);
    }
  }

  function toggleSelectMapping(id: string): void {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      }
      else {
        next.add(id);
      }
      return next;
    });
  }

  const hasCalendars = calendars.length > 0;
  const allSelected = mappings.length > 0 && mappings.every(m => selectedIds.has(m.id));
  const someSelected = selectedIds.size > 0;

  const writableCalendars = calendars.filter(
    c => c.accessRole === 'owner' || c.accessRole === 'writer',
  );

  const calsByAccount: Record<string, CalendarResponse[]> = {};
  for (const cal of calendars) {
    const arr = calsByAccount[cal.accountEmail];
    if (arr !== undefined) {
      arr.push(cal);
    }
    else {
      calsByAccount[cal.accountEmail] = [cal];
    }
  }

  const writableByAccount: Record<string, CalendarResponse[]> = {};
  for (const cal of writableCalendars) {
    const arr = writableByAccount[cal.accountEmail];
    if (arr !== undefined) {
      arr.push(cal);
    }
    else {
      writableByAccount[cal.accountEmail] = [cal];
    }
  }

  // M.7: show hint when all calendars belong to a single account
  const uniqueAccountEmails = new Set(calendars.map(c => c.accountEmail));
  const isSingleAccount = calendars.length > 0 && uniqueAccountEmails.size === 1;

  // compute default destination IDs when opening the dialog
  function getDefaultDestIds(currentSourceId: string): string[] {
    const stored = localStorage.getItem(LAST_DEST_IDS_KEY);
    if (stored !== null) {
      try {
        const parsed: unknown = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          const valid = (parsed as unknown[])
            .filter((id): id is string => typeof id === 'string' && writableCalendars.some(c => c.id === id) && id !== currentSourceId);
          if (valid.length > 0) {
            return valid;
          }
        }
      }
      catch {
        // ignore malformed stored value
      }
    }
    // Fallback: pre-select if exactly one writable dest exists and it's not the source
    if (writableCalendars.length === 1 && writableCalendars[0] !== undefined && writableCalendars[0].id !== currentSourceId) {
      return [writableCalendars[0].id];
    }
    return [];
  }

  function handleOpenNewMappingDialog(): void {
    const defaultDests = getDefaultDestIds('');
    setNewDestIds(defaultDests);
    setNewMappingOpen(true);
  }

  // local duplicate-mapping detection
  const dupDestIds = new Set<string>();
  const reverseDestIds = new Set<string>();
  if (newSourceId !== '') {
    for (const destId of newDestIds) {
      const isDup = mappings.some(
        m => m.sourceCalendar.id === newSourceId && m.destinationCalendar.id === destId,
      );
      const isReverse = mappings.some(
        m => m.sourceCalendar.id === destId && m.destinationCalendar.id === newSourceId,
      );
      if (isDup) {
        dupDestIds.add(destId);
      }
      else if (isReverse) {
        reverseDestIds.add(destId);
      }
    }
  }
  // fix: only exact-dups block submission; reverse-dups are advisory
  const submittableDestIds = newDestIds.filter(id => !dupDestIds.has(id));
  const hasBlockingDups = newDestIds.length > 0 && submittableDestIds.length === 0;

  // Edit mapping dialog: diff against what's actually persisted right now, not the
  // dialog-open snapshot. Once a mid-session PATCH has succeeded, editLastPatchedDetails
  // holds the truer baseline than editTarget (frozen at open) — diffing against editTarget
  // here would miss a revert back to the original value after a partial failure (the
  // repoint/reset would then silently keep the abandoned mid-session value). This is the
  // single source of truth for "is this dirty" — no second "already sent" check needed
  // elsewhere; handleSaveMapping just reads editDetailsDirty/editBusyBlockTypeDirty directly.
  const editPersistedDetails = editTarget !== null
    ? (editLastPatchedDetails ?? { name: editTarget.name, busyBlockType: editTarget.busyBlockType })
    : null;
  const editNameDirty = editPersistedDetails !== null && editName.trim() !== (editPersistedDetails.name ?? '');
  const editBusyBlockTypeDirty = editPersistedDetails !== null && editBusyBlockType !== editPersistedDetails.busyBlockType;
  const editDetailsDirty = editNameDirty || editBusyBlockTypeDirty;
  const editCalendarsDirty = editTarget !== null && (
    editSourceId !== editTarget.sourceCalendar.id
    || editDestId !== editTarget.destinationCalendar.id
    || editBidirectional !== editTarget.bidirectional
  );
  // a DIFFERENT question from editBusyBlockTypeDirty above: not "does the form differ
  // from what's persisted" (used to decide whether to send a PATCH), but "does the form
  // differ from what existing calendar blocks were actually created with" — always editTarget,
  // since blocks only pick up a new type once a reset actually succeeds, regardless of any
  // mid-session PATCH to the mapping row. Drives whether "Apply to existing blocks" is a
  // meaningful, offerable action at all: the checkbox's mount condition, the reset branch's
  // own gate in handleSaveMapping, and one of the inputs to Save's disabled state — so that a
  // retry of a failed reset (without reverting the type) still has a checkbox and an enabled
  // Save button to retry with, even once editBusyBlockTypeDirty (vs. persisted) has gone false.
  const editBusyBlockTypeChangedFromOriginal = editTarget !== null && editBusyBlockType !== editTarget.busyBlockType;
  // true when the mapping is paused for a safety_threshold/permission_lost reason
  // (as opposed to a plain user pause). Used below at two different call sites with two
  // different meanings — see the comment at each use site before assuming this is an
  // enforced boundary everywhere it's checked.
  const editPausedForSafety = editTarget !== null && (
    editTarget.pausedReason === 'safety_threshold' || editTarget.pausedReason === 'permission_lost'
  );
  // when calendars are also dirty, repoint (not reset) runs and already tears down
  // and rebuilds every block, so "Apply to existing blocks" has no effect either way. Only
  // relevant when not already blocked for safety — that message takes priority.
  const editApplyToExistingMoot = editCalendarsDirty && !editPausedForSafety;

  // a11y: collect rendered warning paragraph ids for aria-describedby on Create button
  const createWarningIds = newDestIds
    .filter(id => dupDestIds.has(id) || reverseDestIds.has(id))
    .map(id => dupDestIds.has(id) ? `dup-warning-${id}` : `reverse-warning-${id}`)
    .join(' ') || undefined;

  return (
    <AuthenticatedLayout>
      {/* Page header */}
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
          {t('mappings.title')}
        </h1>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="w-full sm:w-auto">
                <Button
                  variant="primary"
                  onClick={isPending ? () => { document.getElementById('invite-banner')?.querySelector('input')?.focus(); } : handleOpenNewMappingDialog}
                  disabled={loading || !hasCalendars || isPending}
                  aria-describedby={isPending ? 'invite-cta-disabled-hint' : undefined}
                  className="w-full sm:w-auto"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  {t('mappings.new_mapping')}
                </Button>
              </span>
            </TooltipTrigger>
            {isPending && (
              <TooltipContent id="invite-cta-disabled-hint">
                {t('invite.disabled_cta_tooltip')}
              </TooltipContent>
            )}
          </Tooltip>
        </TooltipProvider>
      </div>

      {/* M.20: calendar list blocked by needs_reauth */}
      {calendarNeedsReauth && (
        <Alert variant="error" className="mb-4">
          <AlertTitle>{t('mappings.calendar_reauth_title')}</AlertTitle>
          <AlertDescription>
            {t('mappings.calendar_reauth_body')}
            {' '}
            <a
              href="/accounts"
              className="cursor-pointer underline underline-offset-2"
            >
              {t('mappings.calendar_reauth_cta')}
            </a>
          </AlertDescription>
        </Alert>
      )}

      {/* Content */}
      {loading
        ? (
            <div aria-busy="true" aria-label={t('mappings.title')}>
              <div className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle">
                {[0, 1, 2].map(i => (
                  <div key={i} className="px-5 py-4 space-y-2">
                    <div className="flex items-center gap-2">
                      <Skeleton className="h-2 w-2 rounded-full shrink-0" />
                      <Skeleton className="h-5 w-64" />
                    </div>
                    <Skeleton className="h-4 w-80 ml-4" />
                    <Skeleton className="h-3 w-40 ml-4" />
                  </div>
                ))}
              </div>
            </div>
          )
        : loadError !== null
          ? (
              <Alert variant="error">
                <AlertTitle>{t('mappings.load_error_title')}</AlertTitle>
                <AlertDescription>
                  {loadError}
                  {' '}
                  <button
                    type="button"
                    className="cursor-pointer underline underline-offset-2"
                    onClick={loadData}
                  >
                    {t('common.retry')}
                  </button>
                </AlertDescription>
              </Alert>
            )
          : !hasCalendars
              ? (
                  <EmptyState
                    icon={<Link className="h-8 w-8" aria-hidden="true" />}
                    heading={t('mappings.no_accounts_for_mapping_title')}
                    description={t('mappings.no_accounts_for_mapping_body')}
                    action={{
                      label: t('mappings.no_accounts_for_mapping_link'),
                      onClick: () => { navigate('/accounts'); },
                    }}
                  />
                )
              : mappings.length === 0
                ? (
                    <EmptyState
                      icon={<Calendar className="h-8 w-8" aria-hidden="true" />}
                      heading={t('mappings.no_mappings_title')}
                      description={t('mappings.no_mappings_body')}
                      action={{
                        label: t('mappings.new_mapping'),
                        onClick: handleOpenNewMappingDialog,
                      }}
                    />
                  )
                : (
                    <TooltipProvider>
                      <div className={`overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle${someSelected ? ' mb-20' : ''}`}>
                        {/* Select-all header row */}
                        <div className="flex items-center gap-3 px-5 py-2.5 bg-surface-hover">
                          <label className="flex items-center gap-2 cursor-pointer">
                            <Checkbox
                              checked={someSelected && !allSelected ? 'indeterminate' : allSelected}
                              onCheckedChange={(checked: boolean | 'indeterminate') => {
                                if (checked === true) {
                                  setSelectedIds(new Set(mappings.map(m => m.id)));
                                }
                                else {
                                  setSelectedIds(new Set());
                                }
                              }}
                              aria-label={t('mappings.bulk_select_all')}
                            />
                            <span className="text-xs text-secondary select-none">
                              {t('mappings.bulk_select_all')}
                            </span>
                          </label>
                        </div>
                        {mappings.map((mapping) => {
                          const isPaused = mapping.pausedAt !== null;
                          // Paused mappings are intentional — never surface as broken
                          const brokenSides: Array<{ email: string; provider: string; accountId: string }> = [];
                          if (!isPaused) {
                            // single source of truth: brokenAccountIds (from /accounts) gates
                            // both button visibility and the accountId passed to reconnectAccount, so
                            // the two can never disagree.
                            if (brokenAccountIds.has(mapping.sourceCalendar.accountId)) {
                              brokenSides.push({
                                email: mapping.sourceCalendar.accountEmail,
                                provider: mapping.sourceCalendar.provider,
                                accountId: mapping.sourceCalendar.accountId,
                              });
                            }
                            if (
                              brokenAccountIds.has(mapping.destinationCalendar.accountId)
                              && !brokenSides.some(s => s.accountId === mapping.destinationCalendar.accountId)
                            ) {
                              brokenSides.push({
                                email: mapping.destinationCalendar.accountEmail,
                                provider: mapping.destinationCalendar.provider,
                                accountId: mapping.destinationCalendar.accountId,
                              });
                            }
                          }
                          const anyBroken = brokenSides.length > 0;
                          const dateFnsLocale = DATE_FNS_LOCALES[i18n.language] ?? enUS;
                          const pausedWhen = isPaused && mapping.pausedAt !== null
                            ? formatDistanceToNow(new Date(mapping.pausedAt), { addSuffix: true, locale: dateFnsLocale })
                            : null;
                          const isTogglingThis = togglingPauseId === mapping.id;
                          const isSelected = selectedIds.has(mapping.id);
                          return (
                            <div
                              key={mapping.id}
                              className={`flex items-center gap-3 px-5 py-4 transition-colors hover:bg-surface-hover${isPaused ? ' opacity-60' : ''}${isSelected ? ' bg-accent-subtle/30' : ''}`}
                            >
                              <Checkbox
                                checked={isSelected}
                                onCheckedChange={() => { toggleSelectMapping(mapping.id); }}
                                aria-label={t('mappings.bulk_select_row', {
                                  name: mapping.name ?? `${mapping.sourceCalendar.name} → ${mapping.destinationCalendar.name}`,
                                })}
                                className="shrink-0"
                              />
                              <div className="min-w-0 flex-1">
                                {/* M.15/M.16: mapping name */}
                                {mapping.name !== null && (
                                  <div className="flex items-center gap-1 mb-0.5">
                                    <span className="text-sm font-semibold text-primary truncate">{mapping.name}</span>
                                  </div>
                                )}
                                <div className="flex items-center gap-2 flex-wrap">
                                  <p className={`flex min-w-0 flex-1 items-center gap-1.5 truncate ${mapping.name !== null ? 'text-xs text-secondary' : `font-medium ${isPaused ? 'text-secondary' : 'text-primary'}`}`}>
                                    <span className="truncate">{mapping.sourceCalendar.name}</span>
                                    <ArrowRight className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                                    <span className="truncate">{mapping.destinationCalendar.name}</span>
                                  </p>
                                  {mapping.bidirectional === true && (
                                    <Badge variant="neutral" className="shrink-0 gap-1 ml-1">
                                      <ArrowLeftRight className="h-3 w-3" aria-hidden="true" />
                                      {t('mappings.bidirectional_badge')}
                                    </Badge>
                                  )}
                                  {isPaused && pausedWhen !== null && (
                                    <Badge variant="neutral" className="shrink-0">
                                      {t('mappings.paused_badge', { when: pausedWhen })}
                                    </Badge>
                                  )}
                                  {anyBroken && (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <Badge variant="warning" className="shrink-0 gap-1 cursor-default">
                                          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                                          {t('mappings.account_needs_reauth')}
                                        </Badge>
                                      </TooltipTrigger>
                                      <TooltipContent>
                                        {t('mappings.account_needs_reauth_tooltip')}
                                      </TooltipContent>
                                    </Tooltip>
                                  )}
                                </div>
                                <p className={`mt-1 flex items-center gap-1.5 truncate ${mapping.name !== null ? 'text-xs text-muted' : 'text-sm text-secondary'}`}>
                                  <span className="truncate">{mapping.sourceCalendar.accountEmail}</span>
                                  <ArrowRight className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                                  <span className="truncate">{mapping.destinationCalendar.accountEmail}</span>
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                {/* Reconnect buttons (inline — urgent, must stay visible) */}
                                {brokenSides.map(({ email, provider, accountId }) => (
                                  <button
                                    key={email}
                                    type="button"
                                    className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-warning-foreground ring-1 ring-warning/30 transition-colors hover:bg-warning-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-50"
                                    onClick={() => { void handleReconnect(provider, email, accountId); }}
                                    disabled={reconnecting === email}
                                  >
                                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                                    {t('mappings.reconnect')}
                                  </button>
                                ))}
                                {/* Pause/Resume — inline icon-only */}
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      onClick={() => {
                                        if (isPaused) {
                                          handleResumeClick(mapping);
                                        }
                                        else {
                                          void handlePause(mapping);
                                        }
                                      }}
                                      disabled={isTogglingThis}
                                      aria-label={isPaused
                                        ? t('mappings.resume_toggle_aria', { source: mapping.sourceCalendar.name, destination: mapping.destinationCalendar.name })
                                        : t('mappings.pause_toggle_aria', { source: mapping.sourceCalendar.name, destination: mapping.destinationCalendar.name })}
                                    >
                                      {isPaused
                                        ? <Play className="h-3.5 w-3.5" aria-hidden="true" />
                                        : <Pause className="h-3.5 w-3.5" aria-hidden="true" />}
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    {isPaused ? t('mappings.resume_action') : t('mappings.pause_action')}
                                  </TooltipContent>
                                </Tooltip>
                                {/* Overflow kebab menu */}
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      aria-label={t('mappings.more_actions_aria', {
                                        source: mapping.sourceCalendar.name,
                                        destination: mapping.destinationCalendar.name,
                                      })}
                                    >
                                      <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    <DropdownMenuItem
                                      onClick={() => { handleOpenEditMapping(mapping); }}
                                      aria-label={t('mappings.edit_aria', {
                                        source: mapping.sourceCalendar.name,
                                        destination: mapping.destinationCalendar.name,
                                      })}
                                    >
                                      <Pencil className="h-4 w-4 text-secondary" aria-hidden="true" />
                                      {t('mappings.edit_action')}
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      onClick={() => { setResetTarget(mapping); }}
                                      aria-label={t('mappings.reset_aria', {
                                        source: mapping.sourceCalendar.name,
                                        destination: mapping.destinationCalendar.name,
                                      })}
                                    >
                                      <RefreshCw className="h-4 w-4 text-secondary" aria-hidden="true" />
                                      {t('mappings.reset_action')}
                                    </DropdownMenuItem>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      onClick={() => { setDeleteTarget(mapping); }}
                                      className="text-error focus:bg-error-subtle focus:text-error"
                                      aria-label={t('mappings.delete_aria', {
                                        source: mapping.sourceCalendar.name,
                                        destination: mapping.destinationCalendar.name,
                                      })}
                                    >
                                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                                      {t('common.delete')}
                                    </DropdownMenuItem>
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </TooltipProvider>
                  )}

      {/* Bulk selection bar — floating sticky bottom pill, zero layout shift */}
      <div
        className={[
          'pointer-events-none sticky bottom-4 z-30 mt-4',
          'left-4 right-4 sm:left-auto sm:right-auto',
          'flex justify-center sm:justify-center',
          'transition-all duration-150 ease-out motion-reduce:transition-none',
          someSelected
            ? 'translate-y-0 opacity-100'
            : 'translate-y-2 opacity-0',
        ].join(' ')}
        aria-hidden={!someSelected}
      >
        <div
          role="region"
          aria-label={t('mappings.bulk_selected_count' as ParseKeys, { count: selectedIds.size })}
          aria-live="polite"
          aria-atomic="true"
          className={[
            'pointer-events-auto flex items-center gap-4',
            'w-full justify-between rounded-2xl sm:w-auto sm:justify-start sm:rounded-full',
            'border border-emphasis bg-surface/95 px-4 py-2 shadow-[var(--shadow-lg)] backdrop-blur-[12px]',
            someSelected ? '' : 'invisible',
          ].join(' ')}
        >
          <span className="text-sm font-medium text-primary">
            {t('mappings.bulk_selected_count' as ParseKeys, { count: selectedIds.size })}
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="destructive"
              size="sm"
              onClick={() => { setBulkDeleteOpen(true); }}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              {t('mappings.bulk_delete_action')}
            </Button>
            <Button
              variant="default"
              size="sm"
              onClick={() => { setSelectedIds(new Set()); }}
            >
              {t('mappings.bulk_clear_selection')}
            </Button>
          </div>
        </div>
      </div>

      {/* Delete confirmation dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(null);
            setDeleteCleanupState('idle');
          }
        }}
      >
        <DialogContent>
          {deleteCleanupState === 'in-progress'
            ? (
                <DialogBody>
                  <div className="flex flex-col items-center gap-3 py-4 text-center">
                    <RefreshCw className="h-8 w-8 animate-spin text-muted" aria-hidden="true" />
                    <p className="text-sm text-secondary">{t('mappings.cleanup_in_progress')}</p>
                  </div>
                </DialogBody>
              )
            : (
                <>
                  <DialogHeader>
                    <DialogTitle>{t('mappings.delete_title')}</DialogTitle>
                    <DialogDescription>
                      {t('mappings.delete_description', {
                        source: deleteTarget?.sourceCalendar.name ?? '',
                        destination: deleteTarget?.destinationCalendar.name ?? '',
                      })}
                    </DialogDescription>
                  </DialogHeader>
                  <DialogBody>
                    <p
                      role="note"
                      className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground"
                    >
                      {t('mappings.delete_visibility_warning', {
                        destination: deleteTarget?.destinationCalendar.name ?? '',
                      })}
                    </p>
                  </DialogBody>
                  <DialogFooter
                    leftSlot={deleteTarget !== null && deleteTarget.pausedAt === null
                      ? (
                          <button
                            type="button"
                            className="cursor-pointer text-sm text-secondary underline underline-offset-2 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-50"
                            onClick={() => { void handlePauseInsteadOfDelete(deleteTarget); }}
                            disabled={deleting}
                          >
                            {t('mappings.pause_instead_cta')}
                          </button>
                        )
                      : undefined}
                  >
                    <Button
                      variant="default"
                      onClick={() => {
                        setDeleteTarget(null);
                      }}
                      disabled={deleting}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      variant="destructive"
                      onClick={() => { void handleDelete(); }}
                      disabled={deleting}
                    >
                      {deleting
                        ? (
                            <>
                              <Spinner />
                              {t('mappings.deleting')}
                            </>
                          )
                        : t('common.delete')}
                    </Button>
                  </DialogFooter>
                </>
              )}
        </DialogContent>
      </Dialog>

      {/* Bulk delete confirmation dialog */}
      <Dialog
        open={bulkDeleteOpen}
        onOpenChange={(open) => {
          if (!open && !bulkDeleting) {
            setBulkDeleteOpen(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('mappings.bulk_delete_title' as ParseKeys, { count: selectedIds.size })}</DialogTitle>
            <DialogDescription>
              {t('mappings.bulk_delete_description' as ParseKeys, { count: selectedIds.size })}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p
              role="note"
              className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground"
            >
              {t('mappings.bulk_delete_warning')}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="default"
              onClick={() => { setBulkDeleteOpen(false); }}
              disabled={bulkDeleting}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => { void handleBulkDelete(); }}
              disabled={bulkDeleting}
            >
              {bulkDeleting
                ? (
                    <>
                      <Spinner />
                      {t('mappings.bulk_deleting')}
                    </>
                  )
                : t('mappings.bulk_delete_confirm' as ParseKeys, { count: selectedIds.size })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reset confirmation dialog */}
      <Dialog
        open={resetTarget !== null}
        onOpenChange={(open) => {
          if (!open && !resetting) {
            setResetTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('mappings.reset_title')}</DialogTitle>
            <DialogDescription>
              {t('mappings.reset_description', {
                destination: resetTarget?.destinationCalendar.name ?? '',
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p
              role="note"
              className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground"
            >
              {t('mappings.reset_visibility_warning', {
                destination: resetTarget?.destinationCalendar.name ?? '',
              })}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="default"
              onClick={() => {
                setResetTarget(null);
              }}
              disabled={resetting}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => { void handleReset(); }}
              disabled={resetting}
            >
              {resetting
                ? (
                    <>
                      <Spinner />
                      {t('mappings.resetting')}
                    </>
                  )
                : t('mappings.reset_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Resume confirmation dialog (shown when paused ≥ 24h) */}
      <Dialog
        open={resumeConfirmTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setResumeConfirmTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('mappings.resume_confirm_title')}</DialogTitle>
            <DialogDescription>
              {resumeConfirmTarget !== null && resumeConfirmTarget.pausedAt !== null
                ? t('mappings.resume_confirm_body', {
                    duration: formatDistance(new Date(resumeConfirmTarget.pausedAt), new Date(), { locale: DATE_FNS_LOCALES[i18n.language] ?? enUS }),
                  })
                : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="default"
              onClick={() => { setResumeConfirmTarget(null); }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const target = resumeConfirmTarget;
                setResumeConfirmTarget(null);
                if (target !== null) {
                  void handleUnpause(target);
                }
              }}
            >
              {t('mappings.resume_action')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* New mapping dialog */}
      <TooltipProvider>
        <Dialog
          open={newMappingOpen}
          onOpenChange={(open) => {
            if (!open && !creating) {
              setNewMappingOpen(false);
              setNewSourceId('');
              setNewDestIds([]);
              setNewBidirectional(false);
              setNewMappingName('');
              setNewBusyBlockType('default');
              setCreateResults([]);
              setCreateProgress(null);
            }
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('mappings.new_mapping_title')}</DialogTitle>
            </DialogHeader>

            <DialogBody>
              <div className="space-y-5">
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

                {createResults.length > 0 && (
                  <Alert variant={createResults.every(r => !r.succeeded) ? 'error' : 'warning'}>
                    <AlertTitle>
                      {createResults.every(r => !r.succeeded)
                        ? t('mappings.create_all_failed_title')
                        : t('mappings.create_partial_failed_title')}
                    </AlertTitle>
                    <AlertDescription>
                      <ul className="mt-1 space-y-1">
                        {createResults.map(r => (
                          <li key={r.calendarId} className="flex items-center gap-2">
                            {r.succeeded
                              ? <Check className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
                              : <X className="h-3.5 w-3.5 shrink-0 text-error" aria-hidden="true" />}
                            <span>{r.calendarName}</span>
                            {!r.succeeded && r.error !== undefined && (
                              <span className="text-xs text-secondary">
                                —
                                {' '}
                                {r.error}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}

                <div className="space-y-1.5">
                  <Label>{t('mappings.source_label')}</Label>
                  <Popover modal open={sourcePopoverOpen} onOpenChange={setSourcePopoverOpen}>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="flex h-10 w-full cursor-pointer items-center justify-between rounded-lg border border-subtle bg-surface px-3 text-sm text-primary hover:bg-surface-hover hover:border-emphasis focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={creating}
                        aria-haspopup="listbox"
                        aria-expanded={sourcePopoverOpen}
                      >
                        <span className={newSourceId === '' ? 'text-muted' : ''}>
                          {newSourceId === ''
                            ? t('mappings.source_placeholder')
                            : (calendars.find(c => c.id === newSourceId)?.name ?? newSourceId)}
                        </span>
                        <ChevronDown className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="p-1" align="start" style={{ width: 'var(--radix-popover-trigger-width)' }}>
                      <div className="max-h-52 overflow-y-auto">
                        {Object.entries(calsByAccount).map(([email, cals]) => (
                          <React.Fragment key={email}>
                            <div className="px-2 py-1.5 text-xs font-medium text-muted">{email}</div>
                            {cals.map((cal) => {
                              const isSelected = cal.id === newSourceId;
                              const isReadOnly = cal.accessRole === 'freeBusyReader';
                              const isAlreadyDest = newDestIds.includes(cal.id);
                              const isDisabled = isReadOnly || isAlreadyDest;
                              const disabledTooltip = isAlreadyDest
                                ? t('mappings.source_already_dest_tooltip')
                                : isReadOnly
                                  ? t('mappings.source_freebusy_tooltip')
                                  : undefined;
                              const reasonId = isDisabled ? `src-reason-${cal.id}` : undefined;
                              const row = (
                                <button
                                  key={cal.id}
                                  type="button"
                                  aria-current={isSelected || undefined}
                                  aria-disabled={isDisabled || undefined}
                                  aria-describedby={reasonId}
                                  disabled={isDisabled}
                                  className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-1 ${isDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-surface-hover'} ${isSelected ? 'bg-accent-subtle text-accent' : 'text-primary'}`}
                                  onClick={() => {
                                    if (isDisabled) {
                                      return;
                                    }
                                    setNewSourceId(cal.id);
                                    setSourcePopoverOpen(false);
                                  }}
                                >
                                  <Check
                                    className={`h-4 w-4 shrink-0 ${isSelected ? 'opacity-100' : 'opacity-0'}`}
                                    aria-hidden="true"
                                  />
                                  <span className="flex flex-col items-start">
                                    <span>{cal.name}</span>
                                    {disabledTooltip !== undefined && (
                                      <span id={reasonId} className="text-xs text-secondary">
                                        {disabledTooltip}
                                      </span>
                                    )}
                                  </span>
                                </button>
                              );
                              if (disabledTooltip !== undefined) {
                                return (
                                  <Tooltip key={cal.id}>
                                    <TooltipTrigger asChild>
                                      <span>
                                        {row}
                                      </span>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      {disabledTooltip}
                                    </TooltipContent>
                                  </Tooltip>
                                );
                              }
                              return row;
                            })}
                          </React.Fragment>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>
                </div>

                <div className="space-y-1.5">
                  <Label>{t('mappings.destination_label')}</Label>
                  <Popover modal open={destPopoverOpen} onOpenChange={setDestPopoverOpen}>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="flex h-10 w-full cursor-pointer items-center justify-between rounded-lg border border-subtle bg-surface px-3 text-sm text-primary hover:bg-surface-hover hover:border-emphasis focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={creating}
                        aria-haspopup="listbox"
                        aria-expanded={destPopoverOpen}
                      >
                        <span className={newDestIds.length === 0 ? 'text-muted' : ''}>
                          {newDestIds.length === 0
                            ? t('mappings.destination_placeholder')
                            : t('mappings.destination_selected_count', { count: newDestIds.length })}
                        </span>
                        <ChevronDown className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="p-1" align="start" style={{ width: 'var(--radix-popover-trigger-width)' }}>
                      <div className="max-h-52 overflow-y-auto">
                        {Object.entries(writableByAccount).map(([email, cals]) => (
                          <React.Fragment key={email}>
                            <div className="px-2 py-1.5 text-xs font-medium text-muted">{email}</div>
                            {cals.map((cal) => {
                              const isDisabled = cal.id === newSourceId;
                              const isChecked = newDestIds.includes(cal.id);
                              const destReasonId = isDisabled ? `dest-reason-${cal.id}` : undefined;
                              return (
                                <label
                                  key={cal.id}
                                  className={`flex cursor-pointer items-center gap-2.5 rounded px-2 py-1.5 text-sm hover:bg-surface-hover ${isDisabled ? 'cursor-not-allowed opacity-50' : ''}`}
                                >
                                  <Checkbox
                                    checked={isChecked}
                                    disabled={isDisabled}
                                    aria-describedby={destReasonId}
                                    onCheckedChange={(checked: boolean | 'indeterminate') => {
                                      setNewDestIds(prev =>
                                        checked === true
                                          ? [...prev, cal.id]
                                          : prev.filter(id => id !== cal.id),
                                      );
                                    }}
                                  />
                                  <span className="flex flex-col items-start">
                                    <span className="text-primary">{cal.name}</span>
                                    {isDisabled && (
                                      <span id={destReasonId} className="text-xs text-secondary">
                                        {t('mappings.dest_already_source_tooltip')}
                                      </span>
                                    )}
                                  </span>
                                </label>
                              );
                            })}
                          </React.Fragment>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>

                  {newDestIds.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {newDestIds.map((destId) => {
                        const cal = writableCalendars.find(c => c.id === destId);
                        const name = cal?.name ?? destId;
                        return (
                          <Badge key={destId} variant="neutral" className="gap-1 pr-1">
                            {name}
                            <button
                              type="button"
                              className="ml-0.5 inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full hover:bg-surface-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                              onClick={() => { setNewDestIds(prev => prev.filter(id => id !== destId)); }}
                              aria-label={t('mappings.destination_remove_aria', { name })}
                              disabled={creating}
                            >
                              <X className="h-2.5 w-2.5" aria-hidden="true" />
                            </button>
                          </Badge>
                        );
                      })}
                    </div>
                  )}

                  {/* local duplicate-mapping warnings */}
                  {newDestIds.map((destId) => {
                    const destCal = writableCalendars.find(c => c.id === destId);
                    const destName = destCal?.name ?? destId;
                    const srcCal = calendars.find(c => c.id === newSourceId);
                    const srcName = srcCal?.name ?? newSourceId;
                    if (dupDestIds.has(destId)) {
                      return (
                        <p key={`dup-${destId}`} id={`dup-warning-${destId}`} role="alert" data-testid={`dup-warning-${destId}`} className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground">
                          {t('mappings.dup_mapping_warning', { source: srcName, destination: destName })}
                        </p>
                      );
                    }
                    if (reverseDestIds.has(destId)) {
                      return (
                        <p key={`rev-${destId}`} id={`reverse-warning-${destId}`} role="alert" data-testid={`reverse-warning-${destId}`} className="flex items-start gap-1.5 rounded-md border border-info/20 bg-info-subtle px-3 py-2 text-xs text-info-foreground">
                          {t('mappings.reverse_mapping_warning', { source: srcName, destination: destName })}
                        </p>
                      );
                    }
                    return null;
                  })}
                </div>

                <button
                  type="button"
                  className="flex cursor-pointer items-center gap-1 text-xs text-secondary transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                  onClick={() => { void handleRefreshCalendars(); }}
                  disabled={refreshingCalendars || creating}
                >
                  <RefreshCw className={`h-3 w-3 ${refreshingCalendars ? 'animate-spin' : ''}`} aria-hidden="true" />
                  {refreshingCalendars ? t('accounts.refreshing_calendars') : t('accounts.refresh_calendars')}
                </button>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="bidirectional-switch" className="text-sm font-medium">
                      {t('mappings.bidirectional_toggle_label')}
                    </Label>
                    <Switch
                      id="bidirectional-switch"
                      checked={newBidirectional}
                      onCheckedChange={setNewBidirectional}
                      disabled={creating}
                    />
                  </div>
                  {newBidirectional && (
                    <div className="flex items-start gap-2 rounded-lg border border-info/20 bg-info-subtle p-3">
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info" aria-hidden="true" />
                      <span className="text-xs text-info-foreground">{t('mappings.bidirectional_info')}</span>
                    </div>
                  )}
                </div>

                {/* Busy block type selector */}
                <div className="space-y-1.5">
                  <Label htmlFor="new-busy-block-type" className="text-sm font-medium">
                    {t('mappings.busy_block_type_label')}
                  </Label>
                  <Select
                    value={newBusyBlockType}
                    onValueChange={(v) => { setNewBusyBlockType(v as 'default' | 'outOfOffice' | 'focusTime'); }}
                    disabled={creating}
                  >
                    <SelectTrigger id="new-busy-block-type" data-testid="busy-block-type-select">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">{t('mappings.busy_block_type_default')}</SelectItem>
                      <SelectItem value="outOfOffice">{t('mappings.busy_block_type_ooo')}</SelectItem>
                      <SelectItem value="focusTime">{t('mappings.busy_block_type_focus')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted">{t('mappings.busy_block_type_helper')}</p>
                </div>

                {/* M.15: optional name field */}
                <div className="space-y-1.5">
                  <Label htmlFor="new-mapping-name" className="text-sm font-medium">
                    {t('mappings.name_label')}
                    {' '}
                    <span className="text-xs text-muted">
                      (
                      {t('common.optional')}
                      )
                    </span>
                  </Label>
                  <Input
                    id="new-mapping-name"
                    value={newMappingName}
                    onChange={(e) => { setNewMappingName(e.target.value); }}
                    maxLength={SYNC_MAPPING_NAME_MAX_LEN}
                    placeholder={t('mappings.name_placeholder')}
                    disabled={creating}
                    data-testid="new-mapping-name-input"
                  />
                </div>
              </div>
            </DialogBody>

            {createResults.length === 0 && (
              <DialogFooter>
                <Button
                  variant="default"
                  onClick={() => {
                    setNewMappingOpen(false);
                    setNewSourceId('');
                    setNewDestIds([]);
                    setNewBidirectional(false);
                    setNewMappingName('');
                    setNewBusyBlockType('default');
                    setCreateResults([]);
                  }}
                  disabled={creating}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="primary"
                  onClick={() => { void handleCreate(); }}
                  disabled={creating || !newSourceId || submittableDestIds.length === 0 || hasBlockingDups}
                  aria-describedby={createWarningIds}
                >
                  {creating
                    ? (
                        <>
                          <Spinner />
                          {createProgress !== null
                            ? t('mappings.creating_progress', { done: createProgress.done, total: createProgress.total })
                            : t('mappings.creating')}
                        </>
                      )
                    : submittableDestIds.length > 1
                      ? t('mappings.create_n_mappings', { count: submittableDestIds.length })
                      : t('mappings.create_mapping')}
                </Button>
              </DialogFooter>
            )}
          </DialogContent>
        </Dialog>
      </TooltipProvider>

      {/* Edit mapping dialog — Details (name, busy block type) always visible;
          Calendars (source/destination/direction) collapsed by default. */}
      <TooltipProvider>
        <Dialog
          open={editTarget !== null}
          onOpenChange={(open) => {
            if (!open && !savingEdit) {
              setEditTarget(null);
            }
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('mappings.edit_title')}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <div className="space-y-5">
                {/* Details section (always visible) */}
                <div className="space-y-4">
                  <p className="text-xs font-semibold uppercase tracking-overline text-secondary">
                    {t('mappings.details_section_label')}
                  </p>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-mapping-name">{t('mappings.name_label')}</Label>
                    <Input
                      id="edit-mapping-name"
                      data-testid={editTarget !== null ? `edit-name-input-${editTarget.id}` : 'edit-name-input'}
                      value={editName}
                      onChange={(e) => { setEditName(e.target.value); }}
                      maxLength={SYNC_MAPPING_NAME_MAX_LEN}
                      placeholder={t('mappings.name_placeholder')}
                      disabled={savingEdit}
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          void handleSaveMapping();
                        }
                      }}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-busy-block-type" className="text-sm font-medium">
                      {t('mappings.busy_block_type_label')}
                    </Label>
                    <Select
                      value={editBusyBlockType}
                      onValueChange={(v) => {
                        setEditBusyBlockType(v as BusyBlockType);
                        // reset "apply to existing" on every type change (including
                        // changing back to the original) so a stale checked state from an
                        // earlier, since-abandoned pick can't carry over to a new one.
                        setEditApplyToExisting(false);
                      }}
                      disabled={savingEdit}
                    >
                      <SelectTrigger id="edit-busy-block-type" data-testid="edit-busy-block-type-select">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">{t('mappings.busy_block_type_default')}</SelectItem>
                        <SelectItem value="outOfOffice">{t('mappings.busy_block_type_ooo')}</SelectItem>
                        <SelectItem value="focusTime">{t('mappings.busy_block_type_focus')}</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted">{t('mappings.busy_block_type_helper')}</p>
                  </div>
                  {/* busy block type does not convert existing blocks (Google 400s on
                      an eventType patch); offer a reset to rebuild them with the new type.
                      Disabling here is a client-side UX nudge toward the explicit, confirmed
                      Reset action for a safety-paused mapping — POST /:id/reset itself has no
                      pausedReason check, so
                      this does not actually prevent a safety/permission pause from being
                      cleared via that other action. When calendars are also dirty, repoint
                      already rebuilds everything regardless of this checkbox, so it's
                      disabled and relabeled rather than left showing an ignored value. */}
                  {editBusyBlockTypeChangedFromOriginal && (
                    <label className={`flex items-start gap-2.5 rounded-lg border border-subtle p-3 ${(editPausedForSafety || editApplyToExistingMoot) ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
                      <Checkbox
                        checked={editApplyToExistingMoot ? true : editApplyToExisting}
                        onCheckedChange={(checked: boolean | 'indeterminate') => { setEditApplyToExisting(checked === true); }}
                        disabled={savingEdit || editPausedForSafety || editApplyToExistingMoot}
                        className="mt-0.5"
                        data-testid="apply-to-existing-checkbox"
                      />
                      <span className="flex flex-col">
                        <span className="text-sm text-primary">{t('mappings.apply_to_existing_label')}</span>
                        <span className="text-xs text-secondary">
                          {editPausedForSafety
                            ? t('mappings.apply_to_existing_blocked_help')
                            : editApplyToExistingMoot
                              ? t('mappings.apply_to_existing_moot_help')
                              : t('mappings.apply_to_existing_help')}
                        </span>
                      </span>
                    </label>
                  )}
                </div>

                {/* Calendars section (collapsed by default) */}
                <div className="space-y-4 border-t border-subtle pt-4">
                  <button
                    type="button"
                    onClick={() => { setEditCalendarsOpen(o => !o); }}
                    disabled={savingEdit}
                    aria-expanded={editCalendarsOpen}
                    data-testid="edit-calendars-toggle"
                    className="flex w-full cursor-pointer items-center justify-between rounded text-xs font-semibold uppercase tracking-overline text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t('mappings.calendars_section_label')}
                    <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${editCalendarsOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                  </button>

                  {/* repoint's server-side guard (syncMappings.ts) genuinely rejects
                      a safety_threshold/permission_lost pause, so surface that up front as
                      soon as the section is visible, instead of only after a failed Save. */}
                  {(editCalendarsOpen || editCalendarsDirty) && editPausedForSafety && (
                    <p
                      role="note"
                      className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground"
                    >
                      {t('mappings.repoint_paused_blocked')}
                    </p>
                  )}

                  {/* Shown while expanded (informative) or once dirtied — even if the user
                      collapses the section again afterward, so a repoint that will still
                      fire on Save is never silently un-warned. */}
                  {(editCalendarsOpen || editCalendarsDirty) && (
                    <p
                      role="note"
                      className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground"
                    >
                      {t('mappings.repoint_rebuild_warning')}
                    </p>
                  )}

                  {editCalendarsOpen && (
                    <div className="space-y-5">
                      {/* Source picker */}
                      <div className="space-y-1.5">
                        <Label>{t('mappings.source_label')}</Label>
                        <Popover modal open={editSourcePopoverOpen} onOpenChange={setEditSourcePopoverOpen}>
                          <PopoverTrigger asChild>
                            <button
                              type="button"
                              data-testid="edit-source-trigger"
                              className="flex h-10 w-full cursor-pointer items-center justify-between rounded-lg border border-subtle bg-surface px-3 text-sm text-primary hover:bg-surface-hover hover:border-emphasis focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50"
                              disabled={savingEdit}
                              aria-haspopup="listbox"
                              aria-expanded={editSourcePopoverOpen}
                            >
                              <span>
                                {editSourceId === ''
                                  ? t('mappings.source_placeholder')
                                  : (calendars.find(c => c.id === editSourceId)?.name ?? editSourceId)}
                              </span>
                              <ChevronDown className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
                            </button>
                          </PopoverTrigger>
                          <PopoverContent className="p-1" align="start" style={{ width: 'var(--radix-popover-trigger-width)' }}>
                            <div className="max-h-52 overflow-y-auto">
                              {Object.entries(calsByAccount).map(([email, cals]) => (
                                <React.Fragment key={email}>
                                  <div className="px-2 py-1.5 text-xs font-medium text-muted">{email}</div>
                                  {cals.map((cal) => {
                                    const isSelected = cal.id === editSourceId;
                                    const isReadOnly = cal.accessRole === 'freeBusyReader';
                                    const isAlreadyDest = cal.id === editDestId;
                                    const isDisabled = isReadOnly || isAlreadyDest;
                                    const disabledTooltip = isAlreadyDest
                                      ? t('mappings.source_already_dest_tooltip')
                                      : isReadOnly
                                        ? t('mappings.source_freebusy_tooltip')
                                        : undefined;
                                    const reasonId = isDisabled ? `edit-src-reason-${cal.id}` : undefined;
                                    const row = (
                                      <button
                                        key={cal.id}
                                        type="button"
                                        aria-current={isSelected || undefined}
                                        aria-disabled={isDisabled || undefined}
                                        aria-describedby={reasonId}
                                        disabled={isDisabled}
                                        className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-1 ${isDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-surface-hover'} ${isSelected ? 'bg-accent-subtle text-accent' : 'text-primary'}`}
                                        onClick={() => {
                                          if (isDisabled) {
                                            return;
                                          }
                                          setEditSourceId(cal.id);
                                          setEditSourcePopoverOpen(false);
                                        }}
                                      >
                                        <Check
                                          className={`h-4 w-4 shrink-0 ${isSelected ? 'opacity-100' : 'opacity-0'}`}
                                          aria-hidden="true"
                                        />
                                        <span className="flex flex-col items-start">
                                          <span>{cal.name}</span>
                                          {disabledTooltip !== undefined && (
                                            <span id={reasonId} className="text-xs text-secondary">
                                              {disabledTooltip}
                                            </span>
                                          )}
                                        </span>
                                      </button>
                                    );
                                    if (disabledTooltip !== undefined) {
                                      return (
                                        <Tooltip key={cal.id}>
                                          <TooltipTrigger asChild>
                                            <span>{row}</span>
                                          </TooltipTrigger>
                                          <TooltipContent>{disabledTooltip}</TooltipContent>
                                        </Tooltip>
                                      );
                                    }
                                    return row;
                                  })}
                                </React.Fragment>
                              ))}
                            </div>
                          </PopoverContent>
                        </Popover>
                      </div>

                      {/* Destination picker (single-select) */}
                      <div className="space-y-1.5">
                        <Label>{t('mappings.destination_label')}</Label>
                        <Popover modal open={editDestPopoverOpen} onOpenChange={setEditDestPopoverOpen}>
                          <PopoverTrigger asChild>
                            <button
                              type="button"
                              data-testid="edit-dest-trigger"
                              className="flex h-10 w-full cursor-pointer items-center justify-between rounded-lg border border-subtle bg-surface px-3 text-sm text-primary hover:bg-surface-hover hover:border-emphasis focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50"
                              disabled={savingEdit}
                              aria-haspopup="listbox"
                              aria-expanded={editDestPopoverOpen}
                            >
                              <span className={editDestId === '' ? 'text-muted' : ''}>
                                {editDestId === ''
                                  ? t('mappings.destination_placeholder')
                                  : (writableCalendars.find(c => c.id === editDestId)?.name ?? editDestId)}
                              </span>
                              <ChevronDown className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
                            </button>
                          </PopoverTrigger>
                          <PopoverContent className="p-1" align="start" style={{ width: 'var(--radix-popover-trigger-width)' }}>
                            <div className="max-h-52 overflow-y-auto">
                              {Object.entries(writableByAccount).map(([email, cals]) => (
                                <React.Fragment key={email}>
                                  <div className="px-2 py-1.5 text-xs font-medium text-muted">{email}</div>
                                  {cals.map((cal) => {
                                    const isSelected = cal.id === editDestId;
                                    const isDisabled = cal.id === editSourceId;
                                    const reasonId = isDisabled ? `edit-dest-reason-${cal.id}` : undefined;
                                    return (
                                      <button
                                        key={cal.id}
                                        type="button"
                                        aria-current={isSelected || undefined}
                                        aria-disabled={isDisabled || undefined}
                                        aria-describedby={reasonId}
                                        disabled={isDisabled}
                                        className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-1 ${isDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-surface-hover'} ${isSelected ? 'bg-accent-subtle text-accent' : 'text-primary'}`}
                                        onClick={() => {
                                          if (isDisabled) {
                                            return;
                                          }
                                          setEditDestId(cal.id);
                                          setEditDestPopoverOpen(false);
                                        }}
                                      >
                                        <Check
                                          className={`h-4 w-4 shrink-0 ${isSelected ? 'opacity-100' : 'opacity-0'}`}
                                          aria-hidden="true"
                                        />
                                        <span className="flex flex-col items-start">
                                          <span className="text-primary">{cal.name}</span>
                                          {isDisabled && (
                                            <span id={reasonId} className="text-xs text-secondary">
                                              {t('mappings.dest_already_source_tooltip')}
                                            </span>
                                          )}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </React.Fragment>
                              ))}
                            </div>
                          </PopoverContent>
                        </Popover>
                      </div>

                      {/* Bidirectional toggle */}
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <Label htmlFor="edit-bidirectional-switch" className="text-sm font-medium">
                            {t('mappings.bidirectional_toggle_label')}
                          </Label>
                          <Switch
                            id="edit-bidirectional-switch"
                            checked={editBidirectional}
                            onCheckedChange={setEditBidirectional}
                            disabled={savingEdit}
                          />
                        </div>
                        {editBidirectional && (
                          <div className="flex items-start gap-2 rounded-lg border border-info/20 bg-info-subtle p-3">
                            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info" aria-hidden="true" />
                            <span className="text-xs text-info-foreground">{t('mappings.bidirectional_info')}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </DialogBody>
            <DialogFooter>
              <Button
                variant="default"
                onClick={() => { setEditTarget(null); }}
                disabled={savingEdit}
              >
                {t('common.cancel')}
              </Button>
              <Button
                variant={editCalendarsDirty ? 'destructive' : 'primary'}
                onClick={() => { void handleSaveMapping(); }}
                disabled={savingEdit || (!editDetailsDirty && !editCalendarsDirty && !editBusyBlockTypeChangedFromOriginal)}
              >
                {savingEdit
                  ? (
                      <>
                        <Spinner />
                        {t('mappings.edit_saving')}
                      </>
                    )
                  : editCalendarsDirty
                    ? t('mappings.edit_save_rebuild')
                    : t('mappings.edit_save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </TooltipProvider>
    </AuthenticatedLayout>
  );
}
