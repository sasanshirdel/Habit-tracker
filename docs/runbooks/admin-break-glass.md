# Runbook: Owner bootstrap and break-glass recovery

Backlog P10-02, SECURITY.md §2, ADR-0085. Applies to every environment. There is **no** default,
seeded or environment-provided admin credential, and no web route that creates an admin or resets
an admin's factors. Everything below needs shell access to a server of the environment and its
`DATABASE_URL` (secret store). Owner questions on this procedure: ROADMAP decision #75.

## 1. First Owner (bootstrap)

```bash
pnpm --filter @habit/api build          # once per deployment (the CLI runs from dist/)
pnpm --filter @habit/api admin:bootstrap-owner --email owner-admin@example.com [--ttl-minutes 30]
```

- Use a **dedicated admin address**, not the Owner's customer address.
- Run it in an interactive terminal. The single-use enrolment token is printed **once**; never
  paste it into tickets, chat, email or logs. It expires after `--ttl-minutes` (5–30, default 30).
- The command refuses when any Owner exists (`pending`, `active` or `disabled`); every attempt —
  created or refused — is written to `admin_audit_events` (`admin.owner.bootstrap`) with the OS
  user and host.
- The Owner enrols with the token before it expires (admin app P10-06; until then the API):
  1. `POST /api/v1/admin/enrolment/start` `{ "token": "…", "password": "…" }` → a TOTP secret and
     `otpauth://` URI: add it to an authenticator app.
  2. `POST /api/v1/admin/enrolment/complete` `{ "token": "…", "code": "123456" }` → 10 recovery
     codes, shown once: store them offline (password manager / printed in a safe).
  3. Sign in normally (`POST /api/v1/admin/auth/login`, then `POST /api/v1/admin/mfa/verify`).
- **Token expired before enrolment finished:** run the same command with `--reissue` (same
  address). It works only while the Owner is still `pending` with no password, no factor and no
  live token; audited as `admin.owner.enrolment_reissued`.

## 2. Owner lost their authenticator (break-glass, step 1)

Sign in with the password and **one recovery code** (`POST /api/v1/admin/mfa/verify`,
`{ "method": "recovery_code", "code": "…" }`). Each code works once. Afterwards regenerate the
codes (`POST /api/v1/admin/mfa/recovery-codes`) and, when another factor kind exists (passkeys),
enrol a new factor. With only TOTP today, the lost TOTP factor cannot be replaced from a session
(last-factor rule, ADR-0084): continue with section 3 if the authenticator is gone for good.

## 3. Owner lost password, authenticator and recovery codes (break-glass, step 2)

Only an operator with **database-level access** to the environment may do this, ideally two people
(one runs, one reviews), with an incident ticket opened first. It resets the Owner to `pending` and
re-routes it through the normal single-use enrolment — it never sets a password or factor.

1. Confirm the identity of the person asking out of band (not by email alone).
2. In `psql` against the environment's database, in **one transaction** (replace the address,
   the operator name and the ticket id):

   ```sql
   BEGIN;
   -- The Owner being reset (exactly one row expected).
   SELECT id, email, status FROM admin_identities WHERE role = 'owner' FOR UPDATE;
   DELETE FROM admin_sessions       WHERE admin_identity_id = (SELECT id FROM admin_identities WHERE role = 'owner');
   DELETE FROM admin_mfa_factors    WHERE admin_identity_id = (SELECT id FROM admin_identities WHERE role = 'owner');
   DELETE FROM admin_recovery_codes WHERE admin_identity_id = (SELECT id FROM admin_identities WHERE role = 'owner');
   DELETE FROM admin_enrolment_tokens WHERE admin_identity_id = (SELECT id FROM admin_identities WHERE role = 'owner');
   UPDATE admin_identities SET status = 'pending', password_hash = NULL, updated_at = now()
     WHERE role = 'owner';
   INSERT INTO admin_audit_events (id, action, outcome, actor_type, actor_label, target_admin_id, host, details)
     SELECT gen_random_uuid(), 'admin.owner.break_glass_reset', 'success', 'operator',
            '<operator name>', id, '<db host>', '{"ticket": "<ticket id>"}'::jsonb
     FROM admin_identities WHERE role = 'owner';
   COMMIT;
   ```

3. Issue a new enrolment token: `pnpm --filter @habit/api admin:bootstrap-owner --email <owner
address> --reissue`, and hand it over as in section 1.
4. Record in the ticket: who asked, who verified, who ran it, the audit row ids.

Never insert a password hash, factor or session by hand, never disable the audit trigger, and
never do any of this through the web UI. If the database key `ADMIN_MFA_ENCRYPTION_KEY` was lost,
every TOTP factor is unusable: recover each admin with section 3 after provisioning a new key.
