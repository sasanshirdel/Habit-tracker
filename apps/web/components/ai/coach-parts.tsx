'use client';

import type { AiConversationMessage, AiToolAction } from '@habit/shared-types';
import { Button, cn, toast } from '@habit/ui';
import { CheckIcon, ClockIcon, SearchIcon, SparklesIcon, XIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState, type KeyboardEvent, type Ref } from 'react';
import {
  coachErrorInfo,
  effectiveStatus,
  minutesLeft,
  parseRich,
  shouldSend,
  toolActionHref,
  type RichPiece,
} from '@/lib/ai/coach';
import { useConfirmToolAction, useRejectToolAction } from '@/lib/ai/coach-queries';
import { useErrorMessage } from '@/lib/api/error-messages';
import { Link } from '@/lib/i18n/navigation';

/**
 * Building blocks of the AI coach screen (backlog P7-05, ADR-0065): message bubbles with
 * "markdown-lite" text, the tool-action card (confirm / reject / outcome) and the composer.
 */

/** The current time, ticking every `everyMs` (expiry labels of open proposals). */
export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

function Pieces({ pieces }: { pieces: RichPiece[] }) {
  return (
    <>
      {pieces.map((p, i) =>
        p.bold ? (
          <strong key={i} className="font-semibold">
            {p.text}
          </strong>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

/** An answer as paragraphs, bullet lists and bold runs. Plain React text: nothing is HTML. */
export function RichText({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-2">
      {parseRich(text).map((block, i) =>
        block.type === 'list' ? (
          <ul key={i} className="flex list-disc flex-col gap-1 ps-5">
            {block.items.map((item, j) => (
              <li key={j}>
                <Pieces pieces={item} />
              </li>
            ))}
          </ul>
        ) : (
          <p key={i}>
            {block.lines.map((line, j) => (
              <span key={j} className="block">
                <Pieces pieces={line} />
              </span>
            ))}
          </p>
        ),
      )}
    </div>
  );
}

const BUBBLE = 'rounded-lg px-3 py-2 text-sm leading-6 break-words [overflow-wrap:anywhere]';

export function MessageBubble({
  message,
  pending = false,
}: {
  message: Pick<AiConversationMessage, 'id' | 'role' | 'content'>;
  pending?: boolean;
}) {
  const t = useTranslations('coach.thread');
  const mine = message.role === 'user';
  return (
    <li
      className={cn(
        'flex max-w-[85%] min-w-0 flex-col gap-1',
        mine ? 'ms-auto items-end' : 'me-auto items-start',
      )}
      data-message-role={message.role}
      data-message-id={pending ? undefined : message.id}
      data-message-pending={pending ? '' : undefined}
    >
      <span className="text-xs text-text-secondary">{mine ? t('you') : t('coach')}</span>
      <div
        dir="auto"
        className={cn(
          BUBBLE,
          'max-w-full',
          mine
            ? 'bg-accent text-accent-foreground whitespace-pre-wrap'
            : 'border border-border bg-surface text-text-primary',
          pending && 'opacity-70',
        )}
      >
        {mine ? message.content : <RichText text={message.content} />}
      </div>
    </li>
  );
}

const STATUS_ICON = {
  proposed: SparklesIcon,
  confirmed: CheckIcon,
  executed: CheckIcon,
  failed: XIcon,
  rejected: XIcon,
  expired: ClockIcon,
} as const;

/**
 * One tool call of the coach (ADR-0064): a write proposal with its preview in the user's language,
 * Confirm / Reject and the time left; or what became of it (done with a link, could not be done,
 * rejected, expired); or a read-only lookup. A click is ignored while a decision is in flight, so
 * a double click confirms once (the API also runs a confirm only once).
 */
export function ToolActionCard({
  action,
  now,
  onDecided,
}: {
  action: AiToolAction;
  now: number;
  onDecided?: () => void;
}) {
  const t = useTranslations('coach.tool');
  const te = useTranslations('coach.errors');
  const locale = useLocale() as 'en' | 'fa';
  const errorMessage = useErrorMessage();
  const confirm = useConfirmToolAction();
  const reject = useRejectToolAction();
  const [deciding, setDeciding] = useState<null | 'confirm' | 'reject'>(null);
  const status = effectiveStatus(action, now);
  const preview = action.preview[locale] || action.preview.en;
  const href = toolActionHref(action);
  const left = minutesLeft(action, now);
  const Icon = action.risk === 'read' ? SearchIcon : STATUS_ICON[status];

  async function decide(kind: 'confirm' | 'reject') {
    if (deciding || confirm.isPending || reject.isPending) return;
    setDeciding(kind);
    try {
      const updated = await (kind === 'confirm' ? confirm : reject).mutateAsync(action);
      if (kind === 'reject') toast({ title: t('rejectedToast'), variant: 'success' });
      else if (updated.status === 'executed') {
        toast({ title: t('executedToast'), variant: 'success' });
      }
    } catch (error) {
      const info = coachErrorInfo(error);
      toast({
        title: info.kind === 'expired' ? te('expired') : errorMessage(error),
        variant: 'error',
      });
    } finally {
      setDeciding(null);
      onDecided?.();
    }
  }

  const busy = deciding !== null;
  return (
    <li
      className="me-auto flex w-full max-w-[85%] min-w-0 flex-col gap-2 rounded-lg border border-border-strong bg-surface-secondary p-3 text-sm"
      data-tool-action={action.id}
      data-tool-name={action.tool}
      data-tool-status={status}
      aria-busy={busy || undefined}
    >
      <p className="flex items-center gap-2 font-semibold text-text-primary">
        <Icon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
        {action.risk === 'read' ? t('readTitle') : t('proposedTitle')}
      </p>
      <p dir="auto" className="break-words text-text-primary [overflow-wrap:anywhere]">
        {preview}
      </p>
      {action.risk === 'read' ? null : (
        <p className="text-text-secondary" data-tool-state="">
          {status === 'proposed' && left !== null
            ? `${t('status.proposed')} · ${t('expiresIn', { minutes: left })}`
            : t(`status.${status}`)}
        </p>
      )}
      {status === 'failed' && action.errorCode ? (
        <p className="text-text-secondary">{t('notDone', { code: action.errorCode })}</p>
      ) : null}
      {action.risk === 'write' && status === 'proposed' ? (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            className="min-h-11"
            aria-disabled={busy}
            disabled={deciding === 'reject'}
            onClick={() => void decide('confirm')}
            data-tool-confirm=""
          >
            <CheckIcon aria-hidden="true" />
            {t('confirm')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            aria-disabled={busy}
            disabled={deciding === 'confirm'}
            onClick={() => void decide('reject')}
            data-tool-reject=""
          >
            <XIcon aria-hidden="true" />
            {t('reject')}
          </Button>
        </div>
      ) : null}
      {href ? (
        <Link
          href={href}
          className="inline-flex min-h-11 items-center self-start rounded-md font-medium text-accent underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-accent/50"
          data-tool-open=""
        >
          {t(`open.${action.result!.type}`)}
        </Link>
      ) : null}
    </li>
  );
}

const TEXTAREA =
  'min-h-24 w-full resize-y rounded-md border border-border-strong bg-transparent px-3 py-2 text-base leading-7 text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 read-only:opacity-70';

/**
 * The message box: Enter sends, Shift+Enter is a new line, and an Enter that picks an input-method
 * candidate (Persian keyboards, IME composition) never sends. While a message is on its way the box
 * is read-only rather than disabled, so it keeps the keyboard focus.
 */
export function Composer({
  value,
  onChange,
  onSend,
  sending,
  max,
  textareaRef,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  sending: boolean;
  max: number;
  textareaRef: Ref<HTMLTextAreaElement>;
}) {
  const t = useTranslations('coach.composer');
  const tooLong = value.length > max;
  const empty = value.trim() === '';
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const native = event.nativeEvent as globalThis.KeyboardEvent;
    if (
      !shouldSend({
        key: event.key,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        isComposing: native.isComposing,
        keyCode: native.keyCode,
      })
    ) {
      return;
    }
    event.preventDefault();
    if (!sending && !empty && !tooLong) onSend();
  }
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!sending && !empty && !tooLong) onSend();
      }}
      data-coach-composer=""
    >
      <label htmlFor="coach-message" className="sr-only">
        {t('label')}
      </label>
      <textarea
        id="coach-message"
        ref={textareaRef}
        dir="auto"
        rows={3}
        className={TEXTAREA}
        value={value}
        placeholder={t('placeholder')}
        readOnly={sending}
        aria-busy={sending || undefined}
        aria-invalid={tooLong || undefined}
        aria-describedby="coach-message-hint"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p id="coach-message-hint" className="text-xs text-text-secondary">
          {tooLong ? <span className="text-danger">{t('tooLong', { max })}</span> : t('hint')}{' '}
          <span data-coach-count="">{t('count', { count: value.length, max })}</span>
        </p>
        <Button
          type="submit"
          className="min-h-11 min-w-11"
          disabled={sending || empty || tooLong}
          data-coach-send=""
        >
          {t('send')}
        </Button>
      </div>
    </form>
  );
}
