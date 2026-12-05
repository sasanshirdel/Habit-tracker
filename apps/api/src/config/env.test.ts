import { describe, expect, it } from 'vitest';
import { SAFE_MESSAGE } from '../common/logging/redact.js';
import { EnvValidationError, validateEnv, validateWorkerEnv } from './env.js';

const DATABASE_URL = 'postgresql://user:pass@localhost:5432/db?schema=public';
const REDIS_URL = 'redis://localhost:6379';
const required = { DATABASE_URL, REDIS_URL };

describe('validateEnv', () => {
  it('applies safe defaults for local development', () => {
    const env = validateEnv(required);
    expect(env.NODE_ENV).toBe('development');
    expect(env.API_PORT).toBe(4000);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(env.DATABASE_URL).toBe(DATABASE_URL);
    expect(env.REDIS_URL).toBe(REDIS_URL);
    expect(env.QUEUE_PREFIX).toBe('habit:q');
  });

  it('parses comma-separated CORS origins and coerces the port', () => {
    const env = validateEnv({
      ...required,
      API_PORT: '8080',
      CORS_ORIGINS: 'https://a.example, https://b.example',
    });
    expect(env.API_PORT).toBe(8080);
    expect(env.CORS_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
  });

  it('requires DATABASE_URL (no implicit default database)', () => {
    expect(() => validateEnv({ REDIS_URL })).toThrow(/DATABASE_URL/);
  });

  it('requires REDIS_URL (queues need Redis — P1-03)', () => {
    expect(() => validateEnv({ DATABASE_URL })).toThrow(/REDIS_URL/);
  });

  it.each(['postgres://u:p@h:5432/d', 'postgresql://u:p@h/d'])(
    'accepts PostgreSQL URL %s',
    (url) => {
      expect(validateEnv({ ...required, DATABASE_URL: url }).DATABASE_URL).toBe(url);
    },
  );

  it.each(['mysql://u:p@h/d', 'https://example.com/db', 'not a url'])(
    'rejects non-PostgreSQL DATABASE_URL %s',
    (url) => {
      expect(() => validateEnv({ ...required, DATABASE_URL: url })).toThrow(/DATABASE_URL/);
    },
  );

  it.each(['redis://localhost:6379', 'rediss://user:pw@redis.example:6380/2'])(
    'accepts Redis URL %s',
    (url) => {
      expect(validateEnv({ ...required, REDIS_URL: url }).REDIS_URL).toBe(url);
    },
  );

  it.each(['http://localhost:6379', 'localhost:6379x', 'not a url'])(
    'rejects non-Redis REDIS_URL %s',
    (url) => {
      expect(() => validateEnv({ ...required, REDIS_URL: url })).toThrow(/REDIS_URL/);
    },
  );

  it.each(['habit:q', 'habit:it:abc_12:q', 'q'])('accepts QUEUE_PREFIX %s', (prefix) => {
    expect(validateEnv({ ...required, QUEUE_PREFIX: prefix }).QUEUE_PREFIX).toBe(prefix);
  });

  it.each(['', ':habit', 'habit:', 'habit::q', 'ha bit', 'habit*'])(
    'rejects QUEUE_PREFIX %j',
    (prefix) => {
      expect(() => validateEnv({ ...required, QUEUE_PREFIX: prefix })).toThrow(/QUEUE_PREFIX/);
    },
  );

  it('rejects invalid configuration without echoing values', () => {
    // Every problem is reported at once (order follows the schema, not the input).
    const invalid = () =>
      validateEnv({ API_PORT: 'not-a-port', DATABASE_URL: 'secret-but-invalid', REDIS_URL });
    expect(invalid).toThrow(/API_PORT/);
    expect(invalid).toThrow(/DATABASE_URL/);
    for (const env of [
      { DATABASE_URL: 'mysql://admin:sup3r-secret@db.internal/prod', REDIS_URL },
      { DATABASE_URL, REDIS_URL: 'http://admin:sup3r-secret@db.internal:6379' },
    ]) {
      let message = '';
      try {
        validateEnv(env);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/Invalid environment configuration/);
      expect(message).not.toContain('sup3r-secret');
      expect(message).not.toContain('db.internal');
    }
  });

  it('accepts logging settings and rejects unknown levels/formats (P1-07)', () => {
    const env = validateEnv({ ...required, LOG_LEVEL: 'warn', LOG_FORMAT: 'pretty' });
    expect(env.LOG_LEVEL).toBe('warn');
    expect(env.LOG_FORMAT).toBe('pretty');
    const defaults = validateEnv(required);
    expect(defaults.LOG_LEVEL).toBeUndefined(); // resolved from NODE_ENV by logSettingsFromEnv
    expect(defaults.LOG_FORMAT).toBe('json');
    expect(() => validateEnv({ ...required, LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
    expect(() => validateEnv({ ...required, LOG_FORMAT: 'xml' })).toThrow(/LOG_FORMAT/);
  });

  it('applies rate-limit and proxy defaults (P1-08)', () => {
    const env = validateEnv(required);
    expect(env.RATE_LIMIT_ENABLED).toBe(true);
    expect(env.RATE_LIMIT_PREFIX).toBe('habit:rl');
    expect(env.TRUST_PROXY).toBe(0);
  });

  it('parses rate-limit and proxy settings and rejects invalid ones (P1-08)', () => {
    const env = validateEnv({
      ...required,
      RATE_LIMIT_ENABLED: 'false',
      RATE_LIMIT_PREFIX: 'habit:it:x:rl',
      TRUST_PROXY: '1',
    });
    expect(env.RATE_LIMIT_ENABLED).toBe(false);
    expect(env.RATE_LIMIT_PREFIX).toBe('habit:it:x:rl');
    expect(env.TRUST_PROXY).toBe(1);
    expect(() => validateEnv({ ...required, RATE_LIMIT_ENABLED: 'maybe' })).toThrow(
      /RATE_LIMIT_ENABLED/,
    );
    expect(() => validateEnv({ ...required, RATE_LIMIT_PREFIX: 'rl:' })).toThrow(
      /RATE_LIMIT_PREFIX/,
    );
    for (const hops of ['-1', '6', '1.5', 'true']) {
      expect(() => validateEnv({ ...required, TRUST_PROXY: hops })).toThrow(/TRUST_PROXY/);
    }
  });

  it('throws an EnvValidationError whose message is marked safe for logs', () => {
    let error: unknown;
    try {
      validateEnv({});
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(EnvValidationError);
    expect((error as Record<symbol, unknown>)[SAFE_MESSAGE]).toBe(true);
  });
});

describe('payments settings (P9-04, ADR-0077)', () => {
  it('default to none and accept fake only in development and test, by name only', () => {
    for (const validate of [validateEnv, validateWorkerEnv]) {
      expect(validate(required).PAYMENTS_PROVIDER).toBeUndefined();
      const secret = 'fake-webhook-secret-for-env-tests-0123456789';
      expect(
        validate({
          ...required,
          NODE_ENV: 'test',
          PAYMENTS_PROVIDER: 'fake',
          PAYMENTS_FAKE_WEBHOOK_SECRET: secret,
        }).PAYMENTS_PROVIDER,
      ).toBe('fake');
      // P9-07 (ADR-0078): fake needs a ≥ 32-char webhook secret; the message never echoes it.
      expect(() => validate({ ...required, NODE_ENV: 'test', PAYMENTS_PROVIDER: 'fake' })).toThrow(
        /PAYMENTS_FAKE_WEBHOOK_SECRET must be set/,
      );
      expect(() =>
        validate({
          ...required,
          NODE_ENV: 'test',
          PAYMENTS_PROVIDER: 'fake',
          PAYMENTS_FAKE_WEBHOOK_SECRET: 'too-short-secret-xyz',
        }),
      ).toThrow(/^(?![\s\S]*too-short-secret-xyz)[\s\S]*at least 32/);
      expect(() =>
        validate({ ...required, NODE_ENV: 'production', PAYMENTS_PROVIDER_IRR: 'fake' }),
      ).toThrow(/PAYMENTS_PROVIDER: PAYMENTS_PROVIDER=fake is only allowed/);
      expect(
        validate({ ...required, NODE_ENV: 'production', PAYMENTS_PROVIDER: 'none' })
          .PAYMENTS_PROVIDER,
      ).toBe('none');
    }
  });

  it('reject unknown providers without echoing them', () => {
    let message = '';
    try {
      validateEnv({ ...required, PAYMENTS_PROVIDER: 'vendor-pay-x' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/PAYMENTS_PROVIDER/);
    expect(message).not.toContain('vendor-pay-x');
  });

  it('zarinpal (P9-05, ADR-0079): sandbox by default, production only with the owner flag', () => {
    const merchant = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
    const zarinpal = { PAYMENTS_PROVIDER_IRR: 'zarinpal', PAYMENTS_ZARINPAL_MERCHANT_ID: merchant };
    for (const validate of [validateEnv, validateWorkerEnv]) {
      const env = validate({ ...required, NODE_ENV: 'test', ...zarinpal });
      expect(env.PAYMENTS_PROVIDER_IRR).toBe('zarinpal');
      expect(env.PAYMENTS_ZARINPAL_MODE).toBeUndefined();
      let message = '';
      try {
        validate({
          ...required,
          NODE_ENV: 'production',
          ...zarinpal,
          PAYMENTS_ZARINPAL_MODE: 'production',
        });
      } catch (e) {
        expect(e).toBeInstanceOf(EnvValidationError);
        message = (e as Error).message;
      }
      expect(message).toMatch(/PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true/);
      expect(message).not.toContain(merchant);
      expect(() => validate({ ...required, NODE_ENV: 'production', ...zarinpal })).toThrow(
        /sandbox is not allowed with NODE_ENV=production/,
      );
      expect(
        validate({
          ...required,
          NODE_ENV: 'production',
          ...zarinpal,
          PAYMENTS_ZARINPAL_MODE: 'production',
          PAYMENTS_ZARINPAL_PRODUCTION_APPROVED: 'true',
        }).PAYMENTS_ZARINPAL_MODE,
      ).toBe('production');
      expect(() =>
        validate({ ...required, NODE_ENV: 'test', PAYMENTS_PROVIDER_IRR: 'zarinpal' }),
      ).toThrow(/PAYMENTS_ZARINPAL_MERCHANT_ID must be set/);
    }
  });

  it('stripe (P9-06, ADR-0080): test mode by default, live only with the owner flag, secrets never echoed', () => {
    // Assembled at run time: no Stripe-shaped secret literal in the repository.
    const key = ['sk', 'test', 'EnvTestKeyNotARealSecretValue'].join('_');
    const liveKey = ['sk', 'live', 'EnvTestKeyNotARealSecretValue'].join('_');
    const whsec = ['whsec', 'EnvTestSigningSecretNotRealAbcd'].join('_');
    const stripe = {
      PAYMENTS_PROVIDER_USD: 'stripe',
      PAYMENTS_STRIPE_SECRET_KEY: key,
      PAYMENTS_STRIPE_WEBHOOK_SECRET: whsec,
    };
    for (const validate of [validateEnv, validateWorkerEnv]) {
      const env = validate({ ...required, NODE_ENV: 'test', ...stripe });
      expect(env.PAYMENTS_PROVIDER_USD).toBe('stripe');
      expect(env.PAYMENTS_STRIPE_MODE).toBeUndefined();
      let message = '';
      try {
        validate({
          ...required,
          NODE_ENV: 'production',
          ...stripe,
          PAYMENTS_STRIPE_MODE: 'live',
          PAYMENTS_STRIPE_SECRET_KEY: liveKey,
        });
      } catch (e) {
        expect(e).toBeInstanceOf(EnvValidationError);
        message = (e as Error).message;
      }
      expect(message).toMatch(/PAYMENTS_STRIPE_PRODUCTION_APPROVED=true/);
      expect(message).not.toContain(liveKey);
      expect(message).not.toContain(whsec);
      // A live key alone (mode left at test) refuses too.
      expect(() =>
        validate({ ...required, NODE_ENV: 'test', ...stripe, PAYMENTS_STRIPE_SECRET_KEY: liveKey }),
      ).toThrow(/PAYMENTS_STRIPE_PRODUCTION_APPROVED=true/);
      expect(() => validate({ ...required, NODE_ENV: 'production', ...stripe })).toThrow(
        /PAYMENTS_STRIPE_MODE=test is not allowed with NODE_ENV=production/,
      );
      expect(
        validate({
          ...required,
          NODE_ENV: 'production',
          ...stripe,
          PAYMENTS_STRIPE_MODE: 'live',
          PAYMENTS_STRIPE_SECRET_KEY: liveKey,
          PAYMENTS_STRIPE_PRODUCTION_APPROVED: 'true',
        }).PAYMENTS_STRIPE_MODE,
      ).toBe('live');
      expect(() =>
        validate({ ...required, NODE_ENV: 'test', PAYMENTS_PROVIDER_USD: 'stripe' }),
      ).toThrow(/PAYMENTS_STRIPE_SECRET_KEY must be set/);
      let keyMessage = '';
      try {
        validate({
          ...required,
          NODE_ENV: 'test',
          ...stripe,
          PAYMENTS_STRIPE_SECRET_KEY: `${key}!`,
        });
      } catch (e) {
        keyMessage = (e as Error).message;
      }
      expect(keyMessage).toMatch(/PAYMENTS_STRIPE_SECRET_KEY/);
      expect(keyMessage).not.toContain(key);
    }
  });

  it('the API has the web app origin for payment return redirects (P9-05)', () => {
    expect(validateEnv(required).WEB_APP_URL).toBe('http://localhost:3000');
    expect(validateEnv({ ...required, WEB_APP_URL: 'https://app.example/' }).WEB_APP_URL).toBe(
      'https://app.example',
    );
    expect(() => validateEnv({ ...required, WEB_APP_URL: 'http://app.example' })).toThrow(
      /WEB_APP_URL/,
    );
  });
});

describe('AI settings (P7-01, ADR-0061)', () => {
  const KEY = 'sk-test-SENTINEL-env-0123456789';

  it('are shared by the API and the worker, with safe defaults', () => {
    for (const env of [validateEnv(required), validateWorkerEnv(required)]) {
      expect(env).toMatchObject({
        AI_TIMEOUT_MS: 30_000,
        AI_MAX_RETRIES: 2,
        AI_REPAIR_INVALID_OUTPUT: false,
      });
      expect(env.AI_PROVIDER).toBeUndefined();
      expect(env.AI_API_KEY).toBeUndefined();
    }
  });

  it('refuse the fake provider in production, by name only', () => {
    for (const validate of [validateEnv, validateWorkerEnv]) {
      expect(() => validate({ ...required, NODE_ENV: 'production', AI_PROVIDER: 'fake' })).toThrow(
        /AI_PROVIDER: AI_PROVIDER=fake is not allowed/,
      );
      expect(
        validate({ ...required, NODE_ENV: 'production', AI_PROVIDER: 'none' }).AI_PROVIDER,
      ).toBe('none');
    }
  });

  it('reject unknown providers and out-of-range values without echoing them', () => {
    let message = '';
    try {
      validateEnv({ ...required, AI_PROVIDER: 'vendor-x', AI_TIMEOUT_MS: '5', AI_API_KEY: KEY });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/AI_PROVIDER/);
    expect(message).toMatch(/AI_TIMEOUT_MS/);
    expect(message).not.toContain('vendor-x');
    expect(message).not.toContain(KEY);
  });

  it('keep the key wrapped: the validated env never serialises it', () => {
    const env = validateEnv({ ...required, AI_API_KEY: KEY });
    expect(JSON.stringify(env)).not.toContain(KEY);
    expect(String(env.AI_API_KEY)).toBe('[redacted]');
    expect(env.AI_API_KEY!.reveal()).toBe(KEY);
  });
});

describe('AI usage settings (P7-02, ADR-0062)', () => {
  it('are shared by the API and the worker, with interim defaults and no budget cap', () => {
    for (const env of [validateEnv(required), validateWorkerEnv(required)]) {
      expect(env).toMatchObject({
        AI_QUOTA_DAILY_REQUESTS: 50,
        AI_QUOTA_DAILY_TOKENS: 100_000,
        AI_QUOTA_MONTHLY_REQUESTS: 1_000,
        AI_QUOTA_MONTHLY_TOKENS: 1_000_000,
        AI_RATE_LIMIT_PER_MINUTE: 10,
        AI_RESERVE_TOKENS: 2_000,
        AI_COST_CURRENCY: 'USD',
      });
      expect(env.AI_BUDGET_MONTHLY_MICROS).toBeUndefined();
    }
  });

  it('accept a zero budget (kill switch) and refuse half a price override by name', () => {
    expect(
      validateEnv({ ...required, AI_BUDGET_MONTHLY_MICROS: '0' }).AI_BUDGET_MONTHLY_MICROS,
    ).toBe(0);
    expect(() => validateEnv({ ...required, AI_PRICE_INPUT_MICROS_PER_MTOK: '7' })).toThrow(
      /AI_PRICE_\*: AI_PRICE_INPUT_MICROS_PER_MTOK and AI_PRICE_OUTPUT_MICROS_PER_MTOK/,
    );
    expect(() => validateEnv({ ...required, AI_RATE_LIMIT_PER_MINUTE: '0' })).toThrow(
      /AI_RATE_LIMIT_PER_MINUTE/,
    );
  });
});

describe('validateWorkerEnv', () => {
  it('applies worker defaults and does not require API-only settings', () => {
    const env = validateWorkerEnv(required);
    expect(env.WORKER_CONCURRENCY).toBe(5);
    expect(env.WORKER_SHUTDOWN_TIMEOUT_MS).toBe(25_000);
    expect(env.QUEUE_PREFIX).toBe('habit:q');
    expect(env).not.toHaveProperty('API_PORT');
    expect(env).not.toHaveProperty('RATE_LIMIT_ENABLED');
  });

  it('coerces and bounds worker settings', () => {
    const env = validateWorkerEnv({
      ...required,
      WORKER_CONCURRENCY: '2',
      WORKER_SHUTDOWN_TIMEOUT_MS: '5000',
    });
    expect(env.WORKER_CONCURRENCY).toBe(2);
    expect(env.WORKER_SHUTDOWN_TIMEOUT_MS).toBe(5000);
    expect(() => validateWorkerEnv({ ...required, WORKER_CONCURRENCY: '0' })).toThrow(
      /WORKER_CONCURRENCY/,
    );
    expect(() => validateWorkerEnv({ ...required, WORKER_SHUTDOWN_TIMEOUT_MS: '10' })).toThrow(
      /WORKER_SHUTDOWN_TIMEOUT_MS/,
    );
  });

  it('requires the same connection settings as the API', () => {
    expect(() => validateWorkerEnv({})).toThrow(/DATABASE_URL[\s\S]*REDIS_URL/);
  });
});

describe('Web Push settings (P8-05, ADR-0071)', () => {
  const PUB = `B${'A'.repeat(86)}`;
  const PRIV = 'C'.repeat(43);

  it('are optional (push unavailable), shared by the API and the worker', () => {
    const env = validateEnv(required);
    expect(env.VAPID_PUBLIC_KEY).toBeUndefined();
    expect(env.VAPID_PRIVATE_KEY).toBeUndefined();
    expect(validateWorkerEnv(required).VAPID_SUBJECT).toBeUndefined();
  });

  it('need all three together and never echo the private key', () => {
    const env = validateEnv({
      ...required,
      VAPID_PUBLIC_KEY: PUB,
      VAPID_PRIVATE_KEY: PRIV,
      VAPID_SUBJECT: 'mailto:ops@example.com',
    });
    expect(String(env.VAPID_PRIVATE_KEY)).toBe('[redacted]');
    expect(env.VAPID_PRIVATE_KEY?.reveal()).toBe(PRIV);
    expect(JSON.stringify(env)).not.toContain(PRIV);
    let message = '';
    try {
      validateEnv({ ...required, VAPID_PRIVATE_KEY: PRIV });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('VAPID_*');
    expect(message).not.toContain(PRIV);
    expect(() =>
      validateEnv({ ...required, VAPID_PUBLIC_KEY: 'short', VAPID_PRIVATE_KEY: PRIV }),
    ).toThrow(/VAPID_PUBLIC_KEY/);
    expect(() =>
      validateEnv({
        ...required,
        VAPID_PUBLIC_KEY: PUB,
        VAPID_PRIVATE_KEY: PRIV,
        VAPID_SUBJECT: 'ops@example.com',
      }),
    ).toThrow(/VAPID_SUBJECT/);
  });

  it('allow the extra test push origin only with NODE_ENV=test', () => {
    expect(
      validateEnv({
        ...required,
        NODE_ENV: 'test',
        PUSH_TEST_ENDPOINT_ORIGIN: 'http://127.0.0.1:4555/',
      }).PUSH_TEST_ENDPOINT_ORIGIN,
    ).toBe('http://127.0.0.1:4555');
    expect(() =>
      validateEnv({
        ...required,
        NODE_ENV: 'production',
        PUSH_TEST_ENDPOINT_ORIGIN: 'http://127.0.0.1:4555',
      }),
    ).toThrow(/PUSH_TEST_ENDPOINT_ORIGIN/);
  });
});
