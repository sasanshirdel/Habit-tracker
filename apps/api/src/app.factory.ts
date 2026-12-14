import { Logger, type INestApplication, type LoggerService } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { AllExceptionsFilter } from './common/errors/all-exceptions.filter.js';
import {
  SERVER_ERROR_RECORDER,
  type ServerErrorRecorder,
} from './common/errors/server-error-recorder.js';
import { accessLogMiddleware } from './common/logging/access-log.middleware.js';
import { createLogger } from './common/logging/json-logger.js';
import { rawBodyMiddleware } from './common/request/raw-body.middleware.js';
import { requestIdMiddleware } from './common/request/request-id.middleware.js';
import { corsDelegate, securityHeadersMiddleware } from './common/security/security-headers.js';
import { apiDocsEnabled, type Env } from './config/env.js';
import { registerApiDocs } from './openapi/openapi.route.js';

export const API_PREFIX = 'api/v1';
/** JSON body size limit; larger bodies → 413 `PAYLOAD_TOO_LARGE`. */
export const JSON_BODY_LIMIT = '100kb';
/** Payment webhook routes (P9-07, ADR-0078): raw body kept for signatures, ≤ 64 KiB. */
export const WEBHOOK_PATH_PREFIX = 'billing/webhooks';
export const WEBHOOK_BODY_LIMIT_BYTES = 64 * 1024;
/** Admin API (P10-01, ADR-0083): `/api/v1/admin/*`, CORS from `ADMIN_CORS_ORIGINS` only. */
export const ADMIN_PATH_PREFIX = 'admin';

/**
 * Applies the global HTTP conventions (backlog P1-05) to an app. Shared by `createApp` and by
 * tests that mount extra controllers, so both behave identically:
 * 1. security headers (P1-08) on every response, including errors, 404s and 429s;
 * 2. request id (so every later step, including body-parse errors and 404s, has one);
 * 3. access log (P1-07): one structured line per request, inside the request context;
 * 4. CORS (P1-08): exact allow-list from `CORS_ORIGINS`; under `/api/v1/admin` from
 *    `ADMIN_CORS_ORIGINS` instead (P10-01);
 * 5. JSON body parser (registered after them — Nest's built-in parser is disabled for this),
 *    except under `/api/v1/billing/webhooks/`, where the raw body is captured instead (P9-07);
 * 6. global exception filter → `{ error: { code, message, details?, requestId } }`; unexpected
 *    5xx are also handed to the server-error recorder when the root module provides one (the
 *    system module does — admin error view, ADR-0093);
 * 7. OpenAPI document at `/api/docs/openapi.json` when `apiDocsEnabled`, else 404 there (P1-06,
 *    ADR-0012).
 * Validation is per parameter with `ZodValidationPipe` (ADR-0009); rate limiting is a global
 * guard (`RateLimitModule`, ADR-0011) and so runs after routing, before handlers.
 * The root module must provide `ConfigService` (AppModule does).
 */
export function configureApp(app: NestExpressApplication): void {
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  // Do not advertise the server stack.
  app.disable('x-powered-by');
  // Client address for rate limiting: trust exactly TRUST_PROXY hops of X-Forwarded-For (0: none).
  const trustProxy = config.get('TRUST_PROXY', { infer: true });
  app.set('trust proxy', trustProxy === 0 ? false : trustProxy);
  app.use(securityHeadersMiddleware);
  app.use(requestIdMiddleware);
  app.use(accessLogMiddleware);
  app.enableCors(
    corsDelegate(config.get('CORS_ORIGINS', { infer: true }), {
      pathPrefix: `/${API_PREFIX}/${ADMIN_PATH_PREFIX}`,
      origins: config.get('ADMIN_CORS_ORIGINS', { infer: true }),
    }),
  );
  app.use(`/${API_PREFIX}/${WEBHOOK_PATH_PREFIX}`, rawBodyMiddleware(WEBHOOK_BODY_LIMIT_BYTES));
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  app.useGlobalFilters(
    new AllExceptionsFilter(app.get(HttpAdapterHost), serverErrorRecorderOf(app)),
  );
  app.setGlobalPrefix(API_PREFIX);
  const nodeEnv = config.get('NODE_ENV', { infer: true });
  const docsEnabled = apiDocsEnabled({
    API_DOCS_ENABLED: config.get('API_DOCS_ENABLED', { infer: true }),
    NODE_ENV: nodeEnv,
  });
  registerApiDocs(app, API_PREFIX, { enabled: docsEnabled });
  if (docsEnabled && nodeEnv === 'production') {
    new Logger('OpenApi').warn(
      'API docs are served in production (API_DOCS_ENABLED=true): /api/docs/openapi.json is public.',
    );
  }
  app.enableShutdownHooks();
}

/** The app's server-error recorder (ADR-0093), when its root module provides one. */
function serverErrorRecorderOf(app: NestExpressApplication): ServerErrorRecorder | undefined {
  try {
    return app.get<ServerErrorRecorder>(SERVER_ERROR_RECORDER, { strict: false });
  } catch {
    return undefined; // apps built without the system module record nothing
  }
}

export interface CreateAppOptions {
  /** Defaults to the structured JSON logger configured from the environment (P1-07). */
  logger?: LoggerService;
}

/** Builds the app with the global settings shared by runtime and tests. */
export async function createApp(
  rootModule: Parameters<typeof NestFactory.create>[0] = AppModule,
  options: CreateAppOptions = {},
): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(rootModule, {
    // Installed as Nest's logger, so every `new Logger(Context)` writes structured, redacted JSON.
    logger: options.logger ?? createLogger('api'),
    bodyParser: false,
  });
  configureApp(app);
  return app;
}
