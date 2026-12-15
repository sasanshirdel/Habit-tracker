import 'reflect-metadata';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModulesContainer } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import {
  ADMIN_PERMISSIONS,
  ADMIN_PERMISSION_NAMES,
  isAdminPermissionName,
  type AdminPermissionName,
} from '../src/common/auth/index.js';
import { ADMIN_ROLES, roleHasPermission } from '../src/modules/admin/admin-rbac.js';
import {
  ADMIN_ALSO_NEEDS,
  ADMIN_BELOW_MFA_ROUTES,
  ADMIN_SELF_SERVICE_ROUTES,
  ADMIN_WRITES_WITHOUT_STEP_UP,
  IDOR_COVERAGE,
  PERMISSIONS_WITHOUT_ROUTE,
  PUBLIC_CUSTOMER_ROUTES,
  RATE_LIMIT_EXEMPT_ROUTES,
} from './support/authz-review.data.js';
import { isMutating, routeInventory, type InventoryRoute } from './support/route-inventory.js';

// Backlog P10-13 part 2: the endpoint-by-endpoint authorization review, as a test. It enumerates
// every route the app registers (customer and admin) from Nest's routing metadata — no network, no
// database — and checks each against the reviewed decisions in `support/authz-review.data.ts`.
// It also renders the route table of `docs/security/authz-routes.generated.md` and fails when the
// committed table differs, so the report cannot drift from the code. After a reviewed change:
//   UPDATE_AUTHZ_REVIEW=1 pnpm --filter @habit/api exec vitest run test/authz-review.e2e.test.ts
// The behavioural side (401 / 403 / step-up / cross-account 404 on the real app) is
// `authz-review.int.test.ts`; route-guards.e2e.test.ts keeps the older per-concern pins.

const here = dirname(fileURLToPath(import.meta.url));
const REPORT = resolve(here, '../../../docs/security/authz-routes.generated.md');
const TEST_DIR = here;

const HOW_TO_FIX =
  'Review the route, then list it with its reason in apps/api/test/support/authz-review.data.ts ' +
  '(and regenerate docs/security/authz-routes.generated.md, see the header of this file).';

