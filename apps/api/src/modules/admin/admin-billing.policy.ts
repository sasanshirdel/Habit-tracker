import type { PaymentsConfig } from '@habit/payments';
import {
  ADMIN_SWITCHABLE_PROVIDERS,
  type AdminGatewayView,
  type AdminSwitchableProvider,
} from './admin-billing.schemas.js';

/**
 * Pure rules of admin billing (backlog P10-08 part 1, ADR-0092), unit-tested.
 */

const DAY_MS = 86_400_000;

export interface StoredGatewaySwitch {
  readonly enabled: boolean;
  readonly updatedAt: Date;
}

/** The mode of a configured provider — a non-secret label, never a credential. */
function modeOf(config: PaymentsConfig, provider: AdminSwitchableProvider): string | null {
  if (provider === 'zarinpal') return config.zarinpal?.mode ?? null;
  if (provider === 'stripe') return config.stripe?.mode ?? null;
  return 'test'; // the fake exists only in development / test (it refuses to boot elsewhere)
}

/**
 * The gateways an admin sees: Zarinpal and Stripe always, the fake only where the environment
 * configures it (development / test). `configured` = the environment routes at least one currency
 * to the provider; `open` = configured **and** switched on — a switch never configures anything.
 * Reads only enumerable, non-secret config fields (routes, modes).
 */
export function gatewayViews(
  config: PaymentsConfig,
  switches: ReadonlyMap<string, StoredGatewaySwitch>,
): AdminGatewayView[] {
  const views: AdminGatewayView[] = [];
  for (const provider of ADMIN_SWITCHABLE_PROVIDERS) {
    const currencies = (Object.keys(config.routes) as (keyof PaymentsConfig['routes'])[])
      .filter((currency) => config.routes[currency] === provider)
      .sort();
    const configured = currencies.length > 0;
    if (provider === 'fake' && !configured) continue;
    const stored = switches.get(provider);
    const enabled = stored?.enabled ?? true;
    views.push({
      provider,
      configured,
      mode: configured ? modeOf(config, provider) : null,
      currencies,
      enabled,
      open: configured && enabled,
      updatedAt: stored ? stored.updatedAt.toISOString() : null,
    });
  }
  return views;
}

/** End of a manual grant of `days` whole days from `now` (UTC, server clock). */
export function grantPeriodEnd(now: Date, days: number): Date {
  if (!Number.isInteger(days) || days < 1) throw new RangeError('days must be a positive integer');
  return new Date(now.getTime() + days * DAY_MS);
}

export type RevokeRefusal = 'no_subscription' | 'not_admin_granted' | 'provider_subscription_live';

/**
 * Whether an admin may revoke the user's current subscription in part 1: only a plan an admin
 * granted (`source` = `admin`) — never a paid one, whose withdrawal is a refund question (part 2,
 * ROADMAP decision #82) — and never while a provider-side subscription is live (the provider would
 * keep charging).
 */
export function revokeRefusal(
  current: { readonly source: string } | null,
  providerSubscriptionLive: boolean,
): RevokeRefusal | null {
  if (current === null) return 'no_subscription';
  if (current.source !== 'admin') return 'not_admin_granted';
  if (providerSubscriptionLive) return 'provider_subscription_live';
  return null;
}
