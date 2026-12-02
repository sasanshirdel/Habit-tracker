/**
 * AI status (backlog P7-01, ADR-0061): whether AI features can run on this deployment. Carries no
 * key, model or configuration detail beyond the provider id (`none` = AI off).
 */
export interface AiStatusResponse {
  /** False with the `none` provider (the production default until the owner picks a provider). */
  enabled: boolean;
  /** Provider id from the server config (`none`, `fake`; a vendor id once one is added). */
  provider: string;
}
