'use client';

import { CAPTURE_LIMITS } from '@habit/shared-types';
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  cn,
  toast,
} from '@habit/ui';
import { InboxIcon, PlusIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useSession } from '@/lib/auth/session';
import { useCreateCapture, useInboxCount } from '@/lib/captures/queries';
import { Link } from '@/lib/i18n/navigation';
import { DictationButton } from '@/components/voice/dictation-button';

/**
 * Global quick capture (backlog P5-04, ADR-0052): one dialog for the whole signed-in app, opened
 * by the header button (tablet and desktop), the floating button above the phone bottom bar, or
 * the keyboard — `Alt+N`, or `C` alone — whenever focus is not in a text field and no other dialog
 * is open. Two interactions from any page: open, then type and press Enter (Shift+Enter adds a
 * line; Ctrl/⌘+Enter also saves). The text is kept in `sessionStorage` while it is being written
 * and after a failed save, so a dropped connection loses nothing; "Try again" re-sends it.
 */

export const CAPTURE_DRAFT_KEY = 'habit.capture.draft';
/** `aria-keyshortcuts` of the openers. */
export const CAPTURE_SHORTCUTS = 'Alt+N C';

// One dialog, several openers: a tiny external store instead of a context (the shell is a server
// component, so the header button and the dialog cannot share React state through it).
let isOpen = false;
let returnFocus: HTMLElement | null = null;
const listeners = new Set<() => void>();
function emit(next: boolean) {
  isOpen = next;
  for (const listener of listeners) listener();
}
export function openQuickCapture(): void {
  if (isOpen) return;
  const active = document.activeElement;
  returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
  emit(true);
}
function closeQuickCapture(): void {
  emit(false);
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function useQuickCaptureOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isOpen,
    () => false,
  );
}

function readDraft(): string {
  try {
    return window.sessionStorage.getItem(CAPTURE_DRAFT_KEY) ?? '';
  } catch {
    return '';
  }
}
function writeDraft(text: string): void {
  try {
    if (text.trim() === '') window.sessionStorage.removeItem(CAPTURE_DRAFT_KEY);
    else window.sessionStorage.setItem(CAPTURE_DRAFT_KEY, text);
  } catch {
    // Storage full or blocked: the text stays in the dialog.
  }
}

/** True when the key press belongs to a field the user is typing in. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return (
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
    target.closest('[role="textbox"],[role="combobox"],[contenteditable="true"]') !== null
  );
}

/** `Alt+N`, or `C` alone (by physical key, so it also works with a Persian layout). */
export function isCaptureShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat) return false;
  if (event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (event.code === 'KeyN') return event.altKey;
  if (event.code === 'KeyC') return !event.altKey;
  return false;
}

function useSignedIn(): boolean {
  return useSession().data?.status === 'signed-in';
}

/** The header button (tablet and desktop) and the inbox link with its count. */
export function QuickCaptureHeader() {
  const t = useTranslations('capture');
  const signedIn = useSignedIn();
  const count = useInboxCount(signedIn);
  if (!signedIn) return null;
  const waiting = count.data ?? 0;
  return (
    <div className="hidden items-center gap-2 md:flex">
      <Link
        href="/inbox"
        data-capture-inbox-link=""
        aria-label={t('inboxLink', { count: waiting })}
        className="relative inline-flex size-11 items-center justify-center rounded-md border border-border-strong text-text-primary hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 focus-visible:outline-none"
      >
        <InboxIcon aria-hidden="true" className="size-4" />
        {waiting > 0 ? (
          <span
            aria-hidden="true"
            data-capture-count=""
            className="absolute -end-1.5 -top-1.5 min-w-5 rounded-full bg-accent px-1 text-center text-xs leading-5 font-semibold text-accent-foreground"
          >
            {waiting > 99 ? '99+' : waiting}
          </span>
        ) : null}
      </Link>
      <Button
        variant="outline"
        className="h-11"
        aria-keyshortcuts={CAPTURE_SHORTCUTS}
        data-capture-open="header"
        onClick={openQuickCapture}
      >
        <PlusIcon aria-hidden="true" />
        {t('open')}
        <kbd className="hidden rounded border border-border px-1 font-sans text-xs text-text-secondary lg:inline">
          {t('shortcut')}
        </kbd>
      </Button>
    </div>
  );
}

/**
 * The floating button on phones (above the bottom bar, at the inline end), the global shortcut and
 * the dialog itself. Renders nothing until the session is known to be signed in.
 */
