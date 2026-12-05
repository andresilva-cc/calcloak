import { cn } from '@calcloak/ui/utils';

import { CopyButton } from '@/components/copy-button';
import { codeLabel, copyText } from '@/lib/code';

interface CodeBlockProps {
  /** Fence language; drives the header label and what Copy puts on the clipboard. */
  lang: string | undefined;
  /** Raw source. */
  code: string;
  /** Highlighted content of the <pre> (Shiki's <code> element). */
  children: React.ReactNode;
  /** Overrides the scroll region's name; the visible label stays the same. */
  ariaLabel?: string;
  /** Header label override (e.g. a file name). */
  label?: string;
  /** Flat variant for blocks nested inside another frame. */
  flat?: boolean;
  className?: string;
}

export function CodeBlock({ lang, code, children, ariaLabel, label, flat, className }: CodeBlockProps) {
  const name = label ?? codeLabel(lang);
  return (
    <div
      className={cn(
        'code-block overflow-hidden bg-surface',
        flat ? 'border-t border-subtle' : 'rounded-lg border border-subtle',
        className,
      )}
    >
      <div className="flex h-11 items-center justify-between gap-3 border-b border-subtle pl-4 pr-1.5">
        <span className="select-none font-mono text-xs text-secondary">{name}</span>
        <CopyButton text={copyText(code, lang)} label={name} />
      </div>
      <pre
        tabIndex={0}
        role="region"
        aria-label={ariaLabel ?? `${name} code`}
        className={cn('shiki calcloak', !flat && 'rounded-b-[7px]')}
      >
        {children}
      </pre>
    </div>
  );
}
