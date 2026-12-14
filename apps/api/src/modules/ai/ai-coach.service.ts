import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { AiMessage as ProviderMessage } from '@habit/ai';
import {
  AI_COACH_LIMITS,
  AI_CONTEXT_SOURCE_DEFAULTS,
  type AiContextPreview,
  type AiContextSources,
  type AiConversationDetail,
  type AiConversationMessage,
  type AiConversationSummary,
  type AiMessageExchange,
  type AiSettings,
} from '@habit/shared-types';
import type {
  AiConversationCreateRequest,
  AiConversationUpdateRequest,
  AiMessageSendRequest,
  AiSettingsSaveRequest,
} from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type {
  AiConversation as ConversationRow,
  AiMessage as MessageRow,
  AiSettings as SettingsRow,
} from '../../generated/prisma/client.js';
import { buildCoachContext, estimateTokens, type CoachContext } from './ai-coach-context.js';
import { AiCoachDataLoader } from './ai-coach-data.js';
import { AiGateway } from './ai-gateway.js';
import { AiPromptService } from './ai-prompts.service.js';
import { AiToolActionsService } from './ai-tool-actions.service.js';

/** The user has not opted in to the AI coach (→ 403 `AI_DISABLED`). */
export class AiCoachDisabledError extends Error {
  override readonly name = 'AiCoachDisabledError';
}
/** Not one of the user's conversations (→ 404, same as missing). */
export class AiConversationNotFoundError extends Error {
  override readonly name = 'AiConversationNotFoundError';
}
/** A conversation or message cap was reached (→ 409 `CONFLICT`). */
export class AiCoachLimitError extends Error {
  override readonly name = 'AiCoachLimitError';
  constructor(readonly limit: 'conversations' | 'messages') {
    super(limit);
  }
}

/** Prompt keys of the coach's system prompt, per conversation locale (seeded by the migration). */
export const COACH_PROMPT_KEYS = { en: 'coach.system.en', fa: 'coach.system.fa' } as const;

const MESSAGE_CONTENT_MAX = 8000;

function sourcesOf(row: SettingsRow | null): AiContextSources {
  if (!row) return { ...AI_CONTEXT_SOURCE_DEFAULTS };
  return {
    habits: row.sourceHabits,
    tasksGoals: row.sourceTasksGoals,
    focus: row.sourceFocus,
    insights: row.sourceInsights,
    mood: row.sourceMood,
    journal: row.sourceJournal,
  };
}

function sourceColumns(sources: Partial<AiContextSources>) {
  return {
    ...(sources.habits !== undefined ? { sourceHabits: sources.habits } : {}),
    ...(sources.tasksGoals !== undefined ? { sourceTasksGoals: sources.tasksGoals } : {}),
    ...(sources.focus !== undefined ? { sourceFocus: sources.focus } : {}),
    ...(sources.insights !== undefined ? { sourceInsights: sources.insights } : {}),
    ...(sources.mood !== undefined ? { sourceMood: sources.mood } : {}),
    ...(sources.journal !== undefined ? { sourceJournal: sources.journal } : {}),
  };
}

