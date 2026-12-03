'use client';

import type {
  AiConversationDetail,
  AiConversationList,
  AiConversationSummary,
  AiMessageExchange,
  AiToolAction,
  AiToolActionList,
} from '@habit/shared-types';
import type { AiConversationUpdateInput } from '@habit/shared-validation';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { aiKey } from './queries';

/**
 * Data layer of the AI coach screen (backlog P7-05, ADR-0065) over the conversation API
 * (ADR-0063) and the tool actions (ADR-0064). UX only: the API enforces the opt-in, the quotas and
 * the confirmation; the browser never talks to an AI provider.
 */

const conversationsKey = ['ai', 'conversations'] as const;
const conversationKey = (id: string) => ['ai', 'conversation', id] as const;
const actionsKey = (conversationId: string) => ['ai', 'tool-actions', conversationId] as const;

export function useConversations(enabled = true) {
  return useQuery({
    queryKey: conversationsKey,
    queryFn: ({ signal }) => api.get<AiConversationList>('/ai/conversations', { signal }),
    enabled,
  });
}

export function useConversation(id: string | null) {
  return useQuery({
    queryKey: conversationKey(id ?? ''),
    queryFn: ({ signal }) =>
      api.get<AiConversationDetail>(`/ai/conversations/${encodeURIComponent(id!)}`, { signal }),
    enabled: id !== null,
  });
}

/** Every action of one conversation (newest first, ≤ 100): open proposals and their outcomes. */
export function useToolActions(conversationId: string | null) {
  return useQuery({
    queryKey: actionsKey(conversationId ?? ''),
    queryFn: ({ signal }) =>
      api.get<AiToolActionList>(
        `/ai/tool-actions?conversationId=${encodeURIComponent(conversationId!)}`,
        { signal },
      ),
    enabled: conversationId !== null,
  });
}

export function useCreateConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { locale: 'en' | 'fa' }) =>
      api.post<AiConversationSummary>('/ai/conversations', body),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: conversationsKey }),
  });
}

export function useUpdateConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: AiConversationUpdateInput }) =>
      api.patch<AiConversationSummary>(`/ai/conversations/${encodeURIComponent(id)}`, body),
    onSuccess: (summary) => {
      queryClient.setQueryData<AiConversationDetail>(conversationKey(summary.id), (old) =>
        old ? { ...old, ...summary } : old,
      );
      void queryClient.invalidateQueries({ queryKey: conversationsKey });
    },
  });
}

export function useDeleteConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/ai/conversations/${encodeURIComponent(id)}`),
    onSuccess: (_void, id) => {
      queryClient.removeQueries({ queryKey: conversationKey(id) });
      queryClient.removeQueries({ queryKey: actionsKey(id) });
      void queryClient.invalidateQueries({ queryKey: conversationsKey });
      void queryClient.invalidateQueries({ queryKey: ['ai', 'settings'] });
    },
  });
}

/** Puts the answer and its actions into the caches at once, then refreshes them. */
function applyExchange(queryClient: QueryClient, exchange: AiMessageExchange) {
  const id = exchange.conversation.id;
  queryClient.setQueryData<AiConversationDetail>(conversationKey(id), (old) => ({
    ...(old ?? { messages: [] }),
    ...exchange.conversation,
    messages: [
      ...(old?.messages ?? []).filter(
        (m) => m.id !== exchange.userMessage.id && m.id !== exchange.assistantMessage.id,
      ),
      exchange.userMessage,
      exchange.assistantMessage,
    ],
  }));
  if (exchange.toolActions.length) {
    queryClient.setQueryData<AiToolActionList>(actionsKey(id), (old) => {
      const fresh = new Set(exchange.toolActions.map((a) => a.id));
      return {
        items: [...exchange.toolActions, ...(old?.items ?? []).filter((a) => !fresh.has(a.id))],
      };
    });
  }
  void queryClient.invalidateQueries({ queryKey: conversationsKey });
  void queryClient.invalidateQueries({ queryKey: ['ai', 'usage'] });
  void queryClient.invalidateQueries({ queryKey: ['ai', 'settings'] });
}

export function useSendMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      conversationId,
      content,
      requestId,
    }: {
      conversationId: string;
      content: string;
      requestId: string;
    }) =>
      api.post<AiMessageExchange>(
        `/ai/conversations/${encodeURIComponent(conversationId)}/messages`,
        { content, requestId },
      ),
    onSuccess: (exchange) => applyExchange(queryClient, exchange),
    onError: () => void queryClient.invalidateQueries({ queryKey: ['ai', 'usage'] }),
  });
}

/** The data an executed action may have changed (ADR-0064 tools write tasks, habits, planner). */
function invalidateTargets(queryClient: QueryClient, action: AiToolAction) {
  void queryClient.invalidateQueries({ queryKey: ['tasks'] });
  void queryClient.invalidateQueries({ queryKey: ['habits'] });
  void queryClient.invalidateQueries({ queryKey: ['planner'] });
  void queryClient.invalidateQueries({ queryKey: ['goals'] });
  void queryClient.invalidateQueries({ queryKey: actionsKey(action.conversationId) });
}

function useDecideAction(decision: 'confirm' | 'reject') {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (action: AiToolAction) =>
      api.post<AiToolAction>(`/ai/tool-actions/${encodeURIComponent(action.id)}/${decision}`, {}),
    onSuccess: (updated) => {
      queryClient.setQueryData<AiToolActionList>(actionsKey(updated.conversationId), (old) =>
        old ? { items: old.items.map((a) => (a.id === updated.id ? updated : a)) } : old,
      );
      if (updated.status === 'executed') invalidateTargets(queryClient, updated);
    },
    onError: (_error, action) =>
      void queryClient.invalidateQueries({ queryKey: actionsKey(action.conversationId) }),
  });
}

export const useConfirmToolAction = () => useDecideAction('confirm');
export const useRejectToolAction = () => useDecideAction('reject');

export { aiKey };
