'use client';

import { Alert, Button, EmptyState, Label, NativeSelect, Skeleton } from '@habit/ui';
import { SUPPORT_LIMITS, supportMessageSchema } from '@habit/shared-validation';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type {
  SupportTicket,
  SupportTicketList,
  SupportTicketStatus,
  SupportTicketSummary,
  SupportWriteResult,
} from '@/lib/api/types';
import { hasPermission } from '@/lib/navigation/nav';
import { Code, newRequestKey } from './billing-shared';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';

export const SUPPORT_STATUSES: readonly SupportTicketStatus[] = [
  'open',
  'pending',
  'resolved',
  'closed',
];

const TEXTAREA =
  'w-full min-w-0 rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger disabled:opacity-50 md:text-sm';

/**
 * Support tickets (P10-11 part 1, ADR-0098). With `support.tickets.read`: the queue filtered by
 * status (and "assigned to me" / "unassigned") and one ticket's thread — the customer's e-mail is
 * masked unless the role holds `users.email.read`; every read is audited by the API. With
 * `support.tickets.reply`: reply (plain text, shown to the customer as "Support"), change the
 * status, take or release the ticket — each with a per-attempt request key. Text is rendered as
 * text (line breaks kept), never as markup. The ticket gives no access to the customer's other
 * data. The API enforces every permission and every text rule.
 */
