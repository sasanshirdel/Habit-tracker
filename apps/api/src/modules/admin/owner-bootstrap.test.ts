import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BootstrapCliUsageError,
  issuedMessage,
  operatorContext,
  parseBootstrapCommand,
} from './bootstrap-owner.cli.js';
import {
  ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES,
  generateEnrolmentToken,
  hashEnrolmentToken,
} from './enrolment-token.js';

// Unit (backlog P10-02, ADR-0085): the bootstrap CLI's argument rules (never a password), the
// enrolment token format and hash, and a source guard — only the bootstrap creates an admin
// identity, and nothing in the API sets an admin password except from the enrolling person's input.

const SRC = fileURLToPath(new URL('../../', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('bootstrap CLI arguments', () => {
  it('needs an address and normalises it; default lifetime is 30 minutes', () => {
    expect(parseBootstrapCommand(['--email', ' Owner@Example.TEST '])).toEqual({
      command: 'bootstrap',
      email: 'owner@example.test',
      ttlMinutes: ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES,
    });
    expect(ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES).toBe(30);
    expect(parseBootstrapCommand(['--', '--email', 'a@b.test', '--ttl-minutes', '10'])).toEqual({
      command: 'bootstrap',
      email: 'a@b.test',
      ttlMinutes: 10,
    });
    expect(parseBootstrapCommand(['--email', 'a@b.test', '--reissue']).command).toBe('reissue');
    expect(parseBootstrapCommand(['--help'])).toEqual({ command: 'help' });
  });

  it('never takes a password (or a token) in any spelling', () => {
    for (const argv of [
      ['--email', 'a@b.test', '--password', 'hunter2hunter2'],
      ['--email', 'a@b.test', '--password=hunter2hunter2'],
      ['--email', 'a@b.test', '--pw', 'x'],
      ['--email', 'a@b.test', '--token', 'x'],
    ]) {
      expect(() => parseBootstrapCommand(argv)).toThrow(/never takes a password/);
    }
  });

  it('rejects missing or bad values and unknown arguments', () => {
    const bad = [
      [],
      ['--email'],
      ['--email', 'not-an-address'],
      ['--email', 'a@b.test', '--ttl-minutes', '31'],
      ['--email', 'a@b.test', '--ttl-minutes', '4'],
      ['--email', 'a@b.test', '--ttl-minutes', '1e1'],
      ['--email', 'a@b.test', '--role', 'owner'],
      ['--email', 'a@b.test', 'extra'],
    ];
    for (const argv of bad) {
      expect(() => parseBootstrapCommand(argv)).toThrow(BootstrapCliUsageError);
    }
  });

  it('names the operator and host for the audit record', () => {
    const context = operatorContext();
    expect(context.operator.length).toBeGreaterThan(0);
    expect(context.pid).toBe(process.pid);
  });

  it('prints the token once with how to use it, and no password', () => {
    const token = generateEnrolmentToken();
    const text = issuedMessage({
      kind: 'issued',
      adminId: '00000000-0000-7000-8000-000000000000',
      token,
      expiresAt: new Date('2027-01-01T00:30:00Z'),
    });
    expect(text.split(token)).toHaveLength(2);
    expect(text).toContain('2027-01-01T00:30:00.000Z');
    expect(text).toContain('/api/v1/admin/enrolment/start');
  });
});

describe('enrolment tokens', () => {
  it('are 256-bit base64url and hashed with a domain prefix (32 bytes)', () => {
    const a = generateEnrolmentToken();
    const b = generateEnrolmentToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    const hash = hashEnrolmentToken(a)!;
    expect(hash).toHaveLength(32);
    expect(Buffer.from(hash).equals(Buffer.from(hashEnrolmentToken(a)!))).toBe(true);
    expect(Buffer.from(hash).equals(Buffer.from(hashEnrolmentToken(b)!))).toBe(false);
  });

  it('refuse anything that cannot be a token', () => {
    for (const input of ['', 'short', `${'a'.repeat(43)}=`, 'a'.repeat(44), 42, null]) {
      expect(hashEnrolmentToken(input)).toBeNull();
    }
  });
});

describe('no known admin password (source guard)', () => {
  const files = sourceFiles(SRC).map((path) => ({
    path: relative(SRC, path).replaceAll('\\', '/'),
    text: readFileSync(path, 'utf8'),
  }));

  it('only the owner bootstrap and the admin invitation create an admin identity, always pending and password-less', () => {
    const creators = files
      .filter((f) => /adminIdentity\.(create|createMany|createManyAndReturn|upsert)\b/.test(f.text))
      .map((f) => f.path)
      .sort();
    // P10-04 (ADR-0086): invitations use the same pending + single-use enrolment flow.
    expect(creators).toEqual([
      'modules/admin/admin-management.service.ts',
      'modules/admin/owner-bootstrap.ts',
    ]);
    for (const path of creators) {
      const text = files.find((f) => f.path === path)!.text;
      expect(text).toMatch(/status: 'pending', passwordHash: null/);
    }
    // Nothing else the management service says about a password hash: it only ever writes
    // `null` (invite) and reads `{ not: null }` (re-enable needs a finished enrolment).
    const management = files.find((f) => f.path === 'modules/admin/admin-management.service.ts')!;
    expect(
      [...management.text.matchAll(/passwordHash: (\{ not: null \}|null\b|[^\n,]+)/g)].map(
        (m) => m[1],
      ),
    ).toEqual(['null', '{ not: null }']);
  });

  it('an admin password hash is only ever derived from the person’s own input', () => {
    const writers = files
      .filter((f) => f.path !== 'modules/admin/admin-management.service.ts')
      .filter((f) => f.path.startsWith('modules/admin/') && /\bpasswordHash\b[^\n]*:/.test(f.text))
      .filter((f) => /\.(update|updateMany)\(/.test(f.text))
      .map((f) => f.path)
      .sort();
    // Sign-in re-hash of the password just verified, and enrolment's chosen password.
    expect(writers).toEqual([
      'modules/admin/admin-auth.service.ts',
      'modules/admin/admin-enrolment.service.ts',
    ]);
  });
});
