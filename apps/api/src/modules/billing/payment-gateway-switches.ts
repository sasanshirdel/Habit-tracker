import type { PaymentGateway } from '@habit/payments';
import type { PrismaService } from '../../database/index.js';

/**
 * Admin on/off switches of payment gateways (backlog P10-08 part 1, ADR-0092). A provider without
 * a `payment_gateway_switches` row is on. A switch only **narrows** the environment's
 * configuration: a gateway is open for new checkouts when the environment configured it
 * (`gateway.enabled`) **and** no admin switched it off. Callbacks, webhooks and the reconciliation
 * do not consult the switch, so payments already started still settle.
 */
export type GatewaySwitches = ReadonlyMap<string, boolean>;

type SwitchReader = Pick<PrismaService, 'paymentGatewaySwitch'>;

/** Every stored switch (provider → enabled). */
export async function gatewaySwitchesIn(db: SwitchReader): Promise<GatewaySwitches> {
  const rows = await db.paymentGatewaySwitch.findMany({
    select: { provider: true, enabled: true },
  });
  return new Map(rows.map((r) => [r.provider, r.enabled]));
}

/** Whether an admin switch allows the provider (no row = on). */
export function switchAllows(switches: GatewaySwitches, provider: string): boolean {
  return switches.get(provider) ?? true;
}

/** Whether `gateway` may start a new checkout: configured by the environment and switched on. */
export function gatewayOpen(
  gateway: Pick<PaymentGateway, 'id' | 'enabled'>,
  switches: GatewaySwitches,
): boolean {
  return gateway.enabled && switchAllows(switches, gateway.id);
}
