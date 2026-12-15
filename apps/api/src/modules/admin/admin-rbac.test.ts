import 'reflect-metadata';
import { Controller, Get, Post } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_PERMISSIONS,
  ADMIN_PERMISSION_NAMES,
  AdminBeforeMfa,
  AdminPublic,
  AdminSelfService,
  RequireAdminPermission,
  RequireAdminStepUp,
  adminRouteRequirement,
  type AdminPermissionName,
} from '../../common/auth/index.js';
import { AdminRole } from '../../generated/prisma/enums.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  ADMIN_ROLES,
  ADMIN_ROLE_PERMISSIONS,
  isStepUpFresh,
  managementRefusal,
  permissionsOf,
  roleHasPermission,
  stepUpFreshUntil,
  type AdminRoleName,
} from './admin-rbac.js';
import { adminRouteDeclarationProblems } from './admin-route-declarations.js';

// Unit (backlog P10-04, ADR-0086): the permission catalogue, the role × permission matrix
// (against a hand-written, reviewed copy), the role hierarchy of admin management, step-up
// freshness, and the deny-by-default declaration check.

/**
 * The reviewed matrix: which role holds which permission. `O` owner, `S` super admin, `B` billing,
 * `P` support, `C` content, `A` read-only analyst. Changing the matrix means changing this table.
 */
const EXPECTED: Record<AdminPermissionName, string> = {
  'admins.read': 'OS',
  'admins.invite': 'OS',
  'admins.disable': 'OS',
  'admins.roles.change': 'O',
  'audit.read': 'OS',
  'dashboard.read': 'OSBPCA',
  'users.read': 'OSBP',
  'users.suspend': 'OSP',
  'users.support_access': 'OSP',
  'users.email.read': 'OS',
  'plans.read': 'OSBA',
  'plans.write': 'OSB',
  'subscriptions.read': 'OSBP',
  'subscriptions.adjust': 'OSB',
  'payments.read': 'OSB',
  'payments.refund': 'O',
  'payments.providers.write': 'OS',
  'coupons.read': 'OSBA',
  'coupons.write': 'OSB',
  'ai.read': 'OSA',
  'ai.config.write': 'OS',
  'content.read': 'OSPCA',
  'content.write': 'OSC',
  'content.publish': 'OSC',
  'support.tickets.read': 'OSP',
  'support.tickets.reply': 'OSP',
  'system.read': 'OS',
  'system.flags.write': 'OS',
  'system.maintenance.write': 'OS',
  'system.jobs.write': 'OS',
  'system.security.write': 'O',
  'security.read': 'OS',
};

const LETTER: Record<AdminRoleName, string> = {
  owner: 'O',
  super_admin: 'S',
  billing_admin: 'B',
  support_admin: 'P',
  content_admin: 'C',
  read_only_analyst: 'A',
};

/** Sensitive permissions (PRD §4.5) — need a fresh step-up. */
const EXPECTED_STEP_UP: AdminPermissionName[] = [
  'admins.invite',
  'admins.disable',
  'admins.roles.change',
  'users.suspend',
  'users.support_access',
  'plans.write',
  'subscriptions.adjust',
  'payments.refund',
  'payments.providers.write',
  'coupons.write',
  'ai.config.write',
  'system.flags.write',
  'system.maintenance.write',
  'system.jobs.write',
  'system.security.write',
];

describe('permission catalogue and role matrix', () => {
  it('roles are exactly the stored admin_role enum (PRD §4.3)', () => {
    expect([...ADMIN_ROLES].sort()).toEqual(Object.values(AdminRole).sort());
  });

  it('every role holds exactly the reviewed permissions', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ADMIN_PERMISSION_NAMES].sort());
    for (const role of ADMIN_ROLES) {
      for (const permission of ADMIN_PERMISSION_NAMES) {
        expect({ role, permission, held: roleHasPermission(role, permission) }).toEqual({
          role,
          permission,
          held: EXPECTED[permission].includes(LETTER[role]),
        });
      }
    }
  });

  it('marks exactly the sensitive permissions as step-up and the owner-level ones as owner only', () => {
    const stepUp = ADMIN_PERMISSION_NAMES.filter((p) => ADMIN_PERMISSIONS[p].stepUp);
    expect(stepUp.sort()).toEqual([...EXPECTED_STEP_UP].sort());
    const ownerOnly = ADMIN_PERMISSION_NAMES.filter((p) => ADMIN_PERMISSIONS[p].ownerOnly);
    expect(ownerOnly.sort()).toEqual([
      'admins.roles.change',
      'payments.refund',
      'system.security.write',
    ]);
  });

  it('least privilege: the Owner holds everything, nobody else holds an owner-only permission', () => {
    expect(ADMIN_ROLE_PERMISSIONS.owner.size).toBe(ADMIN_PERMISSION_NAMES.length);
    for (const role of ADMIN_ROLES.filter((r) => r !== 'owner')) {
      expect(roleHasPermission(role, 'admins.roles.change')).toBe(false);
      expect(roleHasPermission(role, 'system.security.write')).toBe(false);
    }
    // The analyst reads aggregates only: no personal data, no audit, no writes.
    for (const p of permissionsOf('read_only_analyst')) {
      expect(p.endsWith('.read')).toBe(true);
      expect(p).not.toBe('users.read');
    }
  });

  it('an unknown role holds nothing (fail closed)', () => {
    expect(roleHasPermission('root', 'admins.read')).toBe(false);
    expect(roleHasPermission(undefined, 'dashboard.read')).toBe(false);
    expect(permissionsOf('root')).toEqual([]);
  });

  it('refuses an unknown permission at declaration time', () => {
    expect(() => RequireAdminPermission('admins.everything' as AdminPermissionName)).toThrow();
  });
});

