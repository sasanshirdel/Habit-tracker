/**
 * `pnpm --filter @habit/api admin:bootstrap-owner --email <owner-admin-email>` (after `pnpm
 * --filter @habit/api build`): creates the first Owner (backlog P10-02, SECURITY.md §2,
 * ADR-0085). An operator tool for a shell on the server — never exposed over HTTP.
 *
 *   admin:bootstrap-owner --email <address> [--ttl-minutes <5-30>]   create the pending Owner
 *   admin:bootstrap-owner --email <address> --reissue [--ttl-minutes]  new token for a pending
 *                                                                       Owner that never enrolled
 *
 * Refuses when any Owner exists. Never accepts, generates or prints a password: it prints a
 * single-use enrolment token once, to this terminal only (not logged, not stored in plaintext);
 * the Owner sets the password and enrols TOTP with it. Every attempt is audited in
 * `admin_audit_events`. Reads `DATABASE_URL` from the environment and never prints it.
 */
import { hostname, userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { emailAddressSchema } from '@habit/shared-validation';
import { PrismaClient } from '../../generated/prisma/client.js';
import {
  ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES,
  ENROLMENT_TOKEN_TTL_MAX_MINUTES,
  ENROLMENT_TOKEN_TTL_MIN_MINUTES,
} from './enrolment-token.js';
import {
  bootstrapOwner,
  reissueOwnerEnrolment,
  type BootstrapRefusal,
  type BootstrapResult,
  type OperatorContext,
} from './owner-bootstrap.js';

export type BootstrapCommand =
  { command: 'bootstrap' | 'reissue'; email: string; ttlMinutes: number } | { command: 'help' };

export class BootstrapCliUsageError extends Error {}

/** Parses the CLI arguments (pure; unit-tested). */
export function parseBootstrapCommand(argv: readonly string[]): BootstrapCommand {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  let email: string | undefined;
  let ttl: string | undefined;
  let reissue = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') return { command: 'help' };
    if (arg === '--reissue') {
      reissue = true;
      continue;
    }
    if (/^--(password|pass|pw|secret|token)(=|$)/.test(arg)) {
      throw new BootstrapCliUsageError(
        'This command never takes a password or token: the Owner chooses the password during enrolment.',
      );
    }
    if (arg === '--email' || arg === '--ttl-minutes') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new BootstrapCliUsageError(`${arg} needs a value.`);
      }
      if (arg === '--email') email = value;
      else ttl = value;
      i += 1;
      continue;
    }
    throw new BootstrapCliUsageError(`Unknown argument "${arg}".`);
  }
  if (email === undefined) throw new BootstrapCliUsageError('--email is required.');
  const parsedEmail = emailAddressSchema.safeParse(email);
  if (!parsedEmail.success) throw new BootstrapCliUsageError('--email is not a valid address.');
  let ttlMinutes = ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES;
  if (ttl !== undefined) {
    if (!/^\d{1,3}$/.test(ttl)) throw new BootstrapCliUsageError('--ttl-minutes must be a number.');
    ttlMinutes = Number(ttl);
    if (
      ttlMinutes < ENROLMENT_TOKEN_TTL_MIN_MINUTES ||
      ttlMinutes > ENROLMENT_TOKEN_TTL_MAX_MINUTES
    ) {
      throw new BootstrapCliUsageError(
        `--ttl-minutes must be between ${ENROLMENT_TOKEN_TTL_MIN_MINUTES} and ${ENROLMENT_TOKEN_TTL_MAX_MINUTES}.`,
      );
    }
  }
  return { command: reissue ? 'reissue' : 'bootstrap', email: parsedEmail.data, ttlMinutes };
}

const USAGE = `Usage:
  admin:bootstrap-owner --email <owner-admin-email> [--ttl-minutes <${ENROLMENT_TOKEN_TTL_MIN_MINUTES}-${ENROLMENT_TOKEN_TTL_MAX_MINUTES}>]
  admin:bootstrap-owner --email <owner-admin-email> --reissue [--ttl-minutes <n>]
Creates the first Owner (pending) and prints a single-use enrolment token. Refuses if an Owner exists.
`;

const REFUSALS: Record<BootstrapRefusal, string> = {
  owner_exists: 'An Owner already exists. Bootstrap refused (this attempt is audited).',
  email_in_use: 'Another admin identity already uses this address. Bootstrap refused (audited).',
  no_owner: 'There is no Owner to re-issue an enrolment for. Run without --reissue (audited).',
  email_mismatch: 'The address does not match the pending Owner. Re-issue refused (audited).',
  owner_not_pending:
    'The Owner has already enrolled (or started to). Re-issue refused (audited); see the break-glass runbook.',
  token_still_valid:
    'An unexpired enrolment token exists; use it or wait for it to expire. Re-issue refused (audited).',
};

/** Who and where, for the audit record. */
export function operatorContext(): OperatorContext {
  let user = process.env.SUDO_USER ?? '';
  if (!user) {
    try {
      user = userInfo().username;
    } catch {
      user = 'unknown';
    }
  }
  let host: string | null = null;
  try {
    host = hostname() || null;
  } catch {
    host = null;
  }
  return { operator: user || 'unknown', host, pid: process.pid };
}

/** The text printed for an issued token (stdout only). */
export function issuedMessage(result: Extract<BootstrapResult, { kind: 'issued' }>): string {
  return [
    `Owner identity ${result.adminId} is pending enrolment.`,
    `Single-use enrolment token — shown once, expires ${result.expiresAt.toISOString()}:`,
    '',
    `  ${result.token}`,
    '',
    'Give it to the Owner over a trusted channel only (never a ticket, chat log or email).',
    'Enrolment: POST /api/v1/admin/enrolment/start { token, password } → add the TOTP secret to an',
    'authenticator → POST /api/v1/admin/enrolment/complete { token, code } → save the recovery codes.',
    '',
  ].join('\n');
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsed: BootstrapCommand;
  try {
    parsed = parseBootstrapCommand(argv);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (parsed.command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    process.stderr.write('DATABASE_URL is not set.\n');
    return 2;
  }
  if (!process.stdout.isTTY) {
    process.stderr.write(
      'Warning: output is not a terminal. The enrolment token must not end up in a log file.\n',
    );
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    const input = {
      email: parsed.email,
      ttlMinutes: parsed.ttlMinutes,
      context: operatorContext(),
    };
    const result =
      parsed.command === 'bootstrap'
        ? await bootstrapOwner(db, input)
        : await reissueOwnerEnrolment(db, input);
    if (result.kind === 'refused') {
      process.stderr.write(`${REFUSALS[result.reason]}\n`);
      return 1;
    }
    process.stdout.write(issuedMessage(result));
    return 0;
  } catch {
    // Never echo driver errors (they can name hosts or users).
    process.stderr.write('Unexpected database error. Nothing was created.\n');
    return 1;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
