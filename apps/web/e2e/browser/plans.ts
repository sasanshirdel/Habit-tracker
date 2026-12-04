import { createRequire } from 'node:module';
import { join } from 'node:path';

/**
 * Browser-suite helper (backlog P9-02, ADR-0075): gives an already registered e2e user the
 * published `pro` plan version by writing a `user_plan_assignments` row straight into the
 * database the API under test uses (`source: admin`), the way a future admin would. For the few
 * journeys that need more than the free limits (10 active habits, 3 active goals), such as the
 * 40-habit performance budget. Test-runner side only: the API has no endpoint for this, and none
 * is added — a client can never choose its own plan.
 *
 * `pg` without a new dependency: the driver the API's Prisma adapter already ships with, resolved
 * from `apps/api` (as in generated-reviews.spec.ts).
 */
function pgClient() {
  const fromApi = createRequire(join(import.meta.dirname, '../../../api/package.json'));
  const adapter = fromApi.resolve('@prisma/adapter-pg');
  const pg = createRequire(adapter)('pg') as {
    Client: new (options: { connectionString: string }) => {
      connect(): Promise<void>;
      query(sql: string, params: unknown[]): Promise<{ rowCount: number | null }>;
      end(): Promise<void>;
    };
  };
  return new pg.Client({ connectionString: process.env.DATABASE_URL! });
}

/** Assigns the published version of `planKey` (default `pro`) to the user with this email. */
export async function assignPlanByEmail(email: string, planKey = 'pro'): Promise<void> {
  const client = pgClient();
  await client.connect();
  try {
    const result = await client.query(
      `INSERT INTO user_plan_assignments (id, user_id, plan_version_id, status, source, starts_at, updated_at)
       SELECT gen_random_uuid(), u.id, v.id, 'active', 'admin', now() - interval '1 minute', now()
         FROM users u, plan_versions v JOIN plans p ON p.id = v.plan_id
        WHERE u.email = $1 AND p.key = $2 AND v.status = 'published'`,
      [email, planKey],
    );
    if (result.rowCount !== 1) {
      throw new Error(`assignPlanByEmail: expected one assignment, made ${result.rowCount}`);
    }
  } finally {
    await client.end();
  }
}
