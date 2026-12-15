/**
 * Sends the browser to a provider-hosted page (checkout or billing portal) in the same tab
 * (ADR-0082: the page is short-lived and never stored). Its own module so tests can replace it.
 */
export function goToProvider(url: string): void {
  window.location.assign(url);
}