/** `{ route: problem }` lines, so a failure names every offending route at once. */
function problems(lines: string[]): string {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n→ ${HOW_TO_FIX}`;
}

const sorted = (o: Record<string, unknown>) => Object.keys(o).sort();

describe('authorization review (every registered route)', () => {
  let moduleRef: TestingModule;
  let routes: InventoryRoute[];
  let customer: InventoryRoute[];
  let admin: InventoryRoute[];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    routes = routeInventory(moduleRef.get(ModulesContainer));
    customer = routes.filter((r) => r.admin === null);
    admin = routes.filter((r) => r.admin !== null);
  }, 60_000);

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('enumerates the whole app (sanity check of the inventory)', () => {
    expect(routes.length).toBeGreaterThan(250);
    expect(routes.every((r) => r.method !== '?' && r.method !== 'ALL')).toBe(true);
    expect(new Set(routes.map((r) => r.key)).size).toBe(routes.length);
    expect(customer.map((r) => r.key)).toContain('GET /habits/:habitId');
    expect(admin.map((r) => r.key)).toContain('POST /admin/billing/payments/:paymentId/refunds');
  });

  describe('customer and platform routes', () => {
    it('need a customer session unless on the reviewed public list', () => {
      const unexpected = customer
        .filter((r) => r.policy !== 'required' && !(r.key in PUBLIC_CUSTOMER_ROUTES))
        .map((r) => `${r.key}: reachable without a session (policy ${r.policy})`);
      const stale = sorted(PUBLIC_CUSTOMER_ROUTES)
        .filter((key) => !customer.some((r) => r.key === key && r.policy !== 'required'))
        .map((key) => `${key}: listed as public but not a registered public route`);
      expect(problems([...unexpected, ...stale])).toBe('');
    });

    it('a public route that changes state is rate limited by a strict class or carries a credential', () => {
      const weak = customer
        .filter((r) => r.policy !== 'required' && isMutating(r.method))
        .filter((r) => {
          const credential = PUBLIC_CUSTOMER_ROUTES[r.key]?.credential;
          const strictClass = r.rateLimits.some((c) => c !== 'default');
          const carries = credential === 'signature' || credential === 'own-session';
          return !strictClass && !carries;
        })
        .map((r) => `${r.key}: public write with only the default rate limit and no credential`);
      expect(problems(weak)).toBe('');
    });

    it('only infrastructure probes skip rate limiting', () => {
      const skipped = routes.filter((r) => r.rateLimits.length === 0).map((r) => r.key);
      expect(skipped.sort()).toEqual(sorted(RATE_LIMIT_EXEMPT_ROUTES));
    });

    it('declare no admin permission or step-up (it would never be enforced)', () => {
      expect(
        customer
          .filter((r) => r.declaredPermission !== undefined || r.requirement.stepUp)
          .map((r) => r.key),
      ).toEqual([]);
    });

    it('every route with a resource id has its cross-account (IDOR) coverage named', () => {
      const withParams = customer.filter((r) => r.params.length > 0);
      const missing = withParams
        .filter((r) => !(r.key in IDOR_COVERAGE))
        .map((r) => `${r.key}: route with a path parameter has no IDOR coverage entry`);
      const stale = sorted(IDOR_COVERAGE)
        .filter((key) => !withParams.some((r) => r.key === key))
        .map((key) => `${key}: IDOR entry for a route that is not registered`);
      const badFiles: string[] = [];
      for (const r of withParams) {
        const coverage = IDOR_COVERAGE[r.key];
        if (coverage?.kind !== 'test') continue;
        const file = resolve(TEST_DIR, coverage.file);
        const stem = r.path.slice(0, r.path.indexOf('/:') + 1);
        if (!existsSync(file)) badFiles.push(`${r.key}: ${coverage.file} does not exist`);
        else if (!readFileSync(file, 'utf8').includes(stem))
          badFiles.push(`${r.key}: ${coverage.file} never calls ${stem}…`);
      }
      expect(problems([...missing, ...stale, ...badFiles])).toBe('');
    });
  });

  describe('admin routes', () => {
    it('all live under /admin, and no customer route does', () => {
      const misplaced = routes
        .filter((r) => (r.admin !== null) !== /^\/admin(\/|$)/.test(r.path))
        .map((r) => r.key);
      expect(misplaced).toEqual([]);
      // The admin domain never reuses the customer session policy.
      expect(admin.filter((r) => r.policy !== 'required').map((r) => r.key)).toEqual([]);
    });

    it('below the MFA level only on the reviewed list', () => {
      const below = admin.filter((r) => r.admin !== 'mfa').map((r) => r.key);
      expect(problems(below.filter((k) => !(k in ADMIN_BELOW_MFA_ROUTES)))).toBe('');
      expect(below.sort()).toEqual(sorted(ADMIN_BELOW_MFA_ROUTES));
      // Nothing to enforce there, so nothing may be declared (the start-up check agrees).
      expect(
        admin
          .filter((r) => r.admin !== 'mfa')
          .filter((r) => r.declaredPermission !== undefined || r.requirement.stepUp)
          .map((r) => r.key),
      ).toEqual([]);
    });

    it('every MFA-level route declares a permission that exists in the catalogue', () => {
      const bad = admin
        .filter((r) => r.admin === 'mfa')
        .filter(
          (r) => r.declaredPermission !== 'self' && !isAdminPermissionName(r.declaredPermission),
        )
        .map(
          (r) => `${r.key}: declares ${JSON.stringify(r.declaredPermission)}, not in the catalogue`,
        );
      expect(problems(bad)).toBe('');
    });

    it('self-service (any role) only on the reviewed list', () => {
      const self = admin.filter((r) => r.requirement.permission === 'self').map((r) => r.key);
      expect(self.sort()).toEqual(sorted(ADMIN_SELF_SERVICE_ROUTES));
    });

    it('a step-up permission is enforced as step-up on every route that declares it', () => {
      const bad = admin
        .filter((r) => r.requirement.permission !== null && r.requirement.permission !== 'self')
        .filter((r) => ADMIN_PERMISSIONS[r.requirement.permission as AdminPermissionName].stepUp)
        .filter((r) => !r.requirement.stepUp)
        .map((r) => r.key);
      expect(bad).toEqual([]);
    });

    it('every admin write needs a fresh step-up unless reviewed otherwise', () => {
      const writes = admin.filter((r) => r.admin === 'mfa' && isMutating(r.method));
      const noStepUp = writes.filter((r) => !r.requirement.stepUp).map((r) => r.key);
      expect(
        problems(
          noStepUp
            .filter((k) => !(k in ADMIN_WRITES_WITHOUT_STEP_UP))
            .map((k) => `${k}: admin write without step-up`),
        ),
      ).toBe('');
      expect(noStepUp.sort()).toEqual(sorted(ADMIN_WRITES_WITHOUT_STEP_UP));
    });

    it('every catalogue permission is declared by a route, or listed with a reason', () => {
      const declared = new Set(admin.map((r) => r.requirement.permission));
      const unused = ADMIN_PERMISSION_NAMES.filter((p) => !declared.has(p));
      expect(unused.sort()).toEqual(sorted(PERMISSIONS_WITHOUT_ROUTE));
      for (const [route, permission] of Object.entries(ADMIN_ALSO_NEEDS)) {
        expect(admin.map((r) => r.key)).toContain(route);
        expect(isAdminPermissionName(permission)).toBe(true);
      }
    });
  });

  it('the committed route table equals the generated one (docs/security/authz-routes.generated.md)', () => {
    const generated = renderReport(routes);
    if (process.env.UPDATE_AUTHZ_REVIEW === '1') {
      mkdirSync(dirname(REPORT), { recursive: true });
      writeFileSync(REPORT, generated);
    }
    const committed = existsSync(REPORT) ? readFileSync(REPORT, 'utf8') : '';
    expect(
      committed === generated
        ? ''
        : 'docs/security/authz-routes.generated.md is out of date: run ' +
            'UPDATE_AUTHZ_REVIEW=1 pnpm --filter @habit/api exec vitest run test/authz-review.e2e.test.ts',
    ).toBe('');
  });
});

const ROLE_SHORT: Record<(typeof ADMIN_ROLES)[number], string> = {
  owner: 'O',
  super_admin: 'SA',
  billing_admin: 'B',
  support_admin: 'S',
  content_admin: 'C',
  read_only_analyst: 'RO',
};

const cell = (text: string) => text.replace(/\|/g, '\\|');

/** The route table of the review report (plain markdown, not reformatted by prettier). */
function renderReport(routes: InventoryRoute[]): string {
  const lines: string[] = [
    '<!-- Generated by apps/api/test/authz-review.e2e.test.ts — do not edit by hand. -->',
    '',
    '# Authorization review — route table (generated)',
    '',
    'Every route the API registers, as enforced by its guards (read from Nest metadata). The',
    'review, its findings and the legend are in [authz-review.md](authz-review.md).',
    '',
    `Routes: ${routes.length} (customer / platform ${routes.filter((r) => !r.admin).length}, admin ${routes.filter((r) => r.admin).length}).`,
    '',
    '## Customer and platform routes (`/api/v1`)',
    '',
    '| Route | Session | Rate-limit classes | Reviewed exception / cross-account coverage |',
    '| --- | --- | --- | --- |',
  ];
  for (const r of routes.filter((x) => x.admin === null)) {
    const pub = PUBLIC_CUSTOMER_ROUTES[r.key];
    const idor = IDOR_COVERAGE[r.key];
    const notes: string[] = [];
    if (pub) notes.push(`public (${pub.credential}): ${pub.reason}`);
    if (idor?.kind === 'probed') notes.push('IDOR: probed by authz-review.int.test.ts');
    if (idor?.kind === 'test') notes.push(`IDOR: ${idor.file}`);
    if (idor?.kind === 'not-owned') notes.push(`no owned resource: ${idor.reason}`);
    lines.push(
      `| \`${r.key}\` | ${r.policy} | ${r.rateLimits.join(', ') || 'none (probe)'} | ${cell(notes.join('; '))} |`,
    );
  }
  lines.push(
    '',
    '## Admin routes (`/api/v1/admin`)',
    '',
    'Roles: O Owner, SA Super Admin, B Billing, S Support, C Content, RO Read-Only Analyst.',
    '',
    '| Route | Level | Permission | Step-up | Roles allowed | Reviewed exception |',
    '| --- | --- | --- | --- | --- | --- |',
  );
  for (const r of routes.filter((x) => x.admin !== null)) {
    const { permission, stepUp } = r.requirement;
    const also = ADMIN_ALSO_NEEDS[r.key] as AdminPermissionName | undefined;
    const roles =
      r.admin !== 'mfa'
        ? '—'
        : permission === 'self'
          ? 'any (own account)'
          : ADMIN_ROLES.filter(
              (role) =>
                permission !== null &&
                roleHasPermission(role, permission) &&
                (!also || roleHasPermission(role, also)),
            )
              .map((role) => ROLE_SHORT[role])
              .join(', ') || 'none';
    const note =
      ADMIN_BELOW_MFA_ROUTES[r.key] ??
      ADMIN_SELF_SERVICE_ROUTES[r.key] ??
      ADMIN_WRITES_WITHOUT_STEP_UP[r.key] ??
      (also ? `service also checks \`${also}\`` : '');
    lines.push(
      `| \`${r.key}\` | ${r.admin} | ${permission ? `\`${permission}\`` : '—'}${also ? ` + \`${also}\`` : ''} | ${stepUp ? 'yes' : 'no'} | ${roles} | ${cell(note)} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