function toSummary(row: ConversationRow): AiConversationSummary {
  return {
    id: row.id,
    title: row.title,
    locale: row.locale,
    messageCount: row.messageCount,
    archived: row.archivedAt !== null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toMessage(row: MessageRow): AiConversationMessage {
  return {
    id: row.id,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: row.content,
    promptKey: row.promptKey,
    promptVersion: row.promptVersion,
    createdAt: row.createdAt.toISOString(),
  };
}

const lockConversations = (tx: DatabaseTransaction, userId: string) =>
  tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`ai_coach:${userId}`}))`;

/**
 * The AI coach (backlog P7-03, ADR-0063): the per-user opt-in and context-source toggles,
 * conversations and messages, and the context preview. Every query is owner-scoped; another
 * user's conversation answers exactly like a missing one. A message is sent only while the user
 * has opted in, always through `AiGateway.run(…, 'coach_chat')` (kill switch, rate limit, quota,
 * usage ledger), and the question and answer are stored together only when the call succeeded.
 * Message content is never logged.
 */
@Injectable()
export class AiCoachService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AiGateway,
    private readonly prompts: AiPromptService,
    private readonly loader: AiCoachDataLoader,
    private readonly toolActions: AiToolActionsService,
  ) {}

  /** Clock seam for tests. */
  protected now(): Date {
    return new Date();
  }

  // ---- settings -------------------------------------------------------------------------------

  async settings(userId: string): Promise<AiSettings> {
    const [row, conversationCount, available] = await Promise.all([
      this.prisma.aiSettings.findUnique({ where: { userId } }),
      this.prisma.aiConversation.count({ where: { userId } }),
      this.gateway.available(),
    ]);
    return {
      enabled: row?.enabled ?? false,
      consentedAt: row?.consentedAt?.toISOString() ?? null,
      sources: sourcesOf(row),
      conversationCount,
      available,
    };
  }

  async saveSettings(userId: string, body: AiSettingsSaveRequest): Promise<AiSettings> {
    const now = this.now();
    await this.prisma.$transaction(async (tx) => {
      const toggles = sourceColumns(body.sources ?? {});
      const state =
        body.enabled === true
          ? { enabled: true, consentedAt: now }
          : body.enabled === false
            ? { enabled: false }
            : {};
      await tx.aiSettings.upsert({
        where: { userId },
        create: { userId, ...toggles, ...state },
        update: { ...toggles, ...state },
      });
      if (body.enabled === false && body.deleteHistory === true) {
        await lockConversations(tx, userId);
        await tx.aiConversation.deleteMany({ where: { userId } });
      }
    });
    return this.settings(userId);
  }

  private async requireEnabled(userId: string): Promise<SettingsRow> {
    const row = await this.prisma.aiSettings.findUnique({ where: { userId } });
    if (!row?.enabled) throw new AiCoachDisabledError();
    return row;
  }

  // ---- context ---------------------------------------------------------------------------------

  private async context(userId: string, sources: AiContextSources, now: Date) {
    const window = await this.loader.window(userId, now);
    const data = await this.loader.load(userId, sources, window, now);
    return { window, context: buildCoachContext({ sources, window, data }) };
  }

  /** "What the coach sees": the exact data block a message would send now (works while off). */
  async preview(userId: string): Promise<AiContextPreview> {
    const row = await this.prisma.aiSettings.findUnique({ where: { userId } });
    const sources = sourcesOf(row);
    const { window, context } = await this.context(userId, sources, this.now());
    return {
      enabled: row?.enabled ?? false,
      sources,
      window: { from: window.from, to: window.to },
      sections: context.sections,
      text: context.text,
      estimatedTokens: context.estimatedTokens,
      budgetTokens: context.budgetTokens,
      truncated: context.truncated,
    };
  }

  // ---- conversations ---------------------------------------------------------------------------

  async list(userId: string): Promise<{ items: AiConversationSummary[] }> {
    const rows = await this.prisma.aiConversation.findMany({
      where: { userId },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: AI_COACH_LIMITS.conversationsMax,
    });
    return { items: rows.map(toSummary) };
  }

  async create(userId: string, body: AiConversationCreateRequest): Promise<AiConversationSummary> {
    await this.requireEnabled(userId);
    const locale =
      body.locale ??
      (await this.prisma.userPreference.findUnique({ where: { userId }, select: { locale: true } }))
        ?.locale ??
      'en';
    const row = await this.prisma.$transaction(async (tx) => {
      await lockConversations(tx, userId);
      const count = await tx.aiConversation.count({ where: { userId } });
      if (count >= AI_COACH_LIMITS.conversationsMax) throw new AiCoachLimitError('conversations');
      return tx.aiConversation.create({ data: { userId, title: body.title, locale } });
    });
    return toSummary(row);
  }

  private async owned(userId: string, id: string): Promise<ConversationRow> {
    const row = await this.prisma.aiConversation.findFirst({ where: { id, userId } });
    if (!row) throw new AiConversationNotFoundError();
    return row;
  }

  async get(userId: string, id: string): Promise<AiConversationDetail> {
    const row = await this.owned(userId, id);
    const messages = await this.prisma.aiMessage.findMany({
      where: { conversationId: id, userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: AI_COACH_LIMITS.messagesPerConversationMax,
    });
    return { ...toSummary(row), messages: messages.map(toMessage) };
  }

  async update(
    userId: string,
    id: string,
    body: AiConversationUpdateRequest,
  ): Promise<AiConversationSummary> {
    const row = await this.owned(userId, id);
    const updated = await this.prisma.aiConversation.update({
      where: { id: row.id },
      data: {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.archived !== undefined
          ? { archivedAt: body.archived ? (row.archivedAt ?? this.now()) : null }
          : {}),
      },
    });
    return toSummary(updated);
  }

  /** Hard delete: the conversation and its messages are gone for good. */
  async remove(userId: string, id: string): Promise<void> {
    const { count } = await this.prisma.aiConversation.deleteMany({ where: { id, userId } });
    if (count === 0) throw new AiConversationNotFoundError();
  }

  /** Deletes every conversation of the user (works whether the coach is on or off). */
  async removeAll(userId: string): Promise<{ deleted: number }> {
    const { count } = await this.prisma.aiConversation.deleteMany({ where: { userId } });
    return { deleted: count };
  }

  // ---- messages --------------------------------------------------------------------------------

  async send(userId: string, id: string, body: AiMessageSendRequest): Promise<AiMessageExchange> {
    const settings = await this.requireEnabled(userId);
    const conversation = await this.owned(userId, id);
    const max = AI_COACH_LIMITS.messagesPerConversationMax;
    if (conversation.messageCount + 2 > max) throw new AiCoachLimitError('messages');

    const now = this.now();
    const sources = sourcesOf(settings);
    const { window, context } = await this.context(userId, sources, now);
    // P7-04 (ADR-0064): only the allowlisted tools of the sources the user shares are offered.
    const tools = this.toolActions.toolsFor(sources);
    const prompt = await this.prompts.render(COACH_PROMPT_KEYS[conversation.locale], {
      today: window.to,
    });
    const history = (
      await this.prisma.aiMessage.findMany({
        where: { conversationId: id, userId, role: { in: ['user', 'assistant'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: AI_COACH_LIMITS.historyMessages,
      })
    ).reverse();
    const messages = coachMessages(prompt.text, context, history, body.content);
    const requestId = body.requestId ?? randomUUID();
    const estimatedTokens =
      estimateTokens(messages.map((m) => m.content).join('')) + AI_COACH_LIMITS.maxOutputTokens;

    const result = await this.gateway.run(
      {
        userId,
        feature: 'coach_chat',
        requestId,
        prompt: { key: prompt.key, version: prompt.version },
        estimatedTokens,
      },
      (provider) =>
        provider.chat(messages, {
          purpose: 'coach.chat',
          maxOutputTokens: AI_COACH_LIMITS.maxOutputTokens,
          ...(tools.length ? { tools } : {}),
        }),
    );
    const usage = await this.prisma.aiUsageEvent.findUnique({
      where: { userId_requestId: { userId, requestId } },
      select: { id: true },
    });
    const answer = Array.from(result.text.trim()).slice(0, MESSAGE_CONTENT_MAX).join('') || '…';
    // Tool calls are checked (allowlist, toggles, caps, ownership) before anything is stored;
    // write tools only become proposals, read tools have run as the user.
    const { accepted, refused } = await this.toolActions.accept(userId, sources, result.toolCalls);

    return this.prisma.$transaction(async (tx) => {
      await lockConversations(tx, userId);
      const current = await tx.aiConversation.findFirst({ where: { id, userId } });
      if (!current) throw new AiConversationNotFoundError();
      if (current.messageCount + 2 > max) throw new AiCoachLimitError('messages');
      const stamp = this.now();
      const userMessage = await tx.aiMessage.create({
        data: { userId, conversationId: id, role: 'user', content: body.content, createdAt: stamp },
      });
      const assistantMessage = await tx.aiMessage.create({
        data: {
          userId,
          conversationId: id,
          role: 'assistant',
          content: answer,
          promptKey: prompt.key,
          promptVersion: prompt.version,
          usageEventId: usage?.id ?? null,
          createdAt: new Date(stamp.getTime() + 1),
        },
      });
      const updated = await tx.aiConversation.update({
        where: { id },
        data: { messageCount: { increment: 2 } },
      });
      const toolActions = await this.toolActions.record(
        tx,
        userId,
        id,
        assistantMessage.id,
        accepted,
      );
      return {
        conversation: toSummary(updated),
        userMessage: toMessage(userMessage),
        assistantMessage: toMessage(assistantMessage),
        toolActions,
        refusedToolCalls: refused,
      };
    });
  }
}

/**
 * The provider messages of one coach turn: the versioned system prompt (instructions only), the
 * context as a **separate** system message made of delimited data blocks, the recent history, then
 * the new user message. User data is never interpolated into the instructions.
 */
export function coachMessages(
  systemPrompt: string,
  context: CoachContext,
  history: readonly Pick<MessageRow, 'role' | 'content'>[],
  content: string,
): ProviderMessage[] {
  return [
    { role: 'system', content: systemPrompt },
    { role: 'system', content: context.text },
    ...history.map((m): ProviderMessage => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
    { role: 'user', content },
  ];
}
