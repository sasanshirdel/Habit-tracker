import { randomBytes } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { ApiException } from '../../common/errors/api-exception.js';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../database/index.js';
import type { AdminWebauthnChallengePurpose, Prisma } from '../../generated/prisma/client.js';
import type {
  AdminPasskeyAuthenticationResponse,
  AdminPasskeyRegistrationResponse,
  AdminPasskeyView,
} from './admin.schemas.js';

/** How long a WebAuthn challenge (and the browser ceremony) may take. */
export const WEBAUTHN_CHALLENGE_TTL_MS = 2 * 60_000;
const CHALLENGE_BYTES = 32;
/** The account name authenticators show: fixed, never the address (as for TOTP, ADR-0084). */
const USER_NAME = 'admin';
const DEFAULT_PASSKEY_NAME = 'Passkey';
/** ES256, EdDSA, RS256 (COSE algorithm ids). */
const SUPPORTED_ALGORITHMS = [-7, -8, -257];

/** The data of a verified registration, ready to store. */
export interface VerifiedPasskeyRegistration {
  readonly credentialId: Uint8Array<ArrayBuffer>;
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly signCount: number;
  readonly transports: string[];
  readonly backupEligible: boolean;
  readonly backedUp: boolean;
}

/** Outcome of an assertion check (the passkey's id when it was found). */
export type PasskeyAssertionResult =
  | { readonly kind: 'ok'; readonly passkeyId: string }
  | { readonly kind: 'invalid'; readonly passkeyId: string | null }
  | { readonly kind: 'counter_regression'; readonly passkeyId: string };

const unavailable = () =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'SERVICE_UNAVAILABLE',
    'Service temporarily unavailable.',
  );

/**
 * The WebAuthn layer of admin passkeys (backlog P10-03, ADR-0088): options, server-side
 * challenges and the cryptographic checks, on top of `@simplewebauthn/server`. Policy (who may
 * register, lockout, audit, session rotation, last-factor rule) lives in `AdminMfaService`.
 *
 * - **Relying party** from configuration: `ADMIN_WEBAUTHN_RP_ID`; the only accepted origins are
 *   `ADMIN_CORS_ORIGINS` (start-up checks they sit on the RP id). Unset → 503 (fail closed).
 * - **Challenges**: 32 random bytes, stored server-side bound to the admin session and purpose,
 *   at most one open per session and purpose, valid {@link WEBAUTHN_CHALLENGE_TTL_MS}, and
 *   **deleted by the first verification attempt** (success or not) — a response can never be
 *   replayed, and a challenge of one session or purpose never verifies another.
 * - **User verification required**, attestation `none`, user presence required.
 * - **Clone detection**: a signature counter that does not grow (when either side is non-zero) is
 *   refused as `counter_regression`; the stored counter only moves forward (compare-and-set).
 */
