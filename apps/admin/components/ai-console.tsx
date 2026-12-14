'use client';

import { Alert, Button, EmptyState, Input, Label, NativeSelect, Skeleton } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type {
  AiConsoleConfig,
  AiConsolePrompt,
  AiConsoleUsage,
  AiConsoleUserUsage,
  AiCost,
  AiCounts,
} from '@/lib/api/types';
import { formatCount, formatMicros } from '@/lib/dashboard/money';
import { Link } from '@/lib/i18n/navigation';
import { hasPermission } from '@/lib/navigation/nav';
import { Code, newRequestKey, validReason } from './billing-shared';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';
import { StepUpCancelled, useStepUp } from './step-up-provider';

/** The numeric overrides of the form, each with its allowed range (= the API's and the env's). */
export const AI_LIMIT_FIELDS = {
  dailyRequests: { min: 0, max: 100_000 },
  dailyTokens: { min: 0, max: 100_000_000 },
  monthlyRequests: { min: 0, max: 1_000_000 },
  monthlyTokens: { min: 0, max: 1_000_000_000 },
  ratePerMinute: { min: 1, max: 10_000 },
  budgetMonthlyMicros: { min: 0, max: Number.MAX_SAFE_INTEGER },
} as const;
export type AiLimitField = keyof typeof AI_LIMIT_FIELDS;
const LIMIT_FIELDS = Object.keys(AI_LIMIT_FIELDS) as AiLimitField[];

export interface AiDraft {
  providerEnabled: boolean;
  /** `''` = the environment's model. */
  model: string;
  /** `''` = the environment value. */
  values: Record<AiLimitField, string>;
}

const asText = (value: number | null) => (value === null ? '' : String(value));

export function draftOf(config: AiConsoleConfig): AiDraft {
  return {
    providerEnabled: config.provider.adminEnabled,
    model: config.model.override ?? '',
    values: {
      dailyRequests: asText(config.limits.dailyRequests.override),
      dailyTokens: asText(config.limits.dailyTokens.override),
      monthlyRequests: asText(config.limits.monthlyRequests.override),
      monthlyTokens: asText(config.limits.monthlyTokens.override),
      ratePerMinute: asText(config.ratePerMinute.override),
      budgetMonthlyMicros: asText(config.budgetMonthlyMicros.override),
    },
  };
}

