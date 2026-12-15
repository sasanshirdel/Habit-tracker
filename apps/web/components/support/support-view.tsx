'use client';

import {
  SUPPORT_CATEGORIES,
  type SupportCategory,
  type SupportTicketView,
} from '@habit/shared-types';
import {
  SUPPORT_LIMITS,
  supportMessageSchema,
  supportSubjectSchema,
} from '@habit/shared-validation';
import { Alert, Button, EmptyState, Input, Label, NativeSelect, Skeleton } from '@habit/ui';
import { LifeBuoyIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useErrorMessage } from '@/lib/api/error-messages';
import {
  useCreateTicket,
  useReplyToTicket,
  useSupportTicket,
  useSupportTickets,
} from '@/lib/support/queries';

const TEXTAREA =
  'min-h-24 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base leading-7 text-text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger';

/**
 * Support (backlog P10-11 part 1, ADR-0098) on `/{locale}/support`: your tickets, a form to open
 * a new one (category, subject, message) and a thread view to read support's replies and answer.
 * Text is plain and rendered as text with its line breaks (never HTML); the shared rules check it
 * before sending (UX only — the API decides). Opening a ticket gives support no access to your
 * habits, journal or AI conversations.
 */
export function SupportView() {
  const t = useTranslations('support');
  const tickets = useSupportTickets();
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const format = useFormatter();
  const when = (iso: string) =>
    format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <div className="flex flex-col gap-6" data-support-view="">
      <Alert tone="info">{t('privacy')}</Alert>
      {creating ? (
        <NewTicketForm
          onCancel={() => setCreating(false)}
          onCreated={(ticket) => {
            setCreating(false);
            setSelected(ticket.id);
          }}
        />
      ) : (
        <div>
          <Button type="button" onClick={() => setCreating(true)}>
            {t('new')}
          </Button>
        </div>
      )}
      <section className="flex flex-col gap-3" aria-labelledby="support-list-heading">
        <h2 id="support-list-heading" className="text-lg font-semibold text-text-primary">
          {t('listTitle')}
        </h2>
        {tickets.isPending ? (
          <div aria-busy="true">
            <span className="sr-only">{t('loading')}</span>
            <Skeleton className="h-20 w-full" />
          </div>
        ) : tickets.isError ? (
          <QueryError error={tickets.error} onRetry={() => void tickets.refetch()} />
        ) : tickets.data.items.length === 0 ? (
          <EmptyState
            icon={<LifeBuoyIcon />}
            title={t('emptyTitle')}
            description={t('emptyDescription')}
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {tickets.data.items.map((ticket) => (
              <li key={ticket.id}>
                <button
                  type="button"
                  aria-current={selected === ticket.id ? 'true' : undefined}
                  onClick={() => setSelected(ticket.id)}
                  className="flex w-full flex-col items-start gap-1 rounded-lg border border-border bg-surface p-4 text-start outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-[current=true]:border-accent"
                >
                  <span className="font-medium text-text-primary" dir="auto">
                    {ticket.subject}
                  </span>
                  <span className="text-sm text-text-secondary">
                    {t(`status.${ticket.status}`)} · {t(`category.${ticket.category}`)} ·{' '}
                    {when(ticket.lastMessageAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {selected ? <TicketThread key={selected} id={selected} when={when} /> : null}
    </div>
  );
}

function NewTicketForm({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (ticket: SupportTicketView) => void;
}) {
  const t = useTranslations('support');
  const errorMessage = useErrorMessage();
  const create = useCreateTicket();
  const [category, setCategory] = useState<SupportCategory>('other');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [invalid, setInvalid] = useState<{ subject?: boolean; message?: boolean }>({});

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const s = supportSubjectSchema.safeParse(subject);
    const m = supportMessageSchema.safeParse(message);
    if (!s.success || !m.success) {
      setInvalid({ subject: !s.success, message: !m.success });
      return;
    }
    setInvalid({});
    create.mutate(
      { category, subject: s.data, message: m.data },
      { onSuccess: (ticket) => onCreated(ticket) },
    );
  }

  return (
    <form
      className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-4"
      aria-labelledby="support-new-heading"
      onSubmit={onSubmit}
    >
      <h2 id="support-new-heading" className="text-lg font-semibold text-text-primary">
        {t('newTitle')}
      </h2>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="support-category">{t('category.label')}</Label>
        <NativeSelect
          id="support-category"
          value={category}
          onChange={(event) => setCategory(event.target.value as SupportCategory)}
        >
          {SUPPORT_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {t(`category.${c}`)}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="support-subject">{t('subject')}</Label>
        <Input
          id="support-subject"
          dir="auto"
          value={subject}
          maxLength={SUPPORT_LIMITS.subjectMaxLength}
          aria-invalid={invalid.subject ? true : undefined}
          onChange={(event) => setSubject(event.target.value)}
        />
        {invalid.subject ? <p className="text-sm text-danger">{t('subjectInvalid')}</p> : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="support-message">{t('message')}</Label>
        <textarea
          id="support-message"
          dir="auto"
          rows={6}
          className={TEXTAREA}
          value={message}
          maxLength={SUPPORT_LIMITS.messageMaxLength}
          aria-invalid={invalid.message ? true : undefined}
          onChange={(event) => setMessage(event.target.value)}
        />
        {invalid.message ? <p className="text-sm text-danger">{t('messageInvalid')}</p> : null}
        <p className="text-sm text-text-secondary">{t('plainText')}</p>
      </div>
      {create.isError ? <Alert tone="danger">{errorMessage(create.error)}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={create.isPending}>
          {t('send')}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}

function TicketThread({ id, when }: { id: string; when: (iso: string) => string }) {
  const t = useTranslations('support');
  const errorMessage = useErrorMessage();
  const ticket = useSupportTicket(id);
  const reply = useReplyToTicket(id);
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);

  if (ticket.isPending) return <Skeleton className="h-40 w-full" />;
  if (ticket.isError) {
    return <QueryError error={ticket.error} onRetry={() => void ticket.refetch()} />;
  }
  const data = ticket.data;

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const parsed = supportMessageSchema.safeParse(text);
    if (!parsed.success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    reply.mutate(parsed.data, { onSuccess: () => setText('') });
  }

  return (
    <section
      className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-4"
      aria-labelledby="support-thread-heading"
      data-testid="support-thread"
    >
      <div className="flex flex-col gap-1">
        <h2
          id="support-thread-heading"
          className="text-lg font-semibold text-text-primary"
          dir="auto"
        >
          {data.subject}
        </h2>
        <p className="text-sm text-text-secondary">
          {t(`status.${data.status}`)} · {t(`category.${data.category}`)}
        </p>
      </div>
      <ol className="flex flex-col gap-3">
        {data.messages.map((message) => (
          <li
            key={message.id}
            className={`flex flex-col gap-1 rounded-md border border-border p-3 ${message.author === 'support' ? 'me-8 bg-surface-secondary' : 'ms-8'}`}
          >
            <p className="text-xs text-text-secondary">
              {message.author === 'support' ? t('fromSupport') : t('fromYou')} ·{' '}
              {when(message.createdAt)}
            </p>
            <p className="whitespace-pre-wrap break-words text-text-primary" dir="auto">
              {message.body}
            </p>
          </li>
        ))}
      </ol>
      {data.status === 'closed' ? (
        <Alert tone="info">{t('closed')}</Alert>
      ) : (
        <form className="flex flex-col gap-2" onSubmit={onSubmit}>
          <Label htmlFor="support-reply">{t('reply')}</Label>
          <textarea
            id="support-reply"
            dir="auto"
            rows={4}
            className={TEXTAREA}
            value={text}
            maxLength={SUPPORT_LIMITS.messageMaxLength}
            aria-invalid={invalid ? true : undefined}
            onChange={(event) => setText(event.target.value)}
          />
          {invalid ? <p className="text-sm text-danger">{t('messageInvalid')}</p> : null}
          {reply.isError ? <Alert tone="danger">{errorMessage(reply.error)}</Alert> : null}
          <div>
            <Button type="submit" disabled={reply.isPending || text.trim() === ''}>
              {t('sendReply')}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
