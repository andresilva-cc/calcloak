'use client';

import { useEffect, useRef, useState } from 'react';

import { cn } from '@calcloak/ui/utils';

import type { TocEntry } from '@/lib/markdown';

/** Matches scroll-padding-top (5rem) plus a small margin. */
const ACTIVE_OFFSET = 100;

export function DocToc({ entries, track }: { entries: TocEntry[]; track: boolean }) {
  const [active, setActive] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!track) return;
    let frame = 0;
    function update() {
      frame = 0;
      let current: string | null = null;
      for (const e of entries) {
        const el = document.getElementById(e.id);
        if (el && el.getBoundingClientRect().top <= ACTIVE_OFFSET) current = e.id;
        else if (el) break;
      }
      // The last sections can't scroll up to the offset, so at the bottom the last entry wins.
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      setActive(atBottom && entries.length > 0 ? entries[entries.length - 1]!.id : current);
    }
    function onScroll() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [entries, track]);

  useEffect(() => {
    if (!active) return;
    listRef.current?.querySelector(`a[href="#${CSS.escape(active)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <ul ref={listRef} className="border-l border-subtle text-sm">
      {entries.map(e => (
        <li key={e.id}>
          <a
            href={`#${e.id}`}
            aria-current={e.id === active ? 'location' : undefined}
            className={cn(
              '-ml-px block border-l-2 py-1 pr-2 leading-snug no-underline transition-colors focus-visible:-outline-offset-2',
              e.depth === 3 ? 'pl-6 text-xs-plus' : 'pl-3',
              e.id === active ? 'border-accent text-primary' : 'border-transparent text-secondary hover:text-primary',
            )}
          >
            {e.text}
          </a>
        </li>
      ))}
    </ul>
  );
}