describe('admin management hierarchy', () => {
  it('never grants owner, not even by an Owner', () => {
    for (const actor of ADMIN_ROLES) {
      expect(managementRefusal(actor, 'owner', 'owner')).toBe('role_escalation');
      expect(managementRefusal(actor, 'read_only_analyst', 'owner')).toBe('role_escalation');
    }
  });

  it('only an Owner may touch an Owner (the last-owner rule then applies)', () => {
    expect(managementRefusal('owner', 'owner', 'super_admin')).toBeNull();
    expect(managementRefusal('owner', 'owner', null)).toBeNull();
    for (const actor of ADMIN_ROLES.filter((r) => r !== 'owner')) {
      expect(managementRefusal(actor, 'owner', 'read_only_analyst')).toBe('role_escalation');
      expect(managementRefusal(actor, 'owner', null)).toBe('role_escalation');
    }
  });

  it('acts only strictly below the actor, for the target and the new role', () => {
    expect(managementRefusal('owner', 'billing_admin', 'super_admin')).toBeNull();
    expect(managementRefusal('super_admin', 'billing_admin', 'support_admin')).toBeNull();
    expect(managementRefusal('super_admin', 'read_only_analyst', null)).toBeNull();
    // Equal rank: not even a peer, not oneself.
    expect(managementRefusal('super_admin', 'super_admin', 'billing_admin')).toBe(
      'role_escalation',
    );
    expect(managementRefusal('super_admin', 'billing_admin', 'super_admin')).toBe(
      'role_escalation',
    );
    expect(managementRefusal('billing_admin', 'support_admin', 'read_only_analyst')).toBe(
      'role_escalation',
    );
    expect(managementRefusal('billing_admin', 'read_only_analyst', 'billing_admin')).toBe(
      'role_escalation',
    );
  });
});

describe('step-up freshness', () => {
  const t0 = new Date('2027-01-10T10:00:00Z');
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const window = 5 * 60_000;

  it('counts from the later of MFA completion and the last step-up', () => {
    expect(stepUpFreshUntil({ mfaVerifiedAt: t0, reauthenticatedAt: null }, window)).toEqual(at(5));
    expect(stepUpFreshUntil({ mfaVerifiedAt: t0, reauthenticatedAt: at(20) }, window)).toEqual(
      at(25),
    );
    expect(stepUpFreshUntil({ mfaVerifiedAt: null, reauthenticatedAt: null }, window)).toBeNull();
  });

  it('expires exactly at the end of the window', () => {
    const s = { mfaVerifiedAt: t0, reauthenticatedAt: null };
    expect(isStepUpFresh(s, window, at(4.99))).toBe(true);
    expect(isStepUpFresh(s, window, at(5))).toBe(false);
    expect(isStepUpFresh({ mfaVerifiedAt: null, reauthenticatedAt: null }, window, t0)).toBe(false);
  });
});

describe('admin permission declarations (deny by default)', () => {
  const reflector = new Reflector();

  @AdminController('rbac-things')
  class Declared {
    @RequireAdminPermission('admins.read') @Get() list(): void {}
    @RequireAdminPermission('dashboard.read') @RequireAdminStepUp() @Get('x') x(): void {}
    @AdminSelfService() @Post('me') me(): void {}
    @AdminBeforeMfa() @Get('pre') pre(): void {}
    @AdminPublic() @Post('open') open(): void {}
  }

  @RequireAdminPermission('content.read')
  @AdminController('rbac-class')
  class ClassLevel {
    @Get() read(): void {}
    @RequireAdminPermission('content.write') @Post() write(): void {}
  }

  @AdminController('rbac-bad')
  class Undeclared {
    @Get() forgot(): void {}
    @AdminPublic() @RequireAdminPermission('admins.read') @Get('odd') odd(): void {}
  }

  @Controller('admin/unmarked')
  class UnderAdminPath {
    @Get() forgot(): void {}
  }

  @Controller('things')
  class Customer {
    @Get() list(): void {}
  }

  const req = (c: new () => object, name: string) =>
    adminRouteRequirement(
      reflector,
      (c.prototype as Record<string, () => void>)[name]!,
      c as unknown as never,
    );

  it('reads the declared permission, step-up from the catalogue or the marker, and overrides', () => {
    expect(req(Declared, 'list')).toEqual({ permission: 'admins.read', stepUp: false });
    expect(req(Declared, 'x')).toEqual({ permission: 'dashboard.read', stepUp: true });
    expect(req(Declared, 'me')).toEqual({ permission: 'self', stepUp: false });
    expect(req(ClassLevel, 'read')).toEqual({ permission: 'content.read', stepUp: false });
    expect(req(ClassLevel, 'write')).toEqual({ permission: 'content.write', stepUp: false });
    expect(req(Undeclared, 'forgot')).toEqual({ permission: null, stepUp: false });
  });

  it('accepts declared controllers and reports undeclared or misplaced declarations', () => {
    expect(adminRouteDeclarationProblems([Declared, ClassLevel, Customer])).toEqual([]);
    expect(adminRouteDeclarationProblems([Undeclared, UnderAdminPath])).toEqual([
      'Undeclared.forgot: admin route declares no permission',
      'Undeclared.odd: permission or step-up on a route below the MFA level',
      'UnderAdminPath.forgot: admin route declares no permission',
    ]);
  });
});
