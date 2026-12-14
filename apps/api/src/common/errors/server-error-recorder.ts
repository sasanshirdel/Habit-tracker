/**
 * The error view's capture point (backlog P10-12 part 2, ADR-0093).
 *
 * The global exception filter hands every **unexpected** server error (a 5xx that is not one of
 * the known states such as `NOT_READY` or `QUEUE_UNAVAILABLE`) to the provider registered under
 * {@link SERVER_ERROR_RECORDER}, when the app has one (the system module stores it; apps built
 * without it record nothing). The platform defines only the contract and the pure, unit-tested
 * reduction of an error to identifiers ({@link serverErrorEventOf}); it never imports the module
 * that stores it (ADR-0006, ADR-0016).
 *
 * What an event can hold — and nothing else: the request id, the HTTP method, the matched **route
 * template** (e.g. `/api/v1/habits/:id`, never the concrete URL or its query string), the status,
 * the API error code, the class name of what was thrown and an optional identifier-like driver /
 * library error code (e.g. `P2034`, `ECONNREFUSED`). Never a message, stack trace, body, header,
 * client address or user / session id: messages and stacks can echo input or personal data.
 */
export const SERVER_ERROR_RECORDER = Symbol('SERVER_ERROR_RECORDER');

export const SERVER_ERROR_METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'OTHER',
] as const;
export type ServerErrorMethod = (typeof SERVER_ERROR_METHODS)[number];

export interface ServerErrorEvent {
  readonly requestId: string;
  readonly method: ServerErrorMethod;
  readonly route: string | null;
  readonly status: number;
  readonly code: string;
  readonly errorClass: string | null;
  readonly errorCode: string | null;
}

/** Stores server error events. Must never throw and never delay the response. */
export interface ServerErrorRecorder {
  record(event: ServerErrorEvent): void;
}

// The same bounds as the table's CHECK constraints (migration 20270116090000).
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROUTE = /^\/[A-Za-z0-9/:_.*-]{0,199}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ERROR_CLASS = /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/;
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,40}$/;

/** The parts of an Express request the reduction reads. */
export interface ServerErrorRequest {
  readonly method?: string;
  readonly baseUrl?: string;
  readonly route?: { readonly path?: unknown } | undefined;
}

function methodOf(raw: string | undefined): ServerErrorMethod {
  const upper = (raw ?? '').toUpperCase();
  return (SERVER_ERROR_METHODS as readonly string[]).includes(upper)
    ? (upper as ServerErrorMethod)
    : 'OTHER';
}

/** The matched route template, or null (no route matched, or not a plain template). */
export function routeTemplateOf(req: ServerErrorRequest): string | null {
  const path = req.route?.path;
  if (typeof path !== 'string') return null;
  const full = `${typeof req.baseUrl === 'string' ? req.baseUrl : ''}${path}`;
  return ROUTE.test(full) ? full : null;
}

function errorClassOf(exception: unknown): string | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const name = (exception as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === 'string' && ERROR_CLASS.test(name) ? name : null;
}

function errorCodeOf(exception: unknown): string | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const code = (exception as { code?: unknown }).code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : null;
}

/**
 * Reduces an unexpected error to a storable event, or `null` when it is not a 5xx or the request
 * id is unusable. Pure; reads no message, stack, body, header, query or address.
 */
export function serverErrorEventOf(
  exception: unknown,
  req: ServerErrorRequest,
  mapped: { readonly status: number; readonly code: string },
  requestId: string,
): ServerErrorEvent | null {
  if (mapped.status < 500 || mapped.status > 599) return null;
  if (!REQUEST_ID.test(requestId) || !CODE.test(mapped.code)) return null;
  return {
    requestId,
    method: methodOf(req.method),
    route: routeTemplateOf(req),
    status: mapped.status,
    code: mapped.code,
    errorClass: errorClassOf(exception),
    errorCode: errorCodeOf(exception),
  };
}