export function SupportAdmin() {
  const t = useTranslations('support');
  const { session } = useSession();
  const canReply = hasPermission(session?.permissions ?? [], 'support.tickets.reply');
  const [status, setStatus] = useState<SupportTicketStatus | ''>('open');
  const [assigned, setAssigned] = useState<'' | 'me' | 'unassigned'>('');
  const [list, setList] = useState<SupportTicketList | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const formatDate = useDateTime();

  const load = useCallback(async () => {
    try {
      setList(
        await adminApi.get<SupportTicketList>('/admin/support/tickets', {
          ...(status ? { status } : {}),
          ...(assigned ? { assigned } : {}),
        }),
      );
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, [status, assigned]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  return (
    <section className="space-y-8">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <Alert tone="info">{t('scope')}</Alert>
      <section className="space-y-3" aria-labelledby="support-queue-heading">
        <h2 id="support-queue-heading" className="text-lg font-semibold">
          {t('queue.title')}
        </h2>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="support-status">{t('queue.status')}</Label>
            <NativeSelect
              id="support-status"
              value={status}
              onChange={(event) => setStatus(event.target.value as SupportTicketStatus | '')}
            >
              <option value="">{t('queue.all')}</option>
              {SUPPORT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t(`status.${s}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="support-assigned">{t('queue.assigned')}</Label>
            <NativeSelect
              id="support-assigned"
              value={assigned}
              onChange={(event) => setAssigned(event.target.value as '' | 'me' | 'unassigned')}
            >
              <option value="">{t('queue.anyone')}</option>
              <option value="me">{t('queue.me')}</option>
              <option value="unassigned">{t('queue.unassigned')}</option>
            </NativeSelect>
          </div>
        </div>
        {list === null ? (
          error ? (
            <ErrorAlert error={error} />
          ) : (
            <Skeleton className="h-32 w-full" />
          )
        ) : list.items.length === 0 ? (
          <EmptyState title={t('queue.empty')} />
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {list.items.map((ticket) => (
              <QueueRow
                key={ticket.id}
                ticket={ticket}
                active={selected === ticket.id}
                when={formatDate(ticket.lastMessageAt)}
                onOpen={() => setSelected(ticket.id)}
              />
            ))}
          </ul>
        )}
      </section>
      {selected ? (
        <TicketThread
          key={selected}
          ticketId={selected}
          canReply={canReply}
          onChanged={() => void load()}
        />
      ) : null}
    </section>
  );
}

function QueueRow({
  ticket,
  active,
  when,
  onOpen,
}: {
  ticket: SupportTicketSummary;
  active: boolean;
  when: string;
  onOpen: () => void;
}) {
  const t = useTranslations('support');
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 p-3">
      <div className="space-y-0.5">
        <p className="font-medium" dir="auto">
          {ticket.subject}
        </p>
        <p className="text-xs text-text-secondary">
          {t(`status.${ticket.status}`)} · {t(`category.${ticket.category}`)} ·{' '}
          <Code>{ticket.email}</Code> · {when}
          {ticket.assignedToMe ? ` · ${t('queue.mine')}` : ''}
        </p>
      </div>
      <Button type="button" variant={active ? 'primary' : 'outline'} onClick={onOpen}>
        {t('queue.open')}
      </Button>
    </li>
  );
}

function TicketThread({
  ticketId,
  canReply,
  onChanged,
}: {
  ticketId: string;
  canReply: boolean;
  onChanged: () => void;
}) {
  const t = useTranslations('support');
  const formatDate = useDateTime();
  const [ticket, setTicket] = useState<SupportTicket | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reply, setReply] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nextStatus, setNextStatus] = useState<SupportTicketStatus>('resolved');

  useEffect(() => {
    let live = true;
    adminApi
      .get<SupportTicket>(`/admin/support/tickets/${ticketId}`)
      .then((loaded) => {
        if (live) setTicket(loaded);
      })
      .catch((caught: unknown) => {
        if (live) setError(caught);
      });
    return () => {
      live = false;
    };
  }, [ticketId]);

  async function write(path: string, body: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    try {
      const res = await adminApi.post<SupportWriteResult>(
        `/admin/support/tickets/${ticketId}/${path}`,
        { ...body, requestKey: newRequestKey() },
      );
      setTicket(res.ticket);
      setError(null);
      onChanged();
      return true;
    } catch (caught) {
      setError(caught);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onReply(event: FormEvent) {
    event.preventDefault();
    const parsed = supportMessageSchema.safeParse(reply);
    if (!parsed.success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (await write('reply', { message: parsed.data })) setReply('');
  }

  if (!ticket) {
    return error ? <ErrorAlert error={error} /> : <Skeleton className="h-48 w-full" />;
  }

  return (
    <section
      className="space-y-4 rounded-md border border-border p-4"
      aria-labelledby="support-ticket-heading"
      data-testid="support-thread"
    >
      <div className="space-y-1">
        <h2 id="support-ticket-heading" className="text-lg font-semibold" dir="auto">
          {ticket.subject}
        </h2>
        <p className="text-sm text-text-secondary">
          {t(`status.${ticket.status}`)} · {t(`category.${ticket.category}`)} ·{' '}
          <Code>{ticket.email}</Code>
          {ticket.emailMasked ? ` (${t('thread.masked')})` : ''}
        </p>
        <p className="text-xs text-text-secondary">
          {ticket.assignedAdminId === null
            ? t('thread.unassigned')
            : ticket.assignedToMe
              ? t('thread.assignedToMe')
              : t('thread.assignedToOther')}
        </p>
      </div>
      <ol className="space-y-3">
        {ticket.messages.map((message) => (
          <li
            key={message.id}
            className={`space-y-1 rounded-md border border-border p-3 ${message.author === 'admin' ? 'ms-8 bg-surface-secondary' : 'me-8'}`}
          >
            <p className="text-xs text-text-secondary">
              {message.author === 'user'
                ? t('thread.customer')
                : message.mine
                  ? t('thread.you')
                  : t('thread.support')}{' '}
              · {formatDate(message.createdAt)}
            </p>
            <p className="whitespace-pre-wrap break-words" dir="auto">
              {message.body}
            </p>
          </li>
        ))}
      </ol>
      <ErrorAlert error={error} />
      {canReply ? (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {ticket.assignedToMe ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void write('assign', { to: 'nobody' })}
              >
                {t('thread.release')}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void write('assign', { to: 'me' })}
              >
                {t('thread.assignMe')}
              </Button>
            )}
            <div className="flex items-end gap-2">
              <div className="space-y-1.5">
                <Label htmlFor="support-next-status">{t('thread.statusLabel')}</Label>
                <NativeSelect
                  id="support-next-status"
                  value={nextStatus}
                  onChange={(event) => setNextStatus(event.target.value as SupportTicketStatus)}
                >
                  {SUPPORT_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {t(`status.${s}`)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={busy || nextStatus === ticket.status}
                onClick={() => void write('status', { status: nextStatus })}
              >
                {t('thread.setStatus')}
              </Button>
            </div>
          </div>
          {ticket.status === 'closed' ? (
            <Alert tone="info">{t('thread.closed')}</Alert>
          ) : (
            <form className="space-y-2" onSubmit={(event) => void onReply(event)}>
              <Label htmlFor="support-reply">{t('thread.replyLabel')}</Label>
              <textarea
                id="support-reply"
                className={TEXTAREA}
                dir="auto"
                rows={5}
                value={reply}
                maxLength={SUPPORT_LIMITS.messageMaxLength}
                disabled={busy}
                aria-invalid={invalid ? true : undefined}
                onChange={(event) => setReply(event.target.value)}
              />
              {invalid ? <p className="text-xs text-danger">{t('thread.invalid')}</p> : null}
              <p className="text-xs text-text-secondary">{t('thread.replyHint')}</p>
              <Button type="submit" disabled={busy || reply.trim() === ''}>
                {t('thread.send')}
              </Button>
            </form>
          )}
        </div>
      ) : (
        <p className="text-sm text-text-secondary">{t('thread.readOnly')}</p>
      )}
    </section>
  );
}
