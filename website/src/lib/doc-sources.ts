import path from 'node:path';

import sources from './doc-sources.json';

export interface DocSource {
  slug: string;
  /** Path relative to the repo root. The repo file is the single source of truth. */
  file: string;
  navTitle: string;
  summary: string;
}

export const DOC_SOURCES: readonly DocSource[] = sources;

/** Repo root the docs are read from; resolved in next.config.ts (CALCLOAK_DOCS_ROOT overrides). */
export function docsRoot(): string {
  const root = process.env['CALCLOAK_DOCS_ROOT_RESOLVED'];
  if (!root) throw new Error('[website] CALCLOAK_DOCS_ROOT_RESOLVED is not set; it comes from next.config.ts.');
  return root;
}

export function docSourcePath(source: DocSource): string {
  return path.join(docsRoot(), source.file);
}

/** Docs sidebar order; also drives previous/next links. */
export const DOCS_NAV: readonly { href: string; label: string }[] = [
  { href: '/docs/', label: 'Overview' },
  ...DOC_SOURCES.map(d => ({ href: `/docs/${d.slug}/`, label: d.navTitle })),
];
