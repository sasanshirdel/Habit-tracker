import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DiscoveryModule } from '@nestjs/core';
import { ADMIN_AUTHENTICATOR } from '../../common/auth/index.js';
import type { Env } from '../../config/env.js';
import { AiModule } from '../ai/index.js';
import { BillingModule } from '../billing/index.js';
import { ContentModule } from '../content/index.js';
import { LOGIN_THROTTLE_STORE, LoginThrottle, type LoginThrottleStore } from '../identity/index.js';
import { AdminAiController } from './admin-ai.controller.js';
import { AdminAiService } from './admin-ai.service.js';
import { AdminContentController } from './admin-content.controller.js';
import { AdminContentService } from './admin-content.service.js';
import { AdminSecurityController } from './admin-security.controller.js';
import { AdminSecurityService } from './admin-security.service.js';
import { AdminSupportController } from './admin-support.controller.js';
import { AdminSupportService } from './admin-support.service.js';
import { AdminBillingOpsController } from './admin-billing-ops.controller.js';
import { AdminBillingOpsService } from './admin-billing-ops.service.js';
import { AdminBillingController } from './admin-billing.controller.js';
import { AdminBillingService } from './admin-billing.service.js';
import { AdminRefundsController } from './admin-refunds.controller.js';
import { AdminRefundsService } from './admin-refunds.service.js';
import { AdminAuditController } from './admin-audit.controller.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminDashboardController } from './admin-dashboard.controller.js';
import { AdminDashboardService } from './admin-dashboard.service.js';
import { AdminSystemController } from './admin-system.controller.js';
import { AdminUsersController } from './admin-users.controller.js';
import { AdminUsersService } from './admin-users.service.js';
import { AdminJobsService } from './admin-jobs.service.js';
import { AdminSystemService } from './admin-system.service.js';
import { AdminAuthController } from './admin-auth.controller.js';
import { AdminEnrolmentController } from './admin-enrolment.controller.js';
import { AdminEnrolmentService } from './admin-enrolment.service.js';
import { ADMIN_LOGIN_THROTTLE, AdminAuthService } from './admin-auth.service.js';
import { AdminRequestAuthenticator } from './admin-authenticator.js';
import { AdminManagementController } from './admin-management.controller.js';
import { AdminManagementService } from './admin-management.service.js';
import { AdminMfaController } from './admin-mfa.controller.js';
import { AdminRouteDeclarationCheck } from './admin-route-declarations.js';
import { ADMIN_MFA_THROTTLE, AdminMfaService } from './admin-mfa.service.js';
import { AdminPasskeyService } from './admin-passkey.service.js';
import { adminSessionPolicyFrom } from './admin-session.policy.js';
import { ADMIN_SESSION_POLICY, AdminSessionService } from './admin-session.service.js';

/**
 * Administrative identity module (backlog P10-01, ADR-0005, ADR-0083): admin identities and
 * sessions (their own tables), admin sign-in / session read / sign-out under `/api/v1/admin/auth`,
 * admin MFA under `/api/v1/admin/mfa` (P10-03, ADR-0084: TOTP + recovery codes), single-use
 * enrolment of a pending identity under `/api/v1/admin/enrolment` (P10-02, ADR-0085),
 * role-based permissions, step-up and admin management under `/api/v1/admin/admins` (P10-04,
 * ADR-0086; the start-up check refuses an admin route without a permission declaration), the
 * admin audit log and its viewer under `/api/v1/admin/audit-events` (P10-05, ADR-0087), the
 * aggregate-only owner dashboard metrics under `/api/v1/admin/dashboard` (P10-06, ADR-0090), module
 * switches and maintenance mode under `/api/v1/admin/system` (P10-12, ADR-0091), billing
 * administration under `/api/v1/admin/billing` (P10-08 part 1, ADR-0092; uses the billing module's
 * lifecycle service and payment registry), user management under `/api/v1/admin/users` (P10-07
 * part 1, ADR-0094; uses the identity module's `SessionService` to revoke sessions), the AI
 * management console under `/api/v1/admin/ai` (P10-09 part 1, ADR-0096; uses the AI module's
 * gateway settings, config and prompt service), help content administration under
 * `/api/v1/admin/content` (P10-10 part 1, ADR-0097; uses the content module's cache invalidation),
 * support ticket administration under `/api/v1/admin/support` (P10-11 part 1, ADR-0098; uses the
 * support module's status rules), and the
 * {@link ADMIN_AUTHENTICATOR} the global `AuthGuard` calls for every admin route.
 *
 * `@Global()` only so the identity module's `AuthGuard` can inject {@link ADMIN_AUTHENTICATOR} (a
 * platform token) without importing this module; nothing else is exported. Uses the identity
 * module's `PasswordHasher` (one Argon2id concurrency limit per process) and login-throttle store
 * (with the `admin-email` namespace). Tests replace `LOGIN_THROTTLE_STORE` like for customers.
 */
@Global()
@Module({
  imports: [DiscoveryModule, BillingModule, AiModule, ContentModule],
  controllers: [
    AdminAuthController,
    AdminMfaController,
    AdminEnrolmentController,
    AdminManagementController,
    AdminAuditController,
    AdminDashboardController,
    AdminSystemController,
    AdminBillingController,
    AdminBillingOpsController,
    AdminRefundsController,
    AdminUsersController,
    AdminAiController,
    AdminContentController,
    AdminSupportController,
    AdminSecurityController,
  ],
  providers: [
    {
      provide: ADMIN_SESSION_POLICY,
      useFactory: (config: ConfigService<Env, true>) =>
        adminSessionPolicyFrom({
          ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: config.get('ADMIN_SESSION_IDLE_TIMEOUT_MINUTES', {
            infer: true,
          }),
          ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: config.get(
            'ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES',
            { infer: true },
          ),
        }),
      inject: [ConfigService],
    },
    {
      provide: ADMIN_LOGIN_THROTTLE,
      useFactory: (store: LoginThrottleStore) => new LoginThrottle(store, 'admin-email'),
      inject: [LOGIN_THROTTLE_STORE],
    },
    {
      provide: ADMIN_MFA_THROTTLE,
      useFactory: (store: LoginThrottleStore) => new LoginThrottle(store, 'admin-mfa'),
      inject: [LOGIN_THROTTLE_STORE],
    },
    AdminAuditService,
    AdminDashboardService,
    AdminSystemService,
    AdminJobsService,
    AdminBillingService,
    AdminBillingOpsService,
    AdminRefundsService,
    AdminUsersService,
    AdminAiService,
    AdminContentService,
    AdminSupportService,
    AdminSecurityService,
    AdminSessionService,
    AdminAuthService,
    AdminPasskeyService,
    AdminMfaService,
    AdminEnrolmentService,
    AdminManagementService,
    AdminRouteDeclarationCheck,
    AdminRequestAuthenticator,
    { provide: ADMIN_AUTHENTICATOR, useExisting: AdminRequestAuthenticator },
  ],
  exports: [ADMIN_AUTHENTICATOR],
})
export class AdminModule {}