@Injectable()
export class AdminPasskeyService {
  private readonly rpId: string | undefined;
  private readonly rpName: string;
  private readonly origins: string[];

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.rpId = config.get('ADMIN_WEBAUTHN_RP_ID', { infer: true });
    this.rpName = config.get('ADMIN_WEBAUTHN_RP_NAME', { infer: true });
    this.origins = config
      .get('ADMIN_CORS_ORIGINS', { infer: true })
      .map((origin) => new URL(origin).origin);
  }

  /** Whether passkeys are configured (RP id and at least one admin origin). */
  get available(): boolean {
    return this.rpId !== undefined && this.origins.length > 0;
  }

  /** Throws 503 when passkeys are not configured. */
  assertAvailable(): void {
    if (!this.available) throw unavailable();
  }

  async list(adminId: string): Promise<AdminPasskeyView[]> {
    const rows = await this.prisma.adminPasskey.findMany({
      where: { adminId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        transports: true,
        backupEligible: true,
        backedUp: true,
        createdAt: true,
        lastUsedAt: true,
      },
    });
    return rows.map(toView);
  }

  count(adminId: string, tx: Prisma.TransactionClient = this.prisma): Promise<number> {
    return tx.adminPasskey.count({ where: { adminId } });
  }

  async registrationOptions(
    adminId: string,
    sessionId: string,
    now = new Date(),
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const rpID = this.requireRpId();
    const existing = await this.prisma.adminPasskey.findMany({
      where: { adminId },
      select: { credentialId: true, transports: true },
    });
    const challenge = await this.newChallenge(adminId, sessionId, 'registration', now);
    return generateRegistrationOptions({
      rpName: this.rpName,
      rpID,
      userName: USER_NAME,
      userDisplayName: USER_NAME,
      userID: uuidBytes(adminId),
      challenge,
      timeout: WEBAUTHN_CHALLENGE_TTL_MS,
      attestationType: 'none',
      excludeCredentials: existing.map((c) => ({
        id: Buffer.from(c.credentialId).toString('base64url'),
        transports: c.transports as AuthenticatorTransport[],
      })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    });
  }

  /**
   * Consumes the registration challenge of the session and verifies the new credential. `null`
   * when anything does not verify (wrong or replayed challenge, origin, RP id, missing user
   * verification, malformed attestation, unsupported algorithm).
   */
  async verifyRegistration(
    sessionId: string,
    response: AdminPasskeyRegistrationResponse,
    now = new Date(),
  ): Promise<VerifiedPasskeyRegistration | null> {
    const rpID = this.requireRpId();
    const challenge = await this.consumeChallenge(
      sessionId,
      'registration',
      response.response.clientDataJSON,
      now,
    );
    if (!challenge) return null;
    try {
      const result = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.origins,
        expectedRPID: rpID,
        expectedType: 'webauthn.create',
        requireUserPresence: true,
        requireUserVerification: true,
        supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
      });
      if (!result.verified || !result.registrationInfo.userVerified) return null;
      const info = result.registrationInfo;
      if (info.fmt !== 'none') return null;
      return {
        credentialId: new Uint8Array(Buffer.from(info.credential.id, 'base64url')),
        publicKey: new Uint8Array(info.credential.publicKey),
        signCount: info.credential.counter,
        transports: [...new Set(response.response.transports ?? [])],
        backupEligible: info.credentialDeviceType === 'multiDevice',
        backedUp: info.credentialBackedUp,
      };
    } catch {
      return null;
    }
  }

  /** Stores a verified credential; `null` when its id is already registered (any admin). */
  async store(
    tx: Prisma.TransactionClient,
    adminId: string,
    credential: VerifiedPasskeyRegistration,
    name: string | undefined,
  ): Promise<AdminPasskeyView | null> {
    const taken = await tx.adminPasskey.count({
      where: { credentialId: credential.credentialId },
    });
    if (taken > 0) return null;
    const row = await tx.adminPasskey.create({
      data: {
        adminId,
        credentialId: credential.credentialId,
        publicKey: credential.publicKey,
        signCount: BigInt(credential.signCount),
        transports: credential.transports,
        backupEligible: credential.backupEligible,
        backedUp: credential.backedUp,
        name: name ?? DEFAULT_PASSKEY_NAME,
      },
      select: {
        id: true,
        name: true,
        transports: true,
        backupEligible: true,
        backedUp: true,
        createdAt: true,
        lastUsedAt: true,
      },
    });
    return toView(row);
  }

  /** Options for an assertion; `null` when the identity has no passkey. */
  async authenticationOptions(
    adminId: string,
    sessionId: string,
    purpose: 'sign_in' | 'step_up',
    now = new Date(),
  ): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
    const rpID = this.requireRpId();
    const passkeys = await this.prisma.adminPasskey.findMany({
      where: { adminId },
      select: { credentialId: true, transports: true },
    });
    if (passkeys.length === 0) return null;
    const challenge = await this.newChallenge(adminId, sessionId, purpose, now);
    return generateAuthenticationOptions({
      rpID,
      challenge,
      timeout: WEBAUTHN_CHALLENGE_TTL_MS,
      userVerification: 'required',
      allowCredentials: passkeys.map((c) => ({
        id: Buffer.from(c.credentialId).toString('base64url'),
        transports: c.transports as AuthenticatorTransport[],
      })),
    });
  }

  /**
   * Consumes the session's challenge for `purpose` and checks an assertion by one of the admin's
   * passkeys: signature, origin, RP id, user presence and verification, then the counter. On
   * success the stored counter moves forward (compare-and-set) and `last_used_at` is set.
   */
  async verifyAssertion(
    adminId: string,
    sessionId: string,
    purpose: 'sign_in' | 'step_up',
    response: AdminPasskeyAuthenticationResponse,
    now = new Date(),
  ): Promise<PasskeyAssertionResult> {
    const rpID = this.requireRpId();
    const challenge = await this.consumeChallenge(
      sessionId,
      purpose,
      response.response.clientDataJSON,
      now,
    );
    const credentialId = new Uint8Array(Buffer.from(response.rawId, 'base64url'));
    if (response.id !== response.rawId) return { kind: 'invalid', passkeyId: null };
    const passkey =
      credentialId.length === 0
        ? null
        : await this.prisma.adminPasskey.findFirst({
            where: { adminId, credentialId },
            select: { id: true, publicKey: true, signCount: true, transports: true },
          });
    if (!passkey) return { kind: 'invalid', passkeyId: null };
    if (!challenge) return { kind: 'invalid', passkeyId: passkey.id };
    let newCounter: number;
    let backedUp: boolean;
    try {
      // The library's own counter check is bypassed (counter 0) so a regression can be told
      // apart from a bad signature: only a correctly signed response can report a clone.
      const result = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.origins,
        expectedRPID: rpID,
        expectedType: 'webauthn.get',
        requireUserVerification: true,
        credential: {
          id: response.rawId,
          publicKey: new Uint8Array(passkey.publicKey),
          counter: 0,
          transports: passkey.transports as AuthenticatorTransport[],
        },
      });
      if (!result.verified || !result.authenticationInfo.userVerified) {
        return { kind: 'invalid', passkeyId: passkey.id };
      }
      newCounter = result.authenticationInfo.newCounter;
      backedUp = result.authenticationInfo.credentialBackedUp;
    } catch {
      return { kind: 'invalid', passkeyId: passkey.id };
    }
    const stored = Number(passkey.signCount);
    if ((newCounter > 0 || stored > 0) && newCounter <= stored) {
      return { kind: 'counter_regression', passkeyId: passkey.id };
    }
    // Compare-and-set: two concurrent assertions with the same counter cannot both win.
    const { count } = await this.prisma.adminPasskey.updateMany({
      where: { id: passkey.id, signCount: passkey.signCount },
      data: { signCount: BigInt(newCounter), lastUsedAt: now, backedUp },
    });
    if (count !== 1) return { kind: 'counter_regression', passkeyId: passkey.id };
    return { kind: 'ok', passkeyId: passkey.id };
  }

  /** Stores a fresh challenge for (session, purpose), replacing an open one; returns it. */
  private async newChallenge(
    adminId: string,
    sessionId: string,
    purpose: AdminWebauthnChallengePurpose,
    now: Date,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const challenge = new Uint8Array(randomBytes(CHALLENGE_BYTES));
    await this.prisma.$transaction([
      this.prisma.adminWebauthnChallenge.deleteMany({
        where: {
          OR: [
            { sessionId, purpose },
            { adminId, expiresAt: { lte: now } },
          ],
        },
      }),
      this.prisma.adminWebauthnChallenge.create({
        data: {
          adminId,
          sessionId,
          purpose,
          challenge,
          createdAt: now,
          expiresAt: new Date(now.getTime() + WEBAUTHN_CHALLENGE_TTL_MS),
        },
        select: { id: true },
      }),
    ]);
    return challenge;
  }

  /**
   * Deletes the session's open challenge for `purpose` — whatever the response — and returns it
   * (base64url) only when the response's `clientDataJSON` names exactly that, unexpired, challenge.
   */
  private async consumeChallenge(
    sessionId: string,
    purpose: AdminWebauthnChallengePurpose,
    clientDataJSON: string,
    now: Date,
  ): Promise<string | null> {
    const open = await this.prisma.adminWebauthnChallenge.findUnique({
      where: { sessionId_purpose: { sessionId, purpose } },
      select: { id: true, challenge: true, expiresAt: true },
    });
    if (!open) return null;
    const { count } = await this.prisma.adminWebauthnChallenge.deleteMany({
      where: { id: open.id },
    });
    if (count !== 1 || open.expiresAt.getTime() <= now.getTime()) return null;
    const expected = Buffer.from(open.challenge).toString('base64url');
    return clientChallenge(clientDataJSON) === expected ? expected : null;
  }

  private requireRpId(): string {
    if (!this.available || this.rpId === undefined) throw unavailable();
    return this.rpId;
  }
}

/** The `challenge` member of a base64url `clientDataJSON`, or `null`. */
function clientChallenge(clientDataJSON: string): string | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const challenge = (parsed as { challenge?: unknown }).challenge;
    return typeof challenge === 'string' ? challenge : null;
  } catch {
    return null;
  }
}

/** The 16 bytes of a UUID (the WebAuthn user handle: opaque, no personal data). */
function uuidBytes(id: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(id.replace(/-/g, ''), 'hex'));
}

function toView(row: {
  id: string;
  name: string;
  transports: string[];
  backupEligible: boolean;
  backedUp: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
}): AdminPasskeyView {
  return {
    id: row.id,
    name: row.name,
    transports: row.transports,
    backupEligible: row.backupEligible,
    backedUp: row.backedUp,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
  };
}
