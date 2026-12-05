import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import type { Components } from 'hast-util-to-jsx-runtime';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';

import { codePre } from '@/components/code-pre';
import { Diagram } from '@/components/diagram';
import { highlight } from '@/lib/highlight';

/** Natural size from the viewBox; width/height attributes are dropped so CSS can fit it. */
function prepareSvg(svg: string, label: string) {
  const [, , w = '0', h = '0'] = /viewBox="([\d.\s-]+)"/.exec(svg)?.[1]?.trim().split(/\s+/) ?? [];
  const width = Math.round(Number(w));
  const height = Math.round(Number(h));
  const cleaned = svg.replace(/<svg\b[^>]*>/, tag => tag
    .replace(/\s(?:width|height)="[^"]*"/g, '')
    .replace(/^<svg/, `<svg role="img" aria-label="${label.replace(/"/g, '&quot;')}"`));
  return { svg: cleaned, width, height };
}

export async function DiagramFigure({ svg, source, title }: { svg: string; source: string; title: string }) {
  const prepared = prepareSvg(svg, `Diagram: ${title}. Source below.`);
  const sourceTree = await highlight(source, 'mermaid');
  const sourceBlock = toJsxRuntime(sourceTree, {
    Fragment,
    jsx,
    jsxs,
    components: { pre: codePre({ flat: true, label: 'Mermaid', ariaLabel: `Diagram source: ${title}` }) } as Partial<Components>,
  });
  return <Diagram {...prepared} title={title} sourceBlock={sourceBlock} />;
}
