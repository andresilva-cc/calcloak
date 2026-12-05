import type { Root as HastRoot } from 'hast';
import { codeToHast } from 'shiki';
import type { ShikiTransformer } from 'shiki';

import { calcloakTheme } from './shiki-theme';

/** Keeps the fence language and raw source on <pre>, for the CodeBlock header and Copy button. */
export const preMetadata: ShikiTransformer = {
  pre(node) {
    node.properties['dataLanguage'] = this.options.lang;
    node.properties['dataCode'] = this.source;
  },
};

export function highlight(code: string, lang: string): Promise<HastRoot> {
  return codeToHast(code, { lang, theme: calcloakTheme, transformers: [preMetadata] });
}
