import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ADMIN_AUTHENTICATOR } from '../../common/auth/index.js';
import type { Env } from '../../config/env.js';
import { LOGIN_THROTTLE_STORE, LoginThrottle, type LoginThrottleStore } from '../identity/index.js';
import { AdminAuthController } from './admin-auth.controller.js';
import { ADMIN_LOGIN_THROTTLE, AdminAuthService } from './admin-auth.service.js';
import { AdminRequestAuthenticator } from './admin-authenticator.js';
import { adminSessionPolicyFrom } from './admin-session.policy.js';
import { ADMIN_SESSION_POLICY, AdminSessionService } from './admin-session.service.js';

/**
 * Administrative identity module (backlog P10-01, ADR-0005, ADR-0083): admin identities and
 * sessions (their own tables), admin sign-in / session read / sign-out under `/api/v1/admin/auth`,
 * and the {@link ADMIN_AUTHENTICATOR} the global `AuthGuard` calls for every admin route.
 *
 * `@Global()` only so the identity module's `AuthGuard` can inject {@link ADMIN_AUTHENTICATOR} (a
 * platform token) without importing this module; nothing else is exported. Uses the identity
 * module's `PasswordHasher` (one Argon2id concurrency limit per process) and login-throttle store
 * (with the `admin-email` namespace). Tests replace `LOGIN_THROTTLE_STORE` like for customers.
 */
@Global()
@Module({
  controllers: [AdminAuthController],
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
    AdminSessionService,
    AdminAuthService,
    AdminRequestAuthenticator,
    { provide: ADMIN_AUTHENTICATOR, useExisting: AdminRequestAuthenticator },
  ],
  exports: [ADMIN_AUTHENTICATOR],
})
export class AdminModule {}
