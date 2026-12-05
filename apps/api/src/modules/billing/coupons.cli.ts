/**
 * `pnpm --filter @habit/api coupons -- <command> [options]` (after `pnpm --filter @habit/api
 * build`): the operator tool for coupons (backlog P9-09, ADR-0081 §6) until an admin console with
 * roles exists (Phase 10). Reads `DATABASE_URL` from the environment and never prints it. Every
 * write names its operator with `--actor` and is recorded in `coupon_audit_events`.
 *
 *   coupons create --actor <name> --code <CODE> (--percent <1-99> | --amount-irr <rials>
 *                  [--amount-usd <cents>]) [--plans pro,…] [--intervals month,year]
 *                  [--valid-from YYYY-MM-DD] [--valid-until YYYY-MM-DD] [--max <n>]
 *                  [--per-user <n>] [--first-time] [--description <text>]
 *   coupons list
 *   coupons deactivate --actor <name> --code <CODE> [--reason <text>]
 */
import { pathToFileURL } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client.js';
import {
  CouponAdminError,
  createCoupon,
  deactivateCoupon,
  listCoupons,
  type CouponCreateInput,
} from './coupon-admin.js';

export type CouponCommand =
  | { command: 'create'; actor: string; input: CouponCreateInput }
  | { command: 'list' }
  | { command: 'deactivate'; actor: string; code: string; reason?: string }
  | { command: 'help' };

const FLAGS = new Set([
  'actor',
  'code',
  'percent',
  'amount-irr',
  'amount-usd',
  'plans',
  'intervals',
  'valid-from',
  'valid-until',
  'max',
  'per-user',
  'description',
  'reason',
]);
const SWITCHES = new Set(['first-time']);

export class CouponCliUsageError extends Error {}

const int = (name: string, value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new CouponCliUsageError(`--${name} must be a whole number.`);
  return Number(value);
};
const list = (value: string | undefined): string[] =>
  value === undefined
    ? []
    : value
        .split(',')
        .map((v) => v.trim())
        .filter((v) => v.length > 0);

/** Parses the CLI arguments (pure; unit-tested). */
export function parseCouponCommand(argv: readonly string[]): CouponCommand {
  // `pnpm … coupons -- create …` may pass the `--` separator through.
  const [command, ...rest] = argv[0] === '--' ? argv.slice(1) : argv;
  const opts = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) throw new CouponCliUsageError(`Unexpected argument "${arg}".`);
    const name = arg.slice(2);
    if (SWITCHES.has(name)) {
      switches.add(name);
      continue;
    }
    if (!FLAGS.has(name)) throw new CouponCliUsageError(`Unknown option --${name}.`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new CouponCliUsageError(`--${name} needs a value.`);
    }
    opts.set(name, value);
    i += 1;
  }
  const need = (name: string): string => {
    const v = opts.get(name);
    if (v === undefined) throw new CouponCliUsageError(`--${name} is required.`);
    return v;
  };
  switch (command) {
    case 'create': {
      const input: CouponCreateInput = {
        code: need('code'),
        planKeys: list(opts.get('plans')),
        intervals: list(opts.get('intervals')) as CouponCreateInput['intervals'],
        firstTimeOnly: switches.has('first-time'),
      };
      const percent = int('percent', opts.get('percent'));
      const irr = int('amount-irr', opts.get('amount-irr'));
      const usd = int('amount-usd', opts.get('amount-usd'));
      const max = int('max', opts.get('max'));
      const perUser = int('per-user', opts.get('per-user'));
      if (percent !== undefined) input.percentOff = percent;
      if (irr !== undefined) input.amountOffIrr = irr;
      if (usd !== undefined) input.amountOffUsd = usd;
      if (max !== undefined) input.maxRedemptions = max;
      if (perUser !== undefined) input.perUserLimit = perUser;
      const from = opts.get('valid-from');
      const until = opts.get('valid-until');
      const description = opts.get('description');
      if (from !== undefined) input.validFrom = from;
      if (until !== undefined) input.validUntil = until;
      if (description !== undefined) input.description = description;
      return { command, actor: need('actor'), input };
    }
    case 'list':
      return { command };
    case 'deactivate': {
      const reason = opts.get('reason');
      return {
        command,
        actor: need('actor'),
        code: need('code'),
        ...(reason === undefined ? {} : { reason }),
      };
    }
    default:
      return { command: 'help' };
  }
}

const USAGE = `Usage:
  coupons create --actor <name> --code <CODE> (--percent <1-99> | --amount-irr <rials> [--amount-usd <cents>])
                 [--plans pro] [--intervals month,year] [--valid-from YYYY-MM-DD] [--valid-until YYYY-MM-DD]
                 [--max <n>] [--per-user <n>] [--first-time] [--description <text>]
  coupons list
  coupons deactivate --actor <name> --code <CODE> [--reason <text>]
`;

async function main(argv: readonly string[]): Promise<number> {
  let parsed: CouponCommand;
  try {
    parsed = parseCouponCommand(argv);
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
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    if (parsed.command === 'list') {
      process.stdout.write(`${JSON.stringify(await listCoupons(db), null, 2)}\n`);
    } else if (parsed.command === 'create') {
      const made = await createCoupon(db, parsed.input, parsed.actor);
      process.stdout.write(`created ${made.code}\n`);
    } else {
      const done = await deactivateCoupon(db, parsed.code, parsed.actor, parsed.reason);
      process.stdout.write(`deactivated ${done.code}\n`);
    }
    return 0;
  } catch (error) {
    if (error instanceof CouponAdminError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 1;
    }
    // Never echo driver errors (they can name hosts or users).
    process.stderr.write('Unexpected database error.\n');
    return 1;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
