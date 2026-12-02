import { z } from 'zod';
import { AiError } from './errors.js';
import type { AiRawToolCall, AiTool, AiToolCall, AiToolSpec } from './types.js';

/** Tool and output-schema names: what every provider accepts. */
export const AI_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * Declares a tool the model may call (ADR-0061 §2.3). The Zod schema is both the JSON Schema sent to
 * the provider and the validator of every call the provider returns. Tools here only *describe*
 * calls; executing one (with authorization and, for writes, user confirmation — PRD §3.8) is the
 * caller's job (P7-05).
 */
export function defineTool<N extends string, S extends z.ZodType>(tool: {
  name: N;
  description: string;
  args: S;
}): AiTool<N, S> {
  if (!AI_NAME_PATTERN.test(tool.name)) throw new TypeError(`Invalid AI tool name "${tool.name}".`);
  return Object.freeze({ ...tool });
}

export function toolSpec(tool: AiTool): AiToolSpec {
  return {
    name: tool.name,
    description: tool.description,
    parameters: jsonSchemaOf(tool.args),
  };
}

export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' }) as Record<
    string,
    unknown
  >;
}

/** Issue paths and codes only — never the offending values (they are model output). */
export function safeIssues(error: z.ZodError): { path: string; code: string }[] {
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path.map(String).join('.') || '(root)',
    code: issue.code,
  }));
}

/**
 * Validates the tool calls a provider returned against the offered tools: the tool must exist,
 * the arguments must be JSON and must pass the tool's schema. Any violation → `AI_INVALID_OUTPUT`.
 */
export function validateToolCalls(
  provider: string,
  tools: readonly AiTool[],
  calls: readonly AiRawToolCall[],
): AiToolCall[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return calls.map((call, index) => {
    const tool = byName.get(call.name);
    if (!tool) {
      throw new AiError('AI_INVALID_OUTPUT', {
        provider,
        details: { reason: 'unknown_tool', index },
      });
    }
    let raw: unknown;
    try {
      raw = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments);
    } catch {
      throw new AiError('AI_INVALID_OUTPUT', {
        provider,
        details: { reason: 'tool_arguments_not_json', tool: tool.name, index },
      });
    }
    const parsed = tool.args.safeParse(raw);
    if (!parsed.success) {
      throw new AiError('AI_INVALID_OUTPUT', {
        provider,
        details: {
          reason: 'tool_arguments_invalid',
          tool: tool.name,
          index,
          issues: safeIssues(parsed.error),
        },
      });
    }
    return { id: call.id, name: tool.name, args: parsed.data };
  });
}
