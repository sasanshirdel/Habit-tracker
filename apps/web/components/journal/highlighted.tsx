import type { JournalTextRange } from '@habit/shared-types';
import { Fragment } from 'react';

/**
 * Text with its search matches marked (`<mark>`); ranges come from the API (UTF-16 offsets into
 * exactly this text, computed by the shared normaliser, so Arabic ي matches Persian ی).
 */
export function Highlighted({
  text,
  ranges,
}: {
  text: string;
  ranges: readonly JournalTextRange[];
}) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach((range, i) => {
    if (range.start > at)
      parts.push(<Fragment key={`t${i}`}>{text.slice(at, range.start)}</Fragment>);
    parts.push(
      <mark
        key={`m${i}`}
        className="rounded-sm bg-accent/20 px-0.5 text-text-primary"
        data-match=""
      >
        {text.slice(range.start, range.end)}
      </mark>,
    );
    at = range.end;
  });
  if (at < text.length) parts.push(<Fragment key="tail">{text.slice(at)}</Fragment>);
  return <>{parts}</>;
}
