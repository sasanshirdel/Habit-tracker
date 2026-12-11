import { Injectable, type OnModuleInit, type Type } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { adminRouteAccess, adminRouteRequirement } from '../../common/auth/index.js';

/**
 * Deny-by-default check of the admin permission declarations (backlog P10-04, ADR-0086), run on
 * every application start (and so in every test that boots the app): each admin route at the
 * `mfa` level must declare a permission (`@RequireAdminPermission()`) or `@AdminSelfService()`,
 * and a route below that level (`@AdminPublic()`, `@AdminBeforeMfa()`) must declare neither (it
 * would never be enforced there). A violation stops the start with the offending routes listed.
 * The admin authenticator refuses an undeclared route at request time as well.
 */
export function adminRouteDeclarationProblems(controllers: readonly Type<unknown>[]): string[] {
  const reflector = new Reflector();
  const scanner = new MetadataScanner();
  const problems: string[] = [];
  for (const controller of controllers) {
    const prototype = controller.prototype as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name] as (...args: never[]) => unknown;
      if (Reflect.getMetadata(PATH_METADATA, handler) === undefined) continue;
      const access = adminRouteAccess(reflector, handler, controller);
      if (access === null) continue;
      const { permission, stepUp } = adminRouteRequirement(reflector, handler, controller);
      const route = `${controller.name}.${name}`;
      if (access === 'mfa' && permission === null) {
        problems.push(`${route}: admin route declares no permission`);
      } else if (access !== 'mfa' && (permission !== null || stepUp)) {
        problems.push(`${route}: permission or step-up on a route below the MFA level`);
      }
    }
  }
  return problems;
}

@Injectable()
export class AdminRouteDeclarationCheck implements OnModuleInit {
  constructor(private readonly discovery: DiscoveryService) {}

  onModuleInit(): void {
    const controllers = this.discovery
      .getControllers()
      .map((wrapper) => wrapper.metatype)
      .filter((metatype): metatype is Type<unknown> => typeof metatype === 'function');
    const problems = adminRouteDeclarationProblems(controllers);
    if (problems.length > 0) {
      throw new Error(
        `Admin routes without a valid permission declaration:\n${problems.join('\n')}`,
      );
    }
  }
}
