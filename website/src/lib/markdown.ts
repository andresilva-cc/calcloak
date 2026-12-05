import path from 'node:path';

import rehypeShiki from '@shikijs/rehype';
import { renderMermaidSVG } from 'beautiful-mermaid';
import type { Element, ElementContent, Root as HastRoot } from 'hast';
import { toString as hastToString } from 'hast-util-to-string';
import type { Root as MdastRoot } from 'mdast';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';
import rehypeSlug from 'rehype-slug';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';

import { preMetadata } from './highlight';
import { calcloakTheme } from './shiki-theme';
import { githubBlobUrl, githubTreeUrl } from './site';

export interface TocEntry {
  id: string;
  text: string;
  depth: 2 | 3;
}

export interface RenderedMarkdown {
  title: string;
  tree: HastRoot;
  toc: TocEntry[];
}

export interface RenderOptions {
  /** Repo-relative path of the source file, used to resolve relative links. */
  sourceFile: string;
  /** Repo-relative file path → site route, for docs that have their own page. */
  routes: ReadonlyMap<string, string>;
}

const EXTERNAL = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;

/** Relative links: to another rendered doc → its route; anything else → the file on GitHub. */
function remarkRewriteLinks({ sourceFile, routes }: RenderOptions) {
  return (tree: MdastRoot) => {
    visit(tree, ['link', 'definition', 'image'], (node) => {
      if (node.type !== 'link' && node.type !== 'definition' && node.type !== 'image') return;
      const url = node.url;
      if (!url || url.startsWith('#') || EXTERNAL.test(url)) return;
      const [rawPath = '', hash] = url.split('#');
      const repoPath = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), rawPath)).replace(/^\.\//, '');
      const route = routes.get(repoPath);
      const fragment = hash ? `#${hash}` : '';
      if (route) node.url = `${route}${fragment}`;
      else if (node.type === 'image') node.url = `${githubBlobUrl(repoPath)}?raw=true`;
      else node.url = `${rawPath.endsWith('/') ? githubTreeUrl(repoPath.replace(/\/$/, '')) : githubBlobUrl(repoPath)}${fragment}`;
    });
  };
}

/** Pull the first H1 out of the document; the page renders it. */
function remarkExtractTitle(out: { title: string }) {
  return (tree: MdastRoot) => {
    const index = tree.children.findIndex(n => n.type === 'heading' && n.depth === 1);
    if (index === -1) return;
    const heading = tree.children[index];
    if (heading?.type !== 'heading') return;
    out.title = heading.children.map(c => ('value' in c ? c.value : '')).join('').trim();
    tree.children.splice(index, 1);
  };
}

let diagramCount = 0;

function renderMermaid(source: string): string {
  const prefix = `mmd${++diagramCount}-`;
  return renderMermaidSVG(source, {
    bg: 'var(--color-canvas)',
    fg: 'var(--color-primary)',
    line: 'var(--color-muted)',
    accent: 'var(--color-accent)',
    muted: 'var(--color-secondary)',
    surface: 'var(--color-surface)',
    border: 'var(--color-emphasis)',
    transparent: true,
  })
    // No runtime font fetch; use the site's self-hosted font.
    .replace(/@import url\([^)]*\);?/g, '')
    .replace(/font-family:\s*'Inter'[^;]*;/g, 'font-family: var(--font-sans);')
    // Scope the embedded stylesheet so it can't style other SVGs on the page.
    .replace(/(^|\n)(\s*)text \{/g, '$1$2.diagram text {')
    .replace(/(^|\n)(\s*)svg \{/g, '$1$2.diagram svg {')
    // Unique ids per diagram (markers, gradients).
    .replace(/id="([^"]+)"/g, `id="${prefix}$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`)
    .replace(/href="#([^"]+)"/g, `href="#${prefix}$1"`);
}

/** ```mermaid blocks → SVG at build time; the page renders them with <Diagram>. */
function remarkMermaid() {
  return (tree: MdastRoot) => {
    visit(tree, 'code', (node, index, parent) => {
      if (node.lang !== 'mermaid' || !parent || index === undefined) return;
      let svg: string;
      try {
        svg = renderMermaid(node.value);
      }
      catch (error) {
        // Unsupported diagram type: show readable source instead of failing the build.
        console.warn(`[website] mermaid render failed, showing source: ${String(error)}`);
        return;
      }
      parent.children[index] = {
        type: 'paragraph',
        children: [],
        data: { hName: 'figure', hProperties: { dataDiagramSvg: svg, dataDiagramSource: node.value } },
      };
    });
  };
}

/**
 * Tables: wrapped so wide ones scroll, and the scroller is focusable for keyboard users.
 * Diagrams: labelled with the nearest preceding heading.
 */
function rehypeContextLabels() {
  return (tree: HastRoot) => {
    let heading = '';
    visit(tree, 'element', (node, index, parent) => {
      if (/^h[1-4]$/.test(node.tagName)) {
        heading = hastToString(node).trim();
        return;
      }
      if (node.tagName === 'figure' && typeof node.properties['dataDiagramSvg'] === 'string') {
        node.properties['dataDiagramTitle'] = heading || 'Diagram';
        return;
      }
      if (node.tagName !== 'table' || !parent || index === undefined) return;
      const wrapper: Element = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['table-wrap'], tabIndex: 0, role: 'region', ariaLabel: heading ? `Table: ${heading}` : 'Table' },
        children: [node],
      };
      parent.children[index] = wrapper as ElementContent;
      return 'skip';
    });
  };
}

function rehypeExternalLinks() {
  return (tree: HastRoot) => {
    visit(tree, 'element', (node) => {
      if (node.tagName === 'a' && typeof node.properties['href'] === 'string' && /^https?:\/\//.test(node.properties['href'])) {
        node.properties['target'] = '_blank';
        node.properties['rel'] = ['noopener', 'noreferrer'];
      }
    });
  };
}

function rehypeCollectToc(toc: TocEntry[]) {
  return (tree: HastRoot) => {
    visit(tree, 'element', (node) => {
      if ((node.tagName === 'h2' || node.tagName === 'h3') && typeof node.properties['id'] === 'string') {
        toc.push({ id: node.properties['id'], text: hastToString(node).trim(), depth: node.tagName === 'h2' ? 2 : 3 });
      }
    });
  };
}

export async function renderMarkdown(markdown: string, options: RenderOptions): Promise<RenderedMarkdown> {
  const meta = { title: '' };
  const toc: TocEntry[] = [];
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkExtractTitle, meta)
    .use(remarkRewriteLinks, options)
    .use(remarkMermaid)
    .use(remarkRehype)
    .use(rehypeSlug)
    .use(rehypeAutolinkHeadings, { behavior: 'wrap', test: ['h2', 'h3', 'h4'] })
    .use(rehypeShiki, {
      theme: calcloakTheme,
      lazy: true,
      fallbackLanguage: 'text',
      transformers: [preMetadata],
    })
    .use(rehypeExternalLinks)
    .use(rehypeContextLabels)
    .use(rehypeCollectToc, toc);
  const tree = await processor.run(processor.parse(markdown)) as HastRoot;
  return { title: meta.title, tree, toc };
}
