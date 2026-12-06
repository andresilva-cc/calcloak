import type { FormEvent } from 'react';
import type React from 'react';
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import type { UserResponse } from '@calcloak/shared/types';

import { api } from '../api.js';
import { getUserFriendlyError } from '../lib/error.js';
import { useAuth } from '../AuthContext.js';
import { AuthenticatedLayout } from '../components/layouts/AuthenticatedLayout.js';
import { Alert, AlertDescription } from '../components/ui/alert.js';
import { Button } from '../components/ui/button.js';
import {
  Dialog,
  DialogBody,
  DialogDestructiveContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog.js';
import { Input } from '../components/ui/input.js';
import { Label } from '../components/ui/label.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { Spinner } from '../components/ui/spinner.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import i18n from '../i18n/index.js';
import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, SUPPORTED_LOCALES } from '../i18n/config.js';
import type { SupportedLocale } from '../i18n/config.js';

type User = UserResponse;

type TabKey = 'profile' | 'account';

function ProfileTab({ user, onUserUpdate }: { user: User; onUserUpdate: (u: User) => void }): React.ReactElement {
  const { t } = useTranslation();
  const [displayName, setDisplayName] = useState(user.displayName ?? '');
  const [locale, setLocale] = useState<SupportedLocale>(
    (SUPPORTED_LOCALES as ReadonlyArray<string>).includes(i18n.language)
      ? (i18n.language as SupportedLocale)
      : DEFAULT_LOCALE,
  );
  const [saving, setSaving] = useState(false);

  const storedLocale = (SUPPORTED_LOCALES as ReadonlyArray<string>).includes(
    user.locale ?? '',
  )
    ? (user.locale as SupportedLocale)
    : DEFAULT_LOCALE;
  const isDirty
    = displayName !== (user.displayName ?? '') || locale !== storedLocale;

  async function handleSave(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setSaving(true);
    try {
      const updated = await api.patch<User>('/users/me', {
        displayName: displayName.trim() || null,
        locale,
      });
      onUserUpdate(updated);
      await i18n.changeLanguage(locale);
      document.documentElement.lang = locale;
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      toast.success(t('settings.profile.save_success'));
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('settings.load_error')));
    }
    finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <h2 className="text-lg font-semibold text-primary font-heading">
        {t('settings.profile.title')}
      </h2>
      <form onSubmit={(e) => { void handleSave(e); }} className="space-y-5">
        <div className="space-y-1.5">
          <Label htmlFor="displayName">{t('settings.profile.display_name_label')}</Label>
          <Input
            id="displayName"
            type="text"
            value={displayName}
            onChange={(e) => { setDisplayName(e.target.value); }}
            disabled={saving}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="language">{t('settings.profile.language_label')}</Label>
          <Select
            value={locale}
            onValueChange={(v) => {
              setLocale(v as SupportedLocale);
            }}
          >
            <SelectTrigger id="language" disabled={saving}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="en-US">{t('settings.language.en_us')}</SelectItem>
              <SelectItem value="pt-BR">{t('settings.language.pt_br')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label>{t('settings.profile.email_label')}</Label>
          <div className="flex h-10 w-full items-center rounded-lg border border-subtle bg-canvas px-3 text-sm text-secondary">
            {user.email}
          </div>
        </div>
        <div className="flex justify-end pt-1">
          <Button type="submit" variant="primary" disabled={saving || !isDirty} className="w-full sm:w-auto">
            {saving
              ? (
                  <>
                    <Spinner />
                    {t('settings.profile.saving')}
                  </>
                )
              : t('settings.profile.save')}
          </Button>
        </div>
      </form>
    </div>
  );
}

