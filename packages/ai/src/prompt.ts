/**
 * Prompt templates (ADR-0061 §6). A template is plain text with `{{name}}` placeholders. Rendering
 * is a single literal substitution pass — no expressions, no helpers, no `eval`/`Function`, no
 * nested lookups — so a value can never inject another placeholder or code. Every placeholder must
 * be given and every given variable must be used (typos fail loudly).
 */
export const PROMPT_KEY_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
export const PROMPT_KEY_MAX = 64;
export const PROMPT_TEMPLATE_MAX = 20_000;

const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}/g;

export type PromptErrorCode =
  | 'PROMPT_NOT_FOUND'
  | 'PROMPT_KEY_INVALID'
  | 'PROMPT_TEMPLATE_INVALID'
  | 'PROMPT_VARIABLE_MISSING'
  | 'PROMPT_VARIABLE_UNKNOWN';

export class AiPromptError extends Error {
  override readonly name = 'AiPromptError';
  constructor(
    readonly code: PromptErrorCode,
    /** Variable names or a reason — never values. */
    readonly names: readonly string[] = [],
  ) {
    super(`${code}${names.length ? `: ${names.join(', ')}` : ''}`);
  }
}

export type PromptVariables = Readonly<Record<string, string | number>>;

/** The placeholders of a template in first-use order; throws on malformed braces. */
export function templateVariables(template: string): string[] {
  if (template.length > PROMPT_TEMPLATE_MAX) {
    throw new AiPromptError('PROMPT_TEMPLATE_INVALID', ['too_long']);
  }
  const names: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    if (!names.includes(match[1]!)) names.push(match[1]!);
  }
  const rest = template.replace(PLACEHOLDER, '');
  if (rest.includes('{{') || rest.includes('}}')) {
    throw new AiPromptError('PROMPT_TEMPLATE_INVALID', ['unbalanced_braces']);
  }
  return names;
}

export function renderPrompt(template: string, variables: PromptVariables = {}): string {
  const names = templateVariables(template);
  const missing = names.filter((name) => !Object.hasOwn(variables, name));
  if (missing.length) throw new AiPromptError('PROMPT_VARIABLE_MISSING', missing);
  const unknown = Object.keys(variables).filter((name) => !names.includes(name));
  if (unknown.length) throw new AiPromptError('PROMPT_VARIABLE_UNKNOWN', unknown);
  return template.replace(PLACEHOLDER, (_whole, name: string) => String(variables[name]));
}
