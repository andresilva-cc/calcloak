import { readFile } from 'node:fs/promises';

import type { Root as HastRoot } from 'hast';
import { cache } from 'react';

import { DOC_SOURCES, docSourcePath } from './doc-sources';
import type { DocSource } from './doc-sources';
import { renderMarkdown } from './markdown';
import type { TocEntry } from './markdown';

export interface Doc extends DocSource {
  title: string;
  tree: HastRoot;
  toc: TocEntry[];
}

export function docRoute(slug: string): string {
  return `/docs/${slug}/`;
}

const ROUTES: ReadonlyMap<string, string> = new Map(DOC_SOURCES.map(d => [d.file, docRoute(d.slug)]));

export const getDoc = cache(async (slug: string): Promise<Doc | undefined> => {
  const source = DOC_SOURCES.find(d => d.slug === slug);
  if (!source) return undefined;
  const filePath = docSourcePath(source);
  let markdown: string;
  try {
    markdown = await readFile(filePath, 'utf8');
  }
  catch (error) {
    throw new Error(`[website] Can't read docs source ${filePath}: ${String(error)}`);
  }
  const rendered = await renderMarkdown(markdown, { sourceFile: source.file, routes: ROUTES });
  return { ...source, ...rendered, title: rendered.title || source.navTitle };
});

export { DOC_SOURCES };
