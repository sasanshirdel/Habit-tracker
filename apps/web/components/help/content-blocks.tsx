import { parseContentBlocks, type ContentInline } from '@habit/shared-validation';

/**
 * Renders a help-content body in the strict text format (P10-10 part 1, ADR-0097) as React text
 * nodes: paragraphs, `- ` lists and `**bold**` only. Never `innerHTML` — the text cannot inject
 * markup even if a write rule were bypassed. The admin console previews with the same
 * `parseContentBlocks` model, so customers see what the admin previewed.
 */
export function ContentBlocks({ body }: { body: string }) {
  return (
    <div className="flex flex-col gap-3 leading-7 text-text-primary">
      {parseContentBlocks(body).map((block, i) =>
        block.type === 'paragraph' ? (
          <p key={i}>
            {block.lines.map((line, j) => (
              <span key={j}>
                {j > 0 ? <br /> : null}
                <Inline runs={line} />
              </span>
            ))}
          </p>
        ) : (
          <ul key={i} className="flex list-disc flex-col gap-1 ps-5">
            {block.items.map((item, j) => (
              <li key={j}>
                <Inline runs={item} />
              </li>
            ))}
          </ul>
        ),
      )}
    </div>
  );
}

function Inline({ runs }: { runs: readonly ContentInline[] }) {
  return (
    <>
      {runs.map((run, k) =>
        run.strong ? (
          <strong key={k} className="font-semibold">
            {run.text}
          </strong>
        ) : (
          <span key={k}>{run.text}</span>
        ),
      )}
    </>
  );
}
