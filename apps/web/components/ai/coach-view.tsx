'use client';

import type { AiConversationSummary, AiToolAction } from '@habit/shared-types';
import { AI_COACH_LIMITS } from '@habit/shared-types';
import {
  Alert,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  EmptyState,
  Input,
  Label,
  Skeleton,
  cn,
  toast,
} from '@habit/ui';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronLeftIcon,
  ListIcon,
  PencilIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon,
} from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay } from '@/lib/account/preferences';
import { coachErrorInfo, type CoachErrorInfo } from '@/lib/ai/coach';
import {
  useConversation,
  useConversations,
  useCreateConversation,
  useDeleteConversation,
  useSendMessage,
  useToolActions,
  useUpdateConversation,
} from '@/lib/ai/coach-queries';
import { useAiSettings, useAiUsage } from '@/lib/ai/queries';
import { useErrorMessage } from '@/lib/api/error-messages';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { Composer, MessageBubble, ToolActionCard, useNow } from './coach-parts';

const LINK_BUTTON =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-3 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50';
const SUGGESTIONS = ['focus', 'habits', 'step'] as const;

/**
 * `/{locale}/coach` (backlog P7-05, ADR-0065): the AI coach conversation screen over the API of
 * ADR-0063/0064. Gated on the deployment (`available`, false with the `none` provider) and on the
 * user's opt-in; a conversation list (a separate view on phones), the thread with inline
 * tool-action cards and the composer. Non-streaming: one request per message.
 */
export function CoachView() {
  const t = useTranslations('coach');
  const settings = useAiSettings();
  if (settings.isError) {
    return <QueryError error={settings.error} onRetry={() => void settings.refetch()} />;
  }
  if (!settings.data) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (!settings.data.available) {
    return (
      <EmptyState
        data-coach-state="unavailable"
        icon={<SparklesIcon />}
        title={t('notAvailable.title')}
        description={t('notAvailable.body')}
      />
    );
  }
  if (!settings.data.enabled) {
    return (
      <EmptyState
        data-coach-state="consent"
        icon={<SparklesIcon />}
        title={t('consentNeeded.title')}
        description={t('consentNeeded.body')}
        action={
          <Link
            href="/settings/ai"
            className={cn(LINK_BUTTON, 'bg-accent text-accent-foreground hover:bg-accent/90')}
          >
            {t('consentNeeded.action')}
          </Link>
        }
      />
    );
  }
  return <CoachWorkspace />;
}

function CoachWorkspace() {
  const params = useSearchParams();
  const selected = params.get('c');
  const listView = params.get('view') === 'list' && !selected;
  return (
    <div
      className="grid min-w-0 gap-6 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]"
      data-coach-state="ready"
    >
      <div className={cn('min-w-0', listView ? 'flex' : 'hidden md:flex')}>
        <ConversationList selected={selected} />
      </div>
      <div className={cn('min-w-0', listView ? 'hidden md:flex' : 'flex')}>
        <Thread conversationId={selected} />
      </div>
    </div>
  );
}

function ConversationLink({
  conversation,
  selected,
}: {
  conversation: AiConversationSummary;
  selected: boolean;
}) {
  const t = useTranslations('coach.list');
  return (
    <li>
      <Link
        href={`/coach?c=${conversation.id}`}
        aria-current={selected ? 'page' : undefined}
        className={cn(
          'flex min-h-11 flex-col justify-center rounded-md px-3 py-2 text-sm outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50',
          selected && 'bg-surface-secondary font-medium',
        )}
        data-conversation={conversation.id}
      >
        <span dir="auto" className="truncate text-text-primary">
          {conversation.title ?? t('untitled')}
        </span>
        <span className="text-xs text-text-secondary">
          {t('messages', { count: conversation.messageCount })}
        </span>
      </Link>
    </li>
  );
}

