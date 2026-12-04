import { Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_PLAN_KEY,
  LIVE_PLAN_ASSIGNMENT_STATUSES,
  SUBSCRIPTION_GRACE_DAYS,
  SUBSCRIPTION_TRIAL_DAYS,
  type PlanAssignmentStatus,
  type PlanRenewalMode,
  type SubscriptionEvent,
  type SubscriptionEventSource,
} from '@habit/shared-types';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import {
  SubscriptionTransitionError,
  graceCutoff,
  nextStatus,
  type LifecycleState,
} from './subscription-lifecycle.js';

const DAY = 86_400_000;

/** One lifecycle event to apply (P9-03, ADR-0076). */
export interface LifecycleEventInput {
  userId: string;
  event: SubscriptionEvent;
  /** The subscription to act on; default: the user's live (or still-in-force canceled) one. */
  assignmentId?: string;
  /** Creating events: the plan key (default `pro`). Its published version is assigned. */
  planKey?: string;
  /**
   * New period end for `start_trial` (default now + trial days), `activate`, `admin_grant`
   * (null = open-ended), `renew` / `recover` (required, after `now`).
   */
  periodEnd?: Date | null;
  /** Creating events: `manual` (default) or `auto` (reserved). */
  renewal?: PlanRenewalMode;
  source?: SubscriptionEventSource;
  /** Idempotency key (unique per user): a replay returns the first result and changes nothing. */
  eventKey?: string;
  /** Apply only if the subscription is still in this state (the scan's re-check under the lock). */
  expectStatus?: PlanAssignmentStatus;
  now?: Date;
}

export interface LifecycleEventResult {
  assignmentId: string;
  from: LifecycleState;
  to: PlanAssignmentStatus;
  /** True when `eventKey` had been applied before (nothing changed now). */
  replayed: boolean;
  /** True when `expectStatus` no longer matched (nothing changed). */
  skipped: boolean;
}

interface LockedRow {
  id: string;
  status: string;
  ends_at: Date | null;
  grace_ends_at: Date | null;
  renewal: string;
}

/**
 * Applies subscription lifecycle events (backlog P9-03, ADR-0076). Each event runs in one
 * transaction: a per-user advisory lock serialises every lifecycle change of that user, the
 * subscription row is locked `FOR UPDATE`, the pure state machine decides, the row is updated and
 * one append-only `subscription_events` row is written (the audit trail). Invalid transitions
 * throw `SubscriptionTransitionError` and change nothing. No payment provider: events come from
 * internal calls and the lifecycle scan; `future_provider` is a reserved source.
 */
@Injectable()
export class SubscriptionLifecycleService {
  private readonly logger = new Logger(SubscriptionLifecycleService.name);

  constructor(private readonly prisma: PrismaService) {}

  apply(input: LifecycleEventInput): Promise<LifecycleEventResult> {
    return this.prisma.$transaction((tx) => this.applyIn(tx, input));
  }

