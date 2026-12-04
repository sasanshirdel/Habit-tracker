import type { PrismaClient } from '../../src/generated/prisma/client.js';

/**
 * Test helper (backlog P9-02, ADR-0075): assigns the published version of a plan (default `pro`)
 * to a user, the way a future admin or provider would (`source: admin`). Tests that need more
 * than the free limits (10 active habits, 3 active goals) call it instead of relying on any
 * client-sent value. Returns the assignment id.
 */
export async function assignPlan(
  db: PrismaClient,
  userId: string,
  planKey = 'pro',
  status: 'active' | 'trial' = 'active',
): Promise<string> {
  const version = await db.planVersion.findFirstOrThrow({
    where: { status: 'published', plan: { key: planKey } },
    select: { id: true },
  });
  const row = await db.userPlanAssignment.create({
    data: {
      userId,
      planVersionId: version.id,
      status,
      source: 'admin',
      startsAt: new Date(Date.now() - 60_000),
      endsAt: status === 'trial' ? new Date(Date.now() + 86_400_000) : null,
    },
    select: { id: true },
  });
  return row.id;
}

/** Ends a user's plan assignments (back to the free default). */
export async function endPlanAssignments(db: PrismaClient, userId: string): Promise<void> {
  await db.userPlanAssignment.updateMany({
    where: { userId, status: { in: ['active', 'trial'] } },
    data: { status: 'expired' },
  });
}
