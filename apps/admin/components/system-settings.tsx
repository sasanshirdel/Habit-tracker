'use client';

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Skeleton,
} from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type { MaintenanceSetting, SystemModuleSetting } from '@/lib/api/types';
import { hasPermission } from '@/lib/navigation/nav';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';
import { StepUpCancelled, useStepUp } from './step-up-provider';

/** Module keys with their own label in `system.modules.*`; any other key shows as-is. */
const MODULE_LABELS = [
  'habits',
  'check_ins',
  'reminders',
  'account',
  'goals',
  'tasks',
  'planner',
  'focus',
  'journal',
  'captures',
  'reviews',
  'wellbeing',
  'insights',
  'ai_coach',
  'payments',
] as const;
type LabelledModule = (typeof MODULE_LABELS)[number];

function isLabelled(key: string): key is LabelledModule {
  return (MODULE_LABELS as readonly string[]).includes(key);
}

interface MaintenanceDraft {
  en: string;
  fa: string;
  retryAfterMinutes: string;
}

function draftOf(setting: MaintenanceSetting): MaintenanceDraft {
  return {
    en: setting.message.en ?? '',
    fa: setting.message.fa ?? '',
    retryAfterMinutes:
      setting.retryAfterSeconds === null ? '' : String(Math.round(setting.retryAfterSeconds / 60)),
  };
}

/** `''` → none; else whole minutes 1–1440 → seconds; anything else → `undefined` (invalid). */
export function retryAfterSecondsOf(minutes: string): number | null | undefined {
  const trimmed = minutes.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= 1 && value <= 1440 ? value * 60 : undefined;
}

/**
 * System settings (P10-12 part 1, ADR-0091): one switch per registry module (core modules shown
 * locked on) and maintenance mode with its fa/en notice and suggested retry time. Reading needs
 * `system.read`; switches need `system.flags.write`, maintenance `system.maintenance.write`, both
 * with a fresh step-up. Turning maintenance on asks for confirmation first, since it blocks every
 * customer route. The API enforces all of this; the buttons only follow the permissions.
 */