export function QuickCapture() {
  const t = useTranslations('capture');
  const signedIn = useSignedIn();
  const open = useQuickCaptureOpen();

  useEffect(() => {
    if (!signedIn) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isCaptureShortcut(event) || isTyping(event.target)) return;
      if (document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
      event.preventDefault();
      openQuickCapture();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [signedIn]);

  if (!signedIn) return null;
  return (
    <>
      <Button
        size="icon"
        aria-label={t('open')}
        aria-keyshortcuts={CAPTURE_SHORTCUTS}
        data-capture-open="fab"
        onClick={openQuickCapture}
        className="fixed end-4 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-30 size-14 rounded-full shadow-lg md:hidden [&_svg:not([class*='size-'])]:size-6"
      >
        <PlusIcon aria-hidden="true" />
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) closeQuickCapture();
        }}
      >
        <DialogContent
          closeLabel={t('close')}
          data-capture-dialog=""
          className="top-[15%] max-h-[calc(85dvh-1rem)] translate-y-0 overflow-y-auto sm:max-w-lg"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById(CAPTURE_TEXT_ID)?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target =
              returnFocus?.isConnected === true ? returnFocus : document.getElementById('main');
            target?.focus();
            returnFocus = null;
          }}
        >
          <CaptureForm />
        </DialogContent>
      </Dialog>
    </>
  );
}

const CAPTURE_TEXT_ID = 'quick-capture-text';
const TEXTAREA =
  'min-h-32 w-full rounded-md border border-border-strong bg-transparent px-3 py-2 text-base leading-7 text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50';

function CaptureForm() {
  const t = useTranslations('capture');
  const ids = useId();
  const [text, setText] = useState(readDraft);
  const [failed, setFailed] = useState(false);
  const create = useCreateCapture();
  const count = useInboxCount();
  const busy = useRef(false);

  async function save() {
    const value = text.trim();
    if (value === '' || busy.current) return;
    busy.current = true;
    writeDraft(text);
    try {
      const saved = await create.mutateAsync(value);
      writeDraft('');
      setFailed(false);
      closeQuickCapture();
      // `null`: kept on this device and sent once the app is back online (P8-02).
      toast({ title: saved === null ? t('savedOffline') : t('saved'), variant: 'success' });
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
    }
  }

  const length = Array.from(text).length;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('title')}</DialogTitle>
        <DialogDescription>{t('description')}</DialogDescription>
      </DialogHeader>
      <label htmlFor={CAPTURE_TEXT_ID} className="sr-only">
        {t('textLabel')}
      </label>
      <textarea
        id={CAPTURE_TEXT_ID}
        dir="auto"
        className={TEXTAREA}
        value={text}
        maxLength={CAPTURE_LIMITS.textMaxLength}
        placeholder={t('placeholder')}
        aria-describedby={`${ids}-hint`}
        onChange={(event) => {
          setText(event.target.value);
          writeDraft(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void save();
        }}
      />
      <DictationButton
        target={() => document.getElementById(CAPTURE_TEXT_ID) as HTMLTextAreaElement | null}
        maxLength={CAPTURE_LIMITS.textMaxLength}
        onInsert={(value) => {
          setText(value);
          writeDraft(value);
        }}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-text-secondary">
        <span id={`${ids}-hint`}>{t('hint')}</span>
        <span
          className={cn(length > CAPTURE_LIMITS.textMaxLength * 0.9 && 'text-text-primary')}
          aria-hidden="true"
        >
          {t('counter', { count: length, max: CAPTURE_LIMITS.textMaxLength })}
        </span>
      </div>
      {failed ? (
        <Alert tone="danger" data-capture-error="">
          {t('failed')}
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          href="/inbox"
          onClick={closeQuickCapture}
          data-capture-inbox-link="dialog"
          className="inline-flex min-h-11 items-center gap-2 rounded-md px-2 text-sm text-accent underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-accent/50 focus-visible:outline-none"
        >
          <InboxIcon aria-hidden="true" className="size-4" />
          {t('inboxLink', { count: count.data ?? 0 })}
        </Link>
        <Button
          type="submit"
          className="h-11"
          disabled={text.trim() === '' || create.isPending}
          data-capture-save=""
        >
          {create.isPending ? t('saving') : failed ? t('retry') : t('save')}
        </Button>
      </div>
    </form>
  );
}
