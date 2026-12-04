import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Raw request body capture for signed webhooks (backlog P9-07, ADR-0078 §1). A signature is
 * computed over the exact bytes a provider sent, so these routes must never see re-serialised
 * JSON. Mounted by `configureApp` on the webhook path prefix only, **before** the JSON parser;
 * it reads the body as UTF-8 text into {@link rawBodyOf} and marks the request as parsed
 * (`_body`), so the JSON parser leaves it alone. Bounded: more than `limitBytes` → 413
 * `PAYLOAD_TOO_LARGE` (the error is shaped like body-parser's, so the global filter maps it).
 * The text is never logged.
 */
const rawBodies = new WeakMap<IncomingMessage, string>();

export function rawBodyOf(req: IncomingMessage): string | undefined {
  return rawBodies.get(req);
}

interface BodyParserLikeError extends Error {
  type: string;
  status: number;
  expose: boolean;
}

function parserError(type: string, status: number, message: string): BodyParserLikeError {
  return Object.assign(new Error(message), { type, status, expose: true });
}

export function rawBodyMiddleware(limitBytes: number) {
  return (
    req: IncomingMessage & { _body?: boolean; body?: unknown },
    _res: ServerResponse,
    next: (error?: unknown) => void,
  ): void => {
    if (req.method !== 'POST') {
      next();
      return;
    }
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > limitBytes) {
      req.resume();
      next(parserError('entity.too.large', 413, 'request entity too large'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > limitBytes) {
        failed = true;
        next(parserError('entity.too.large', 413, 'request entity too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (failed) return;
      failed = true;
      next(parserError('request.aborted', 400, 'request aborted'));
    });
    req.on('end', () => {
      if (failed) return;
      rawBodies.set(req, Buffer.concat(chunks).toString('utf8'));
      req._body = true; // body-parser: "already parsed", skip
      req.body = {};
      next();
    });
  };
}
