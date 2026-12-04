import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';

/**
 * The billing section (`billing`) of the user's data export (P9-01, ADR-0074, ADR-0025): every
 * plan assignment of the user with the plan key and version it pointed at, and (P9-03, ADR-0076)
 * the subscription lifecycle history (the internal idempotency key is not exported). The plan catalog is
 * system data and not exported. Account deletion needs nothing here: the table cascades from
 * `users`.
 */
@Injectable()
export class BillingDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'billing';
  readonly tables = {
    user_plan_assignments: 'included',
    subscription_events: 'included',
  } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const rows = await db.userPlanAssignment.findMany({
      where: { userId },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      include: { planVersion: { include: { plan: { select: { key: true } } } } },
    });
    const events = await db.subscriptionEvent.findMany({
      where: { userId },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });
    return {
      planAssignments: rows.map((r) => ({
        id: r.id,
        plan: r.planVersion.plan.key,
        planVersion: r.planVersion.version,
        status: r.status,
        source: r.source,
        renewal: r.renewal,
        startsAt: r.startsAt.toISOString(),
        endsAt: r.endsAt?.toISOString() ?? null,
        graceEndsAt: r.graceEndsAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
      subscriptionEvents: events.map((e) => ({
        id: e.id,
        assignmentId: e.assignmentId,
        event: e.event,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        source: e.source,
        periodEndsAt: e.periodEndsAt?.toISOString() ?? null,
        graceEndsAt: e.graceEndsAt?.toISOString() ?? null,
        occurredAt: e.occurredAt.toISOString(),
      })),
    };
  }
}