function AccountTab(): React.ReactElement {
  const { t } = useTranslation();
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);

  async function handleDeleteAccount(): Promise<void> {
    if (deleteConfirm !== 'DELETE') {
      return;
    }
    setDeleting(true);
    try {
      await api.delete('/users/me');
      logout();
      void navigate('/login');
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('settings.load_error')));
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-10">
      {/* Danger zone */}
      <div className="rounded-xl border border-error/20 bg-error-subtle p-6">
        <h2 className="text-lg font-semibold text-primary font-heading">
          {t('settings.account.delete_account_title')}
        </h2>
        <p className="mt-2 text-sm text-secondary">
          {t('settings.account.delete_account_description')}
        </p>
        <Button
          variant="destructive"
          onClick={() => { setDeleteDialogOpen(true); }}
          className="mt-4"
        >
          {t('settings.account.delete_account_button')}
        </Button>
      </div>

      {/* Delete confirmation dialog */}
      <Dialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteDialogOpen(false);
            setDeleteConfirm('');
          }
        }}
      >
        <DialogDestructiveContent>
          <DialogHeader>
            <DialogTitle>{t('settings.account.delete_dialog_title')}</DialogTitle>
            <DialogDescription>
              {t('settings.account.delete_dialog_description')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="space-y-1.5">
              <Label htmlFor="delete-confirm">{t('settings.account.delete_dialog_confirm_label')}</Label>
              <Input
                id="delete-confirm"
                type="text"
                placeholder={t('settings.account.delete_dialog_confirm_placeholder')}
                value={deleteConfirm}
                onChange={(e) => { setDeleteConfirm(e.target.value); }}
                disabled={deleting}
                aria-describedby="delete-confirm-hint"
              />
              <p id="delete-confirm-hint" className="text-xs text-muted">
                {t('settings.account.delete_dialog_confirm_hint')}
              </p>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="destructive"
              onClick={() => { void handleDeleteAccount(); }}
              disabled={deleting || deleteConfirm !== 'DELETE'}
            >
              {deleting
                ? (
                    <>
                      <Spinner />
                      {t('settings.account.deleting')}
                    </>
                  )
                : t('settings.account.delete_dialog_submit')}
            </Button>
          </DialogFooter>
        </DialogDestructiveContent>
      </Dialog>
    </div>
  );
}

export function SettingsPage(): React.ReactElement {
  const { t } = useTranslation();
  const { tab } = useParams<{ tab?: string }>();
  const navigate = useNavigate();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const activeTab: TabKey = (tab === 'account' ? 'account' : 'profile');

  function loadUser(): void {
    setLoading(true);
    setLoadError(null);
    api.get<User>('/users/me')
      .then((data) => {
        setUser(data);
      })
      .catch((err) => {
        setLoadError(getUserFriendlyError(err, t('settings.load_error')));
      })
      .finally(() => {
        setLoading(false);
      });
  }

  useEffect(() => {
    loadUser();
  }, []);

  return (
    <AuthenticatedLayout>
      <h1 className="mb-6 font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
        {t('settings.title')}
      </h1>

      {loading
        ? (
            <div aria-busy="true" aria-label={t('settings.title')} className="animate-pulse space-y-6">
              <div className="flex gap-4 border-b border-subtle pb-2.5">
                <div className="h-4 w-16 rounded-lg bg-surface-hover" />
                <div className="h-4 w-16 rounded-lg bg-surface-hover" />
              </div>
              <div className="h-5 w-32 rounded-lg bg-surface-hover" />
              <div className="space-y-5">
                <div className="space-y-1.5">
                  <div className="h-3.5 w-24 rounded bg-surface-hover" />
                  <div className="h-10 w-full rounded-lg bg-surface-hover" />
                </div>
                <div className="space-y-1.5">
                  <div className="h-3.5 w-20 rounded bg-surface-hover" />
                  <div className="h-10 w-full rounded-lg bg-surface-hover" />
                </div>
                <div className="space-y-1.5">
                  <div className="h-3.5 w-14 rounded bg-surface-hover" />
                  <div className="h-10 w-full rounded-lg bg-surface-hover" />
                </div>
              </div>
            </div>
          )
        : loadError !== null
          ? (
              <Alert variant="error">
                <AlertDescription>
                  {loadError}
                  {' '}
                  <button
                    type="button"
                    className="cursor-pointer underline underline-offset-2 text-error-foreground hover:text-error transition-colors"
                    onClick={loadUser}
                  >
                    {t('common.retry')}
                  </button>
                </AlertDescription>
              </Alert>
            )
          : user !== null
            ? (
                <Tabs
                  value={activeTab}
                  onValueChange={(v) => { void navigate(`/settings/${v}`); }}
                >
                  <TabsList aria-label={t('settings.sections_aria')}>
                    <TabsTrigger value="profile">{t('settings.profile_tab')}</TabsTrigger>
                    <TabsTrigger value="account">{t('settings.account_tab')}</TabsTrigger>
                  </TabsList>
                  <TabsContent value="profile">
                    <ProfileTab
                      user={user}
                      onUserUpdate={(updated) => { setUser(updated); }}
                    />
                  </TabsContent>
                  <TabsContent value="account">
                    <AccountTab />
                  </TabsContent>
                </Tabs>
              )
            : null}
    </AuthenticatedLayout>
  );
}