/** `''` → null (environment); a whole number in range → it; anything else → `undefined`. */
export function overrideOf(field: AiLimitField, text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  const { min, max } = AI_LIMIT_FIELDS[field];
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

/** The `PUT /admin/ai/config` body, or the first invalid field. */
export function configBody(
  draft: AiDraft,
  reason: string,
  requestKey: string,
): { body: Record<string, unknown> } | { invalid: AiLimitField | 'reason' } {
  const parsed = {} as Record<AiLimitField, number | null>;
  for (const field of LIMIT_FIELDS) {
    const value = overrideOf(field, draft.values[field]);
    if (value === undefined) return { invalid: field };
    parsed[field] = value;
  }
  if (!validReason(reason)) return { invalid: 'reason' };
  return {
    body: {
      providerEnabled: draft.providerEnabled,
      model: draft.model === '' ? null : draft.model,
      limits: {
        dailyRequests: parsed.dailyRequests,
        dailyTokens: parsed.dailyTokens,
        monthlyRequests: parsed.monthlyRequests,
        monthlyTokens: parsed.monthlyTokens,
      },
      ratePerMinute: parsed.ratePerMinute,
      budgetMonthlyMicros: parsed.budgetMonthlyMicros,
      reason: reason.trim(),
      requestKey,
    },
  };
}

const USAGE_DAYS = [1, 7, 30, 90] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function useFormat() {
  const locale = useLocale();
  return {
    count: (value: number) => formatCount(value, locale),
    cost: (cost: readonly AiCost[]) =>
      cost.length === 0
        ? formatCount(0, locale)
        : cost.map((c) => formatMicros(String(c.micros), c.currency, locale)).join(' · '),
  };
}

/**
 * The AI management console (P10-09 part 1, ADR-0096). With `ai.read`: the provider the server
 * configures (and only whether an API key is set — never the key), the model and limits in force
 * with their environment values, the monthly limits of each plan, the AI coach kill switch, usage
 * aggregates (never a conversation or a user list) and the prompt versions. With
 * `ai.config.write`: switch the provider off / on, choose a model among the server's options,
 * override the global limits, rate and budget, and activate a prompt version — each with a reason,
 * a per-attempt request key and a fresh step-up; changes apply to the next AI call. With
 * `users.read` too: one account's AI counts by its id (audited). The API enforces all of it.
 */
export function AiConsole() {
  const t = useTranslations('ai');
  const { session } = useSession();
  const permissions = session?.permissions ?? [];
  const canWrite = hasPermission(permissions, 'ai.config.write');
  const canLookUp = hasPermission(permissions, 'users.read');
  const [config, setConfig] = useState<AiConsoleConfig | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setConfig(await adminApi.get<AiConsoleConfig>('/admin/ai/config'));
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  return (
    <section className="space-y-8">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <Alert tone="info">{t('privacy')}</Alert>
      {config === null ? (
        error ? (
          <ErrorAlert error={error} />
        ) : (
          <Skeleton className="h-48 w-full" />
        )
      ) : (
        <>
          <ProviderSection config={config} />
          <SettingsSection config={config} canWrite={canWrite} onSaved={setConfig} />
          <PlanQuotas config={config} />
        </>
      )}
      <UsageSection />
      {canLookUp ? <UserUsageSection /> : null}
      <PromptsSection canWrite={canWrite} />
    </section>
  );
}

function YesNo({ value }: { value: boolean }) {
  const t = useTranslations('ai');
  return <span className="font-medium">{value ? t('yes') : t('no')}</span>;
}

function ProviderSection({ config }: { config: AiConsoleConfig }) {
  const t = useTranslations('ai');
  return (
    <section className="space-y-3" aria-labelledby="ai-provider-heading">
      <h2 id="ai-provider-heading" className="text-lg font-semibold">
        {t('provider.title')}
      </h2>
      <Alert tone={config.provider.enabled ? 'info' : 'danger'}>
        {config.provider.enabled
          ? t('provider.running')
          : !config.provider.configured
            ? t('provider.notConfigured')
            : t('provider.switchedOff')}
      </Alert>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-text-secondary">{t('provider.id')}</dt>
          <dd>
            <Code>{config.provider.id}</Code>
          </dd>
        </div>
        <div>
          <dt className="text-text-secondary">{t('provider.apiKey')}</dt>
          <dd>
            <YesNo value={config.provider.apiKeyConfigured} />
            <span className="ms-2 text-xs text-text-secondary">{t('provider.apiKeyHint')}</span>
          </dd>
        </div>
        <div>
          <dt className="text-text-secondary">{t('provider.model')}</dt>
          <dd>{config.model.effective ? <Code>{config.model.effective}</Code> : '—'}</dd>
        </div>
        <div>
          <dt className="text-text-secondary">{t('killSwitch.title')}</dt>
          <dd className="space-x-2 rtl:space-x-reverse">
            <span className="font-medium">
              {config.killSwitch.enabled ? t('killSwitch.on') : t('killSwitch.off')}
            </span>
            <Link href="/system" className="text-accent underline">
              {t('killSwitch.manage')}
            </Link>
          </dd>
        </div>
      </dl>
    </section>
  );
}

function SettingsSection({
  config,
  canWrite,
  onSaved,
}: {
  config: AiConsoleConfig;
  canWrite: boolean;
  onSaved: (config: AiConsoleConfig) => void;
}) {
  const t = useTranslations('ai');
  const withStepUp = useStepUp();
  const dateTime = useDateTime();
  const { count } = useFormat();
  const [draft, setDraft] = useState<AiDraft>(() => draftOf(config));
  const [reason, setReason] = useState('');
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [invalid, setInvalid] = useState<AiLimitField | 'reason' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  const environmentOf = (field: AiLimitField): number | null =>
    field === 'ratePerMinute'
      ? config.ratePerMinute.environment
      : field === 'budgetMonthlyMicros'
        ? config.budgetMonthlyMicros.environment
        : config.limits[field].environment;
  const effectiveOf = (field: AiLimitField): number | null =>
    field === 'ratePerMinute'
      ? config.ratePerMinute.effective
      : field === 'budgetMonthlyMicros'
        ? config.budgetMonthlyMicros.effective
        : config.limits[field].effective;
  const shown = (value: number | null) => (value === null ? t('settings.noCap') : count(value));

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const built = configBody(draft, reason, requestKey);
    if ('invalid' in built) {
      setInvalid(built.invalid);
      return;
    }
    setInvalid(null);
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const res = await withStepUp(() =>
        adminApi.put<{ changed: boolean; config: AiConsoleConfig }>('/admin/ai/config', built.body),
      );
      onSaved(res.config);
      setDraft(draftOf(res.config));
      setReason('');
      setRequestKey(newRequestKey());
      setSaved(res.changed);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  const disabled = !canWrite || busy;
  return (
    <section className="space-y-3" aria-labelledby="ai-settings-heading">
      <h2 id="ai-settings-heading" className="text-lg font-semibold">
        {t('settings.title')}
      </h2>
      <p className="text-sm text-text-secondary">
        {canWrite ? t('settings.explain') : t('settings.readOnly')}
      </p>
      <p className="text-xs text-text-secondary">
        {config.updatedAt
          ? t('settings.updatedAt', { at: dateTime(config.updatedAt) })
          : t('settings.neverChanged')}
      </p>
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={draft.providerEnabled}
            disabled={disabled || !config.provider.configured}
            onChange={(event) => setDraft({ ...draft, providerEnabled: event.target.checked })}
          />
          {t('settings.providerEnabled')}
        </label>
        <div className="space-y-1.5">
          <Label htmlFor="ai-model">{t('settings.model')}</Label>
          <NativeSelect
            id="ai-model"
            dir="ltr"
            value={draft.model}
            disabled={disabled || config.model.options.length === 0}
            onChange={(event) => setDraft({ ...draft, model: event.target.value })}
          >
            <option value="">
              {t('settings.modelDefault', { model: config.model.environment ?? '—' })}
            </option>
            {config.model.options.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {LIMIT_FIELDS.map((field) => (
            <div key={field} className="space-y-1.5">
              <Label htmlFor={`ai-${field}`}>{t(`settings.fields.${field}`)}</Label>
              <Input
                id={`ai-${field}`}
                inputMode="numeric"
                dir="ltr"
                value={draft.values[field]}
                disabled={disabled}
                aria-invalid={invalid === field || undefined}
                aria-describedby={`ai-${field}-hint`}
                onChange={(event) =>
                  setDraft({ ...draft, values: { ...draft.values, [field]: event.target.value } })
                }
              />
              <p id={`ai-${field}-hint`} className="text-xs text-text-secondary">
                {invalid === field
                  ? t('settings.invalidNumber')
                  : t('settings.hint', {
                      environment: shown(environmentOf(field)),
                      effective: shown(effectiveOf(field)),
                    })}
              </p>
            </div>
          ))}
        </div>
        {canWrite ? (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="ai-reason">{t('settings.reason')}</Label>
              <Input
                id="ai-reason"
                value={reason}
                maxLength={200}
                disabled={busy}
                aria-invalid={invalid === 'reason' || undefined}
                onChange={(event) => setReason(event.target.value)}
              />
              {invalid === 'reason' ? (
                <p className="text-xs text-danger">{t('settings.reasonInvalid')}</p>
              ) : null}
            </div>
            <ErrorAlert error={error} />
            {saved !== null ? (
              <Alert tone="success">{saved ? t('settings.saved') : t('settings.unchanged')}</Alert>
            ) : null}
            <Button type="submit" disabled={busy}>
              {t('settings.save')}
            </Button>
          </>
        ) : null}
      </form>
    </section>
  );
}

function PlanQuotas({ config }: { config: AiConsoleConfig }) {
  const t = useTranslations('ai');
  const { count } = useFormat();
  const limit = (value: number | null) => (value === null ? t('plans.global') : count(value));
  return (
    <section className="space-y-3" aria-labelledby="ai-plans-heading">
      <h2 id="ai-plans-heading" className="text-lg font-semibold">
        {t('plans.title')}
      </h2>
      <p className="text-sm text-text-secondary">{t('plans.explain')}</p>
      {config.planQuotas.length === 0 ? (
        <EmptyState title={t('plans.empty')} />
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-start text-text-secondary">
              <th className="py-1 text-start font-medium">{t('plans.plan')}</th>
              <th className="py-1 text-start font-medium">{t('plans.monthlyRequests')}</th>
              <th className="py-1 text-start font-medium">{t('plans.monthlyTokens')}</th>
            </tr>
          </thead>
          <tbody>
            {config.planQuotas.map((plan) => (
              <tr key={plan.planKey} className="border-t border-border">
                <td className="py-1">
                  <Code>{`${plan.planKey} v${plan.version}`}</Code>
                </td>
                <td className="py-1">{limit(plan.monthlyRequests)}</td>
                <td className="py-1">{limit(plan.monthlyTokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function CountsTiles({ counts, users }: { counts: AiCounts; users?: number }) {
  const t = useTranslations('ai');
  const { count, cost } = useFormat();
  const tiles: [string, string][] = [
    [t('usage.requests'), count(counts.requests)],
    [t('usage.succeeded'), count(counts.succeeded)],
    [t('usage.failed'), count(counts.failed)],
    [t('usage.blocked'), count(counts.blocked)],
    [t('usage.contentRefused'), count(counts.contentRefused)],
    [t('usage.tokens'), count(counts.totalTokens)],
    [t('usage.cost'), cost(counts.cost)],
  ];
  if (users !== undefined) tiles.push([t('usage.users'), count(users)]);
  return (
    <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {tiles.map(([label, value]) => (
        <div key={label} className="rounded-md border border-border p-3">
          <dt className="text-xs text-text-secondary">{label}</dt>
          <dd className="text-lg font-semibold">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function UsageSection() {
  const t = useTranslations('ai');
  const { count, cost } = useFormat();
  const [days, setDays] = useState<number>(30);
  const [usage, setUsage] = useState<AiConsoleUsage | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    adminApi
      .get<AiConsoleUsage>('/admin/ai/usage', { days: String(days) })
      .then((res) => {
        if (!live) return;
        setUsage(res);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (live) setError(caught);
      });
    return () => {
      live = false;
    };
  }, [days]);

  return (
    <section className="space-y-3" aria-labelledby="ai-usage-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2 id="ai-usage-heading" className="text-lg font-semibold">
          {t('usage.title')}
        </h2>
        <div className="space-y-1.5">
          <Label htmlFor="ai-usage-days">{t('usage.period')}</Label>
          <NativeSelect
            id="ai-usage-days"
            value={String(days)}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            {USAGE_DAYS.map((d) => (
              <option key={d} value={String(d)}>
                {d === 1 ? t('usage.today') : t('usage.days', { count: d })}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <p className="text-sm text-text-secondary">{t('usage.explain')}</p>
      <ErrorAlert error={error} />
      {usage === null ? (
        error ? null : (
          <Skeleton className="h-32 w-full" />
        )
      ) : (
        <>
          <CountsTiles counts={usage.totals} users={usage.totals.users} />
          <h3 className="font-semibold">{t('usage.byModel')}</h3>
          {usage.models.length === 0 ? (
            <EmptyState title={t('usage.empty')} />
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-text-secondary">
                  <th className="py-1 text-start font-medium">{t('usage.model')}</th>
                  <th className="py-1 text-start font-medium">{t('usage.requests')}</th>
                  <th className="py-1 text-start font-medium">{t('usage.failed')}</th>
                  <th className="py-1 text-start font-medium">{t('usage.tokens')}</th>
                  <th className="py-1 text-start font-medium">{t('usage.cost')}</th>
                </tr>
              </thead>
              <tbody>
                {usage.models.map((row) => (
                  <tr key={`${row.provider}/${row.model ?? ''}`} className="border-t border-border">
                    <td className="py-1">
                      <Code>{`${row.provider} · ${row.model ?? '—'}`}</Code>
                    </td>
                    <td className="py-1">{count(row.requests)}</td>
                    <td className="py-1">{count(row.failed)}</td>
                    <td className="py-1">{count(row.totalTokens)}</td>
                    <td className="py-1">{cost(row.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3 className="font-semibold">{t('usage.errors')}</h3>
          {usage.errors.length === 0 ? (
            <p className="text-sm text-text-secondary">{t('usage.noErrors')}</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {usage.errors.map((e) => (
                <li key={e.code} className="flex justify-between gap-3">
                  <Code>{e.code}</Code>
                  <span>{count(e.count)}</span>
                </li>
              ))}
            </ul>
          )}
          <h3 className="font-semibold">{t('usage.byDay')}</h3>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-text-secondary">
                <th className="py-1 text-start font-medium">{t('usage.day')}</th>
                <th className="py-1 text-start font-medium">{t('usage.requests')}</th>
                <th className="py-1 text-start font-medium">{t('usage.blocked')}</th>
                <th className="py-1 text-start font-medium">{t('usage.tokens')}</th>
                <th className="py-1 text-start font-medium">{t('usage.cost')}</th>
              </tr>
            </thead>
            <tbody>
              {usage.daily.map((row) => (
                <tr key={row.day} className="border-t border-border">
                  <td className="py-1">
                    <Code>{row.day}</Code>
                  </td>
                  <td className="py-1">{count(row.requests)}</td>
                  <td className="py-1">{count(row.blocked)}</td>
                  <td className="py-1">{count(row.totalTokens)}</td>
                  <td className="py-1">{cost(row.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function UserUsageSection() {
  const t = useTranslations('ai');
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [result, setResult] = useState<AiConsoleUserUsage | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const id = text.trim();
    if (!UUID.test(id)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setError(null);
    try {
      setResult(
        await adminApi.get<AiConsoleUserUsage>(`/admin/ai/users/${id.toLowerCase()}/usage`, {
          days: '30',
        }),
      );
    } catch (caught) {
      setResult(null);
      setError(caught);
    }
  }

  return (
    <section className="space-y-3" aria-labelledby="ai-user-heading">
      <h2 id="ai-user-heading" className="text-lg font-semibold">
        {t('user.title')}
      </h2>
      <p className="text-sm text-text-secondary">{t('user.explain')}</p>
      <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="ai-user-id">{t('user.id')}</Label>
          <Input
            id="ai-user-id"
            dir="ltr"
            value={text}
            aria-invalid={invalid || undefined}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <Button type="submit" variant="outline">
          {t('user.lookUp')}
        </Button>
      </form>
      {invalid ? <p className="text-xs text-danger">{t('user.invalid')}</p> : null}
      <ErrorAlert error={error} />
      {result ? <CountsTiles counts={result.totals} /> : null}
    </section>
  );
}

function PromptsSection({ canWrite }: { canWrite: boolean }) {
  const t = useTranslations('ai');
  const withStepUp = useStepUp();
  const dateTime = useDateTime();
  const { count } = useFormat();
  const [prompts, setPrompts] = useState<readonly AiConsolePrompt[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reason, setReason] = useState('');
  const [invalidReason, setInvalidReason] = useState(false);
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    adminApi
      .get<{ items: AiConsolePrompt[] }>('/admin/ai/prompts')
      .then((res) => {
        if (live) setPrompts(res.items);
      })
      .catch((caught: unknown) => {
        if (live) setError(caught);
      });
    return () => {
      live = false;
    };
  }, []);

  async function activate(key: string, version: number) {
    if (!validReason(reason)) {
      setInvalidReason(true);
      return;
    }
    setInvalidReason(false);
    setBusy(true);
    setError(null);
    try {
      const res = await withStepUp(() =>
        adminApi.post<{ changed: boolean; prompt: AiConsolePrompt }>(
          `/admin/ai/prompts/${key}/activate`,
          { version, reason: reason.trim(), requestKey },
        ),
      );
      setPrompts((list) => list?.map((p) => (p.key === key ? res.prompt : p)) ?? list);
      setReason('');
      setRequestKey(newRequestKey());
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3" aria-labelledby="ai-prompts-heading">
      <h2 id="ai-prompts-heading" className="text-lg font-semibold">
        {t('prompts.title')}
      </h2>
      <p className="text-sm text-text-secondary">{t('prompts.explain')}</p>
      {canWrite ? (
        <div className="space-y-1.5">
          <Label htmlFor="ai-prompt-reason">{t('prompts.reason')}</Label>
          <Input
            id="ai-prompt-reason"
            value={reason}
            maxLength={200}
            aria-invalid={invalidReason || undefined}
            onChange={(event) => setReason(event.target.value)}
          />
          {invalidReason ? (
            <p className="text-xs text-danger">{t('settings.reasonInvalid')}</p>
          ) : null}
        </div>
      ) : null}
      <ErrorAlert error={error} />
      {prompts === null ? (
        error ? null : (
          <Skeleton className="h-24 w-full" />
        )
      ) : prompts.length === 0 ? (
        <EmptyState title={t('prompts.empty')} />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {prompts.map((prompt) => (
            <li key={prompt.key} className="space-y-2 p-3">
              <p className="font-medium">
                <Code>{prompt.key}</Code>
              </p>
              <ul className="space-y-1 text-sm">
                {prompt.versions.map((v) => (
                  <li key={v.version} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {t('prompts.version', {
                        version: v.version,
                        length: count(v.templateLength),
                        at: dateTime(v.createdAt),
                      })}
                    </span>
                    {v.active ? (
                      <span className="font-medium text-accent">{t('prompts.active')}</span>
                    ) : canWrite ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void activate(prompt.key, v.version)}
                      >
                        {t('prompts.activate', { version: v.version })}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
