# Runbook: admin audit log

Operator notes for `admin_audit_events` (backlog P10-05, ADR-0087). The log is append-only: a
database trigger refuses `UPDATE`, `DELETE` and `TRUNCATE`, and a second trigger chains every new
row with SHA-256 (`prev_hash`, `hash`). Admins read it through `GET /api/v1/admin/audit-events`
(permission `audit.read`: Owner and Super Admin).

## Database grants (deployment, P12-06)

Local and CI databases use one superuser, so the migration cannot restrict the application role.
In staging / production, with a _migration_ role that owns the schema and a _runtime_ role for the
API and worker (SECURITY.md §8), run once after `prisma migrate deploy` as the migration role:

```sql
REVOKE ALL ON TABLE admin_audit_events FROM habit_runtime;
GRANT SELECT, INSERT ON TABLE admin_audit_events TO habit_runtime;
GRANT USAGE ON SEQUENCE admin_audit_events_seq_seq TO habit_runtime;
REVOKE EXECUTE ON FUNCTION admin_audit_events_chain_break() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_audit_events_chain_break() TO habit_runtime;
```

(`habit_runtime` stands for the runtime role's real name.) The trigger functions run with the
inserting role's rights and need nothing more. With these grants even a compromised API cannot
change or delete a record; the trigger remains the second guard. Re-run the `GRANT` after a
migration that re-creates the table (none planned).

## Verify the hash chain

```sql
SELECT admin_audit_events_chain_break();
```

`NULL` means every chained record verifies. A number is the `seq` of the first record whose
`prev_hash` does not match its predecessor or whose `hash` does not match its content: treat it as
a security incident (someone with database-owner rights edited, removed or inserted records
behind the triggers). Records written before P10-05 have no hash and are not checked.

The same check runs on demand from the admin console (Security monitoring → "Verify now",
`GET /api/v1/admin/security/audit-chain`, `security.read`, P10-13 / ADR-0099): read-only, the
request itself is audited (`admin.security.viewed`), and it shows the head `seq` and hash to copy
elsewhere.

Recommended (owner decision #77): copy the newest `hash` and `seq` daily to a store the database
owner cannot change (e.g. the deployment's log sink); a later chain that does not contain that
hash at that `seq` proves the tail was rewritten.

## Retention

**Interim policy: keep every record indefinitely.** There is no purge job. Deleting old records
requires lifting the append-only trigger, so it can only be done by a reviewed migration (or a
documented, audited break-glass by the migration role) once the owner sets a period (decision
#77). Such a purge must remove the oldest records only, and record the new chain start (the first
remaining row's `prev_hash`) in the runbook entry of that purge.

## What a record holds

Action, outcome, actor (admin id + session id, operator label + host, `anonymous` or `system`),
target (`target_type` / `target_id`; admins also in `target_admin_id`), request id, client
**network prefix** only (IPv4 /24, IPv6 /48), user agent clipped to 256 characters, redacted
`details` / `before` / `after`, time. Never a password, token, TOTP secret or code, recovery code,
cookie or full client address — the redaction guard replaces secret-looking keys and values with
`[REDACTED]`. No customer data: the table is system data, not exported, untouched by account
deletion.
