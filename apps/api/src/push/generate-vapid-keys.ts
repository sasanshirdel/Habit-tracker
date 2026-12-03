/**
 * `pnpm --filter @habit/api push:vapid-keys` (after `pnpm --filter @habit/api build`): prints a new
 * VAPID key pair for `.env` (backlog P8-05, ADR-0071). Run it once per environment, store the
 * private key in the environment's secret store, and never commit it.
 */
import { generateVapidKeys } from './web-push-crypto.js';

const keys = generateVapidKeys();
process.stdout.write(
  `VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\nVAPID_SUBJECT=mailto:you@example.com\n`,
);
