'use client';

import type { GoalPriority, GoalStatus } from '@habit/shared-types';
import { cn } from '@habit/ui';
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CirclePauseIcon,
  CircleXIcon,
  FlagIcon,
  LockIcon,
  type LucideIcon,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

/** Each status has its own icon, so it never relies on colour alone. */
const STATUS_ICONS: Record<GoalStatus, LucideIcon> = {
  not_started: CircleDashedIcon,
  in_progress: CircleDotIcon,
  on_hold: CirclePauseIcon,
  completed: CircleCheckIcon,
  abandoned: CircleXIcon,
};

const PILL =
  'inline-flex min-h-6 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap';

export function GoalStatusBadge({ status }: { status: GoalStatus }) {
  const t = useTranslations('goals.statuses');
  const Icon = STATUS_ICONS[status];
  return (
    <span
      className={cn(
        PILL,
        status === 'completed'
          ? 'border-accent/60 bg-accent/15 text-text-primary'
          : status === 'abandoned'
            ? 'border-border text-text-secondary'
            : 'border-border-strong text-text-primary',
      )}
      data-goal-status={status}
    >
      <Icon aria-hidden="true" className="size-3.5" />
      {t(status)}
    </span>
  );
}

export function GoalPriorityBadge({ priority }: { priority: GoalPriority }) {
  const t = useTranslations('goals');
  return (
    <span
      className={cn(
        PILL,
        priority === 'critical'
          ? 'border-danger/60 text-danger'
          : priority === 'high'
            ? 'border-accent/60 text-accent'
            : 'border-border text-text-secondary',
      )}
      data-goal-priority={priority}
    >
      <FlagIcon aria-hidden="true" className="size-3.5" />
      {t('priorityLabel', { priority: t(`priorities.${priority}`) })}
    </span>
  );
}

export function GoalPrivateBadge() {
  const t = useTranslations('goals');
  return (
    <span className={cn(PILL, 'border-border text-text-secondary')} title={t('privateHint')}>
      <LockIcon aria-hidden="true" className="size-3.5" />
      {t('private')}
    </span>
  );
}

export { STATUS_ICONS };
