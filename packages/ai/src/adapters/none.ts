import { AiError } from '../errors.js';
import type { AiAdapter, AiAdapterResponse } from '../types.js';

/**
 * `AI_PROVIDER=none` — the production default until the owner chooses a provider (ADR-0061 §4,
 * ROADMAP decision #51). Every call fails with a non-retryable `AI_UNAVAILABLE`; nothing is sent
 * anywhere and the request is not read.
 */
export class NoneAiAdapter implements AiAdapter {
  readonly name = 'none';
  readonly enabled = false;
  readonly defaultModel = null;

  generate(): Promise<AiAdapterResponse> {
    return Promise.reject(
      new AiError('AI_UNAVAILABLE', {
        provider: this.name,
        retryable: false,
        details: { reason: 'disabled' },
      }),
    );
  }
}
