# @habit/admin — admin console

Separate Next.js app on its own origin for the administrative identity (P10-06, ADR-0089; identity
and API: ADR-0083 … ADR-0088). Sign-in with MFA (passkey, authenticator code, recovery code),
token enrolment, a step-up prompt for sensitive actions, permission-gated navigation, admin
management and the audit log viewer. Dashboard metrics are part 2 of P10-06.

```bash
# API with the admin origin allowed (root .env): ADMIN_CORS_ORIGINS=http://localhost:3100,
# ADMIN_MFA_ENCRYPTION_KEY=…, optionally ADMIN_WEBAUTHN_RP_ID=localhost for passkeys.
pnpm --filter @habit/admin dev        # http://localhost:3100 → /en or /fa
pnpm --filter @habit/admin test       # unit + component tests
pnpm --filter @habit/admin build && pnpm --filter @habit/admin test:e2e   # route tests (next start)
```

`NEXT_PUBLIC_ADMIN_API_BASE_URL` (public, no secret) points the console at the admin API, which must
be same-site with the console (the admin session cookie is `SameSite=Strict`). The first Owner comes
from the operator CLI (`docs/SECURITY.md` §2); open the printed token as
`http://localhost:3100/en/enrol#token=<token>`.
