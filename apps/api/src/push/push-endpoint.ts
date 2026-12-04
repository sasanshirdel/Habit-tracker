/**
 * Push endpoint allow-list (backlog P8-05, ADR-0071). A subscription's endpoint is a URL the
 * **browser** gives us and the server later POSTs to, so it is an SSRF vector: only the known
 * push services are accepted, over https on the default port, without credentials. Checked when a
 * subscription is stored **and** again before every send; redirects are never followed.
 */

/** Exact hosts. */
const EXACT_HOSTS = new Set(['fcm.googleapis.com', 'web.push.apple.com']);
/** Hosts under these suffixes (a label before the dot is required). */
const HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

export const PUSH_ENDPOINT_MAX_LENGTH = 1024;

export interface EndpointPolicy {
  /** Tests only (`PUSH_TEST_ENDPOINT_ORIGIN`): one more origin, http allowed. */
  extraOrigin?: string | undefined;
}

function isKnownPushHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (EXACT_HOSTS.has(host)) return true;
  return HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

/** The parsed endpoint when it is allowed, else `null`. */
export function allowedPushEndpoint(endpoint: string, policy: EndpointPolicy = {}): URL | null {
  if (endpoint.length === 0 || endpoint.length > PUSH_ENDPOINT_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (policy.extraOrigin !== undefined && url.origin === policy.extraOrigin) return url;
  if (url.protocol !== 'https:' || url.port !== '') return null;
  return isKnownPushHost(url.hostname) ? url : null;
}

/** Host only, for the data export and the device list (the full endpoint is a capability URL). */
export function pushServiceHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return 'unknown';
  }
}
