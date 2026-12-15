// Platform API conventions (backlog P1-05): error envelope, validation, pagination, request ids.
export {
  AllExceptionsFilter,
  mapException,
  type MappedError,
} from './errors/all-exceptions.filter.js';
export { ApiException, codeForStatus } from './errors/api-exception.js';
export {
  SERVER_ERROR_METHODS,
  SERVER_ERROR_RECORDER,
  routeTemplateOf,
  serverErrorEventOf,
  type ServerErrorEvent,
  type ServerErrorMethod,
  type ServerErrorRecorder,
} from './errors/server-error-recorder.js';
export {
  SECURITY_SIGNAL_DETAIL,
  SECURITY_SIGNAL_RECORDER,
  SECURITY_SIGNAL_TYPES,
  isSecuritySignalType,
  signalDetailOf,
  type SecuritySignal,
  type SecuritySignalRecorder,
  type SecuritySignalType,
} from './security/security-signal-recorder.js';
export { ipNetworkPrefix } from './request/ip-prefix.js';
export {
  decodeCursor,
  encodeCursor,
  paginate,
  sortSchema,
  type SortDirection,
  type SortField,
} from './pagination/pagination.js';
export * from './logging/index.js';
export {
  REQUEST_ID_HEADER,
  currentRequestContext,
  currentRequestId,
  setRequestAdminSession,
  setRequestClient,
  setRequestUserId,
  resolveRequestId,
  runWithRequestContext,
  type RequestContext,
} from './request/request-context.js';
export { requestIdMiddleware, type RequestWithId } from './request/request-id.middleware.js';
export {
  ZodValidationPipe,
  toValidationIssues,
  validationFailed,
} from './validation/zod-validation.pipe.js';
export { IDEMPOTENT_METADATA, Idempotent, isIdempotentRoute } from './idempotency/idempotent.js';