function ConversationList({ selected }: { selected: string | null }) {
  const t = useTranslations('coach.list');
  const list = useConversations();
  const id = useId();
  const items = list.data?.items ?? [];
  const active = items.filter((c) => !c.archived);
  const archived = items.filter((c) => c.archived);
  return (
    <nav aria-labelledby={`${id}-title`} className="flex w-full flex-col gap-3" data-coach-list="">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`${id}-title`} className="text-base font-semibold text-text-primary">
          {t('title')}
        </h2>
        <Link
          href="/coach"
          className={cn(
            LINK_BUTTON,
            'border border-border-strong whitespace-nowrap hover:bg-surface-secondary',
          )}
          data-coach-new=""
        >
          <PlusIcon aria-hidden="true" className="size-4" />
          {t('new')}
        </Link>
      </div>
      {list.isError ? (
        <QueryError error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <Skeleton className="h-24 w-full" />
      ) : items.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('empty')}</p>
      ) : (
        <>
          <ul className="flex flex-col gap-1">
            {active.map((c) => (
              <ConversationLink key={c.id} conversation={c} selected={c.id === selected} />
            ))}
          </ul>
          {archived.length ? (
            <details className="flex flex-col gap-1" data-coach-archived="">
              <summary className="flex min-h-11 cursor-pointer items-center rounded-md px-3 text-sm text-text-secondary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50">
                {t('archived', { count: archived.length })}
              </summary>
              <ul className="flex flex-col gap-1">
                {archived.map((c) => (
                  <ConversationLink key={c.id} conversation={c} selected={c.id === selected} />
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </nav>
  );
}

function UsageMeter() {
  const t = useTranslations('coach.usage');
  const format = useFormatter();
  const usage = useAiUsage();
  if (!usage.data) return null;
  const { used, limit } = usage.data.today.requests;
  return (
    <div className="flex items-center gap-2 text-xs text-text-secondary" data-coach-usage="">
      <span>{t('today', { used: format.number(used), limit: format.number(limit) })}</span>
      <meter
        className="h-2 w-16"
        min={0}
        max={Math.max(1, limit)}
        value={Math.min(used, limit)}
        aria-label={t('label')}
      />
    </div>
  );
}

/** A failed AI call as a friendly notice (shared with AI planning, P7-06). */
export function ErrorNotice({ info }: { info: CoachErrorInfo }) {
  const t = useTranslations('coach.errors');
  const format = useFormatter();
  const display = useDateDisplay();
  const errorMessage = useErrorMessage();
  let text: string;
  switch (info.kind) {
    case 'quota':
      text = info.resetsAt
        ? t('quota', {
            when: format.dateTime(new Date(info.resetsAt), {
              dateStyle: 'medium',
              timeStyle: 'short',
              timeZone: display.timeZone,
              calendar: display.calendar,
            }),
          })
        : t('quotaNoTime');
      break;
    case 'rate':
      text = t('rate', { seconds: info.seconds });
      break;
    case 'conversationCap':
    case 'messageCap':
      text = t(info.kind, { max: info.max });
      break;
    case 'other':
      text = errorMessage(info.error);
      break;
    default:
      text = t(info.kind);
  }
  return (
    <Alert tone="danger" data-coach-error={info.kind}>
      <span className="flex flex-col items-start gap-1">
        <span>{text}</span>
        {info.kind === 'disabled' || info.kind === 'sourceOff' ? (
          <Link href="/settings/ai" className="font-medium text-accent underline">
            {t('settingsLink')}
          </Link>
        ) : null}
      </span>
    </Alert>
  );
}

function Thread({ conversationId: selectedId }: { conversationId: string | null }) {
  const t = useTranslations('coach');
  const locale = useLocale() as 'en' | 'fa';
  const router = useRouter();
  const create = useCreateConversation();
  const send = useSendMessage();
  const now = useNow();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<CoachErrorInfo | null>(null);
  const [announce, setAnnounce] = useState('');
  const [refused, setRefused] = useState(0);
  // A new conversation is created by its first message: keep the answer's state when the URL
  // then switches to it, and start clean when the user opens another conversation.
  const [shownFor, setShownFor] = useState(selectedId);
  const [createdId, setCreatedId] = useState<string | null>(null);
  if (shownFor !== selectedId) {
    setShownFor(selectedId);
    if (selectedId === null || selectedId !== createdId) {
      setDraft('');
      setError(null);
      setRefused(0);
      setAnnounce('');
      setCreatedId(null);
    }
  }
  // The conversation shown: the one in the URL, or the one the first message just created.
  const conversationId = selectedId ?? createdId;
  const conversation = useConversation(conversationId);
  const actions = useToolActions(conversationId);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const messages = useMemo(() => conversation.data?.messages ?? [], [conversation.data]);
  const byMessage = useMemo(() => {
    const map = new Map<string, AiToolAction[]>();
    for (const action of [...(actions.data?.items ?? [])].reverse()) {
      map.set(action.messageId, [...(map.get(action.messageId) ?? []), action]);
    }
    return map;
  }, [actions.data]);

  // Keep the newest message in view (scrolling only; the focus stays in the composer).
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [messages.length, pending]);

  async function onSend() {
    const content = draft.trim();
    if (!content || pending !== null) return;
    setError(null);
    setRefused(0);
    setPending(content);
    setAnnounce(t('thread.thinking'));
    let id = conversationId;
    try {
      if (!id) {
        id = (await create.mutateAsync({ locale })).id;
        setCreatedId(id);
      }
      const exchange = await send.mutateAsync({
        conversationId: id,
        content,
        requestId: globalThis.crypto.randomUUID(),
      });
      setDraft('');
      setRefused(exchange.refusedToolCalls.length);
      setAnnounce(t('thread.replied'));
    } catch (e) {
      setError(coachErrorInfo(e));
      setAnnounce('');
    } finally {
      setPending(null);
      if (id && id !== selectedId) router.replace(`/coach?c=${id}`);
      textareaRef.current?.focus();
    }
  }

  if (conversationId && conversation.isError) {
    return (
      <div className="flex w-full flex-col gap-3">
        <QueryError error={conversation.error} onRetry={() => void conversation.refetch()} />
        <Link href="/coach" className={cn(LINK_BUTTON, 'self-start border border-border-strong')}>
          {t('list.new')}
        </Link>
      </div>
    );
  }

  const data = conversation.data;
  const showEmpty = !conversationId || (data && messages.length === 0);
  return (
    <section
      className="flex w-full min-w-0 flex-col gap-4"
      aria-labelledby={titleId}
      data-coach-thread={conversationId ?? 'new'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex min-w-0 items-center gap-1">
          <Link
            href="/coach?view=list"
            className={cn(LINK_BUTTON, 'px-2 text-text-secondary md:hidden')}
            data-coach-back=""
          >
            {conversationId ? (
              <ChevronLeftIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
            ) : (
              <ListIcon aria-hidden="true" className="size-4" />
            )}
            <span className="sr-only">{conversationId ? t('list.back') : t('list.show')}</span>
          </Link>
          <h2
            id={titleId}
            dir="auto"
            className="truncate text-base font-semibold text-text-primary"
            data-coach-title=""
          >
            {conversationId ? (data?.title ?? t('list.untitled')) : t('list.new')}
          </h2>
        </div>
        <div className="flex items-center gap-1">
          <UsageMeter />
          {data ? <ConversationActions conversation={data} textareaRef={textareaRef} /> : null}
        </div>
      </div>
      {data?.archived ? (
        <p className="text-sm text-text-secondary">{t('thread.archivedNote')}</p>
      ) : null}
      {conversationId && !data ? <Skeleton className="h-32 w-full" /> : null}
      <div role="log" aria-label={t('thread.label')} className="flex min-w-0 flex-col">
        <ol className="flex min-w-0 flex-col gap-4" data-coach-messages="">
          {messages.map((message) => (
            <FragmentMessage
              key={message.id}
              message={message}
              actions={byMessage.get(message.id) ?? []}
              now={now}
            />
          ))}
          {pending !== null ? (
            <MessageBubble message={{ id: 'pending', role: 'user', content: pending }} pending />
          ) : null}
        </ol>
      </div>
      {showEmpty && pending === null ? (
        <div className="flex flex-col gap-2" data-coach-suggestions="">
          <p className="text-sm text-text-secondary">{t('thread.empty')}</p>
          <ul className="flex flex-wrap gap-2">
            {SUGGESTIONS.map((key) => (
              <li key={key}>
                <Button
                  type="button"
                  variant="outline"
                  className="h-auto min-h-11 text-start whitespace-normal"
                  onClick={() => {
                    setDraft(t(`suggestions.${key}`));
                    textareaRef.current?.focus();
                  }}
                >
                  {t(`suggestions.${key}`)}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p
        role="status"
        className={pending !== null ? 'text-sm text-text-secondary' : 'sr-only'}
        data-coach-status={pending !== null ? 'thinking' : 'idle'}
      >
        {announce}
      </p>
      {refused > 0 ? (
        <Alert tone="info" data-coach-refused="">
          {t('tool.refused', { count: refused })}
        </Alert>
      ) : null}
      {error ? <ErrorNotice info={error} /> : null}
      <div ref={endRef} />
      <Composer
        value={draft}
        onChange={setDraft}
        onSend={() => void onSend()}
        sending={pending !== null}
        max={AI_COACH_LIMITS.messageMaxLength}
        textareaRef={textareaRef}
      />
      <p className="text-xs text-text-secondary" data-coach-disclaimer="">
        {t('disclaimer')}
      </p>
    </section>
  );
}

function FragmentMessage({
  message,
  actions,
  now,
}: {
  message: Parameters<typeof MessageBubble>[0]['message'];
  actions: AiToolAction[];
  now: number;
}) {
  return (
    <>
      <MessageBubble message={message} />
      {actions.map((action) => (
        <ToolActionCard key={action.id} action={action} now={now} />
      ))}
    </>
  );
}

function ConversationActions({
  conversation,
  textareaRef,
}: {
  conversation: AiConversationSummary;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const t = useTranslations('coach.actions');
  const update = useUpdateConversation();
  async function toggleArchive() {
    if (update.isPending) return;
    try {
      await update.mutateAsync({
        id: conversation.id,
        body: { archived: !conversation.archived },
      });
      toast({
        title: conversation.archived ? t('unarchivedToast') : t('archivedToast'),
        variant: 'success',
      });
    } catch {
      toast({ title: t('saveFailed'), variant: 'error' });
    }
  }
  return (
    <div className="flex items-center" data-coach-actions="">
      <RenameDialog conversation={conversation} />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-11"
        aria-label={conversation.archived ? t('unarchive') : t('archive')}
        title={conversation.archived ? t('unarchive') : t('archive')}
        aria-disabled={update.isPending}
        onClick={() => void toggleArchive()}
        data-coach-archive={conversation.archived ? 'restore' : 'archive'}
      >
        {conversation.archived ? (
          <ArchiveRestoreIcon aria-hidden="true" />
        ) : (
          <ArchiveIcon aria-hidden="true" />
        )}
      </Button>
      <DeleteDialog conversation={conversation} textareaRef={textareaRef} />
    </div>
  );
}

function RenameDialog({ conversation }: { conversation: AiConversationSummary }) {
  const t = useTranslations('coach.rename');
  const ta = useTranslations('coach.actions');
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(conversation.title ?? '');
  const update = useUpdateConversation();
  const id = useId();
  const trimmed = title.trim();
  async function onSave() {
    if (update.isPending) return;
    try {
      await update.mutateAsync({ id: conversation.id, body: { title: trimmed || null } });
      toast({ title: ta('renamedToast'), variant: 'success' });
      setOpen(false);
    } catch {
      toast({ title: ta('saveFailed'), variant: 'error' });
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setTitle(conversation.title ?? '');
      }}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11"
          aria-label={ta('rename')}
          title={ta('rename')}
          data-coach-rename=""
        >
          <PencilIcon aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={t('cancel')} data-coach-rename-dialog="">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void onSave();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription className="sr-only">{t('label')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-title`}>{t('label')}</Label>
            <Input
              id={`${id}-title`}
              dir="auto"
              value={title}
              maxLength={AI_COACH_LIMITS.titleMaxLength}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11"
            />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" className="min-h-11">
                {t('cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" className="min-h-11" aria-disabled={update.isPending}>
              {t('save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  conversation,
  textareaRef,
}: {
  conversation: AiConversationSummary;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const t = useTranslations('coach.delete');
  const ta = useTranslations('coach.actions');
  const [open, setOpen] = useState(false);
  const remove = useDeleteConversation();
  const router = useRouter();
  async function onConfirm() {
    if (remove.isPending) return;
    try {
      await remove.mutateAsync(conversation.id);
      toast({ title: ta('deletedToast'), variant: 'success' });
      setOpen(false);
      router.replace('/coach');
      setTimeout(() => textareaRef.current?.focus(), 0);
    } catch {
      toast({ title: ta('saveFailed'), variant: 'error' });
    }
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11"
          aria-label={ta('delete')}
          title={ta('delete')}
          data-coach-delete=""
        >
          <Trash2Icon aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={t('cancel')} data-coach-delete-dialog="">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('body')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              {t('cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="danger"
            className="min-h-11"
            aria-disabled={remove.isPending}
            onClick={() => void onConfirm()}
            data-coach-delete-confirm=""
          >
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
