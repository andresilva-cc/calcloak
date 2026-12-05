import type { Root as HastRoot } from 'hast';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import type { Components } from 'hast-util-to-jsx-runtime';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';

import { codePre } from '@/components/code-pre';
import type { PreProps } from '@/components/code-pre';
import { DiagramFigure } from '@/components/diagram-figure';

type Props = Record<string, unknown> & { children?: React.ReactNode };

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function Figure(props: Props) {
  const svg = str(props['data-diagram-svg']);
  if (svg) {
    return <DiagramFigure svg={svg} source={str(props['data-diagram-source']) ?? ''} title={str(props['data-diagram-title']) ?? 'Diagram'} />;
  }
  return <figure>{props.children}</figure>;
}

/** Renders a hast tree (markdown or Shiki output) to React with the site's components. */
export function RenderedHast({ tree, pre }: { tree: HastRoot; pre?: (props: PreProps) => React.ReactNode }) {
  return toJsxRuntime(tree, {
    Fragment,
    jsx,
    jsxs,
    components: { pre: pre ?? codePre(), figure: Figure } as Partial<Components>,
  });
}
