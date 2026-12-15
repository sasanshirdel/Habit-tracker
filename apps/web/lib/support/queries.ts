'use client';

import type { SupportCategory, SupportTicketList, SupportTicketView } from '@habit/shared-types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the Support page (backlog P10-11 part 1, ADR-0098) over `/support/tickets`: your
 * tickets, one thread, opening a ticket and replying. Each write carries a fresh `requestKey`
 * per attempt, so a retry after a lost response never makes a second ticket or message. Online
 * only (not queued offline): a support request should not be sent hours later without notice.
 */
export const supportKey = ['support'] as const;

export function useSupportTickets() {
  return useQuery({
    queryKey: [...supportKey, 'list'],
    queryFn: ({ signal }) => api.get<SupportTicketList>('/support/tickets', { signal }),
  });
}

export function useSupportTicket(id: string | null) {
  return useQuery({
    queryKey: [...supportKey, 'ticket', id],
    queryFn: ({ signal }) => api.get<SupportTicketView>(`/support/tickets/${id}`, { signal }),
    enabled: id !== null,
  });
}

export interface NewTicket {
  category: SupportCategory;
  subject: string;
  message: string;
}

export function useCreateTicket() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: NewTicket) =>
      api.post<SupportTicketView>('/support/tickets', {
        ...input,
        requestKey: globalThis.crypto.randomUUID(),
      }),
    onSuccess: (ticket) => {
      queryClient.setQueryData([...supportKey, 'ticket', ticket.id], ticket);
      void queryClient.invalidateQueries({ queryKey: [...supportKey, 'list'] });
    },
  });
}

export function useReplyToTicket(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (message: string) =>
      api.post<SupportTicketView>(`/support/tickets/${id}/messages`, {
        message,
        requestKey: globalThis.crypto.randomUUID(),
      }),
    onSuccess: (ticket) => {
      queryClient.setQueryData([...supportKey, 'ticket', id], ticket);
      void queryClient.invalidateQueries({ queryKey: [...supportKey, 'list'] });
    },
  });
}