export function SystemSettings() {
  const t = useTranslations('system');
  const { session } = useSession();
  const withStepUp = useStepUp();
  const dateTime = useDateTime();
  const permissions = session?.permissions ?? [];
  const canSwitch = hasPermission(permissions, 'system.flags.write');
  const canMaintain = hasPermission(permissions, 'system.maintenance.write');

  const [modules, setModules] = useState<readonly SystemModuleSetting[] | null>(null);
  const [maintenance, setMaintenance] = useState<MaintenanceSetting | null>(null);
  const [draft, setDraft] = useState<MaintenanceDraft>({ en: '', fa: '', retryAfterMinutes: '' });
  const [error, setError] = useState<unknown>(null);
  const [maintenanceError, setMaintenanceError] = useState<unknown>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invalidRetry, setInvalidRetry] = useState(false);

  const load = useCallback(async () => {
    try {
      const [list, state] = await Promise.all([
        adminApi.get<{ items: SystemModuleSetting[] }>('/admin/system/modules'),
        adminApi.get<MaintenanceSetting>('/admin/system/maintenance'),
      ]);
      setModules(list.items);
      setMaintenance(state);
      setDraft(draftOf(state));
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  async function toggleModule(module: SystemModuleSetting) {
    setBusy(true);
    setError(null);
    try {
      const updated = await withStepUp(() =>
        adminApi.put<SystemModuleSetting>(`/admin/system/modules/${module.key}`, {
          enabled: !module.enabled,
        }),
      );
      setModules((list) => list?.map((m) => (m.key === updated.key ? updated : m)) ?? list);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function saveMaintenance(enabled: boolean) {
    const retryAfterSeconds = retryAfterSecondsOf(draft.retryAfterMinutes);
    if (retryAfterSeconds === undefined) {
      setInvalidRetry(true);
      setConfirmOpen(false);
      return;
    }
    setInvalidRetry(false);
    setBusy(true);
    setMaintenanceError(null);
    try {
      const updated = await withStepUp(() =>
        adminApi.put<MaintenanceSetting>('/admin/system/maintenance', {
          enabled,
          message: { en: draft.en, fa: draft.fa },
          retryAfterSeconds,
        }),
      );
      setMaintenance(updated);
      setDraft(draftOf(updated));
      setConfirmOpen(false);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setMaintenanceError(caught);
    } finally {
      setBusy(false);
    }
  }

  const label = (key: string) => (isLabelled(key) ? t(`modules.${key}`) : key);
  const loading = modules === null || maintenance === null;

  return (
    <section className="space-y-8">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <ErrorAlert error={error} />
      {loading ? (
        error ? null : (
          <Skeleton className="h-48 w-full" />
        )
      ) : (
        <>
          <section className="space-y-3" aria-labelledby="maintenance-heading">
            <h2 id="maintenance-heading" className="text-lg font-semibold">
              {t('maintenance.title')}
            </h2>
            <Alert tone={maintenance.enabled ? 'danger' : 'info'}>
              {maintenance.enabled
                ? t('maintenance.on', {
                    since: maintenance.startedAt ? dateTime(maintenance.startedAt) : '—',
                  })
                : t('maintenance.off')}
            </Alert>
            <p className="text-sm text-text-secondary">{t('maintenance.explain')}</p>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="maintenance-en">{t('maintenance.messageEn')}</Label>
                <Input
                  id="maintenance-en"
                  dir="ltr"
                  maxLength={500}
                  value={draft.en}
                  disabled={!canMaintain || busy}
                  onChange={(event) => setDraft({ ...draft, en: event.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="maintenance-fa">{t('maintenance.messageFa')}</Label>
                <Input
                  id="maintenance-fa"
                  dir="rtl"
                  maxLength={500}
                  value={draft.fa}
                  disabled={!canMaintain || busy}
                  onChange={(event) => setDraft({ ...draft, fa: event.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="maintenance-retry">{t('maintenance.retryAfter')}</Label>
                <Input
                  id="maintenance-retry"
                  inputMode="numeric"
                  dir="ltr"
                  value={draft.retryAfterMinutes}
                  disabled={!canMaintain || busy}
                  aria-invalid={invalidRetry || undefined}
                  aria-describedby="maintenance-retry-hint"
                  onChange={(event) =>
                    setDraft({ ...draft, retryAfterMinutes: event.target.value })
                  }
                />
                <p id="maintenance-retry-hint" className="text-xs text-text-secondary">
                  {invalidRetry ? t('maintenance.retryInvalid') : t('maintenance.retryHint')}
                </p>
              </div>
            </div>
            <ErrorAlert error={maintenanceError} />
            {canMaintain ? (
              <div className="flex flex-wrap gap-2">
                {maintenance.enabled ? (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void saveMaintenance(true)}
                    >
                      {t('maintenance.save')}
                    </Button>
                    <Button
                      type="button"
                      disabled={busy}
                      onClick={() => void saveMaintenance(false)}
                    >
                      {t('maintenance.turnOff')}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void saveMaintenance(false)}
                    >
                      {t('maintenance.save')}
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      disabled={busy}
                      onClick={() => {
                        setMaintenanceError(null);
                        setConfirmOpen(true);
                      }}
                    >
                      {t('maintenance.turnOn')}
                    </Button>
                  </>
                )}
              </div>
            ) : null}
          </section>

          <section className="space-y-3" aria-labelledby="modules-heading">
            <h2 id="modules-heading" className="text-lg font-semibold">
              {t('modulesTitle')}
            </h2>
            <p className="text-sm text-text-secondary">{t('modulesExplain')}</p>
            <ul className="divide-y divide-border rounded-md border border-border">
              {modules.map((module) => (
                <li
                  key={module.key}
                  className="flex flex-wrap items-center justify-between gap-3 p-3"
                >
                  <div className="space-y-0.5">
                    <p className="font-medium">{label(module.key)}</p>
                    <p className="text-xs text-text-secondary">
                      {module.core
                        ? t('core')
                        : module.updatedAt
                          ? t('changedAt', { at: dateTime(module.updatedAt) })
                          : t('atDefault')}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={module.enabled}
                    aria-label={label(module.key)}
                    disabled={module.core || !canSwitch || busy}
                    onClick={() => void toggleModule(module)}
                    className="rounded-md border border-border px-3 py-1 text-sm font-medium aria-checked:border-accent aria-checked:text-accent disabled:opacity-60"
                  >
                    {module.core ? t('locked') : module.enabled ? t('on') : t('off')}
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t('maintenance.confirmTitle')}</DialogTitle>
                <DialogDescription>{t('maintenance.confirmDescription')}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setConfirmOpen(false)}>
                  {t('maintenance.cancel')}
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  disabled={busy}
                  onClick={() => void saveMaintenance(true)}
                >
                  {t('maintenance.confirm')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </section>
  );
}