  async applyIn(
    tx: DatabaseTransaction,
    input: LifecycleEventInput,
  ): Promise<LifecycleEventResult> {
    const now = input.now ?? new Date();
    const { userId, event } = input;
    await tx.$queryRaw`
      SELECT 1 AS locked FROM (
        SELECT pg_advisory_xact_lock(hashtextextended(${`subscription:${userId}`}, 0))
      ) AS l`;

    if (input.eventKey !== undefined) {
      const seen = await tx.subscriptionEvent.findUnique({
        where: { userId_eventKey: { userId, eventKey: input.eventKey } },
      });
      if (seen) {
        if (seen.event !== event) {
          throw new SubscriptionTransitionError(
            'event_key_reused',
            seen.toStatus as PlanAssignmentStatus,
            event,
          );
        }
        return {
          assignmentId: seen.assignmentId,
          from: seen.fromStatus as LifecycleState,
          to: seen.toStatus as PlanAssignmentStatus,
          replayed: true,
          skipped: false,
        };
      }
    }

    const row = await this.lockTarget(tx, userId, input.assignmentId, event, now);
    const from = (row?.status ?? null) as LifecycleState;
    if (input.expectStatus !== undefined && from !== input.expectStatus) {
      return {
        assignmentId: row?.id ?? '',
        from,
        to: (from ?? 'expired') as PlanAssignmentStatus,
        replayed: false,
        skipped: true,
      };
    }
    const previous =
      event === 'resume' || event === 'reinstate'
        ? await this.previousStatus(tx, row?.id, event === 'resume' ? 'cancel' : 'suspend')
        : null;
    const to = nextStatus(from, event, {
      renewal: row?.renewal === 'auto' ? 'auto' : 'manual',
      previous,
      endsAt: row?.ends_at ?? null,
      now,
    });

    let assignmentId: string;
    let periodEndsAt: Date | null;
    let graceEndsAt: Date | null;
    if (row === null) {
      // A creating event (the machine refused every other event from "none").
      const version = await tx.planVersion.findFirst({
        where: { status: 'published', plan: { key: input.planKey ?? 'pro' } },
        select: { id: true, plan: { select: { key: true } } },
      });
      if (!version || version.plan.key === DEFAULT_PLAN_KEY) {
        throw new SubscriptionTransitionError('invalid_transition', null, event);
      }
      periodEndsAt =
        event === 'start_trial'
          ? (input.periodEnd ?? new Date(now.getTime() + SUBSCRIPTION_TRIAL_DAYS * DAY))
          : (input.periodEnd ?? null);
      if (periodEndsAt !== null && periodEndsAt.getTime() <= now.getTime()) {
        throw new SubscriptionTransitionError('period_over', null, event);
      }
      graceEndsAt = null;
      const created = await tx.userPlanAssignment.create({
        data: {
          userId,
          planVersionId: version.id,
          status: to,
          source: event === 'admin_grant' ? 'admin' : sourceOfAssignment(input.source),
          renewal: input.renewal ?? 'manual',
          startsAt: now,
          endsAt: periodEndsAt,
        },
        select: { id: true },
      });
      assignmentId = created.id;
    } else {
      assignmentId = row.id;
      periodEndsAt = row.ends_at;
      graceEndsAt = row.grace_ends_at;
      switch (event) {
        case 'activate':
        case 'renew':
        case 'recover': {
          const end = input.periodEnd === undefined ? undefined : input.periodEnd;
          if (event !== 'activate' && (end === undefined || end === null)) {
            throw new SubscriptionTransitionError('no_period', from, event);
          }
          if (end !== undefined && end !== null) {
            if (end.getTime() <= now.getTime() || (periodEndsAt && end <= periodEndsAt)) {
              throw new SubscriptionTransitionError('period_over', from, event);
            }
            periodEndsAt = end;
          } else if (event === 'activate') {
            periodEndsAt = null; // trial converted to an open-ended plan
          }
          graceEndsAt = null;
          break;
        }
        case 'payment_failed':
        case 'period_ended':
          graceEndsAt = graceCutoff(periodEndsAt!, SUBSCRIPTION_GRACE_DAYS);
          break;
        case 'cancel':
          // Cancel at period end; an open-ended plan has no period, so it ends now.
          if (periodEndsAt === null) periodEndsAt = now;
          break;
        default:
          break;
      }
      await tx.userPlanAssignment.update({
        where: { id: row.id },
        data: { status: to, endsAt: periodEndsAt, graceEndsAt },
      });
    }

    await tx.subscriptionEvent.create({
      data: {
        userId,
        assignmentId,
        event,
        fromStatus: from,
        toStatus: to,
        source: input.source ?? 'system',
        eventKey: input.eventKey ?? null,
        periodEndsAt,
        graceEndsAt,
        occurredAt: now,
      },
    });
    // Audit (SECURITY: state changes audited): ids and states only.
    this.logger.log({
      msg: 'subscription transition',
      assignmentId,
      from: from ?? 'none',
      event,
      to,
      source: input.source ?? 'system',
    });
    return { assignmentId, from, to, replayed: false, skipped: false };
  }

  /**
   * The subscription an event acts on, locked: the given one (it must belong to the user), else
   * the user's live one, else their latest canceled one still in force.
   */
  private async lockTarget(
    tx: DatabaseTransaction,
    userId: string,
    assignmentId: string | undefined,
    event: SubscriptionEvent,
    now: Date,
  ): Promise<LockedRow | null> {
    if (assignmentId !== undefined) {
      const rows = await tx.$queryRaw<LockedRow[]>`
        SELECT id, status, ends_at, grace_ends_at, renewal FROM user_plan_assignments
        WHERE id = ${assignmentId}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
      if (rows.length === 0) {
        throw new SubscriptionTransitionError('no_subscription', null, event);
      }
      return rows[0]!;
    }
    const live = await tx.$queryRaw<LockedRow[]>`
      SELECT id, status, ends_at, grace_ends_at, renewal FROM user_plan_assignments
      WHERE user_id = ${userId}::uuid
        AND (status = ANY(${[...LIVE_PLAN_ASSIGNMENT_STATUSES]}::text[])
             OR (status = 'canceled' AND ends_at > ${now}))
      ORDER BY (status = 'canceled'), starts_at DESC, id DESC
      LIMIT 1
      FOR UPDATE`;
    return live[0] ?? null;
  }

  /** The state before the latest `cancel` / `suspend` of this subscription (from the history). */
  private async previousStatus(
    tx: DatabaseTransaction,
    assignmentId: string | undefined,
    event: 'cancel' | 'suspend',
  ): Promise<PlanAssignmentStatus | null> {
    if (assignmentId === undefined) return null;
    const last = await tx.subscriptionEvent.findFirst({
      where: { assignmentId, event },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      select: { fromStatus: true },
    });
    return (last?.fromStatus ?? null) as PlanAssignmentStatus | null;
  }
}

function sourceOfAssignment(source: SubscriptionEventSource | undefined) {
  return source === 'admin'
    ? 'admin'
    : source === 'future_provider'
      ? 'future_provider'
      : 'default';
}
