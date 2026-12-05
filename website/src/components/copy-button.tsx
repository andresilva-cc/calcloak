'use client';

import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@calcloak/ui/button';

type State = 'idle' | 'copied' | 'failed';

/** Copies `text`. `label` completes the accessible name: "Copy {label} code". */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<State>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  function show(next: State) {
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2000);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      show('copied');
    }
    catch {
      show('failed');
    }
  }

  return (
    <Button type="button" variant="ghost" size="sm" onClick={() => void copy()}>
      {state === 'copied'
        ? <Check className="size-3.5 text-success" aria-hidden="true" />
        : <Copy className="size-3.5" aria-hidden="true" />}
      <span className="min-w-[3.25rem] text-left">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Couldn’t copy' : 'Copy'}
      </span>
      <span className="sr-only">{` ${label} code`}</span>
      <span role="status" className="sr-only">
        {state === 'copied' ? 'Copied to clipboard' : state === 'failed' ? 'Couldn’t copy. Select the code and copy it manually.' : ''}
      </span>
    </Button>
  );
}
