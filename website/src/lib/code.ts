const LABELS: Record<string, string> = {
  bash: 'Terminal',
  sh: 'Terminal',
  shell: 'Terminal',
  shellscript: 'Terminal',
  zsh: 'Terminal',
  console: 'Terminal',
  env: '.env',
  dotenv: '.env',
  sql: 'SQL',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  javascript: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  jsx: 'JSX',
  json: 'JSON',
  jsonc: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  ini: 'INI',
  dockerfile: 'Dockerfile',
  docker: 'Dockerfile',
  nginx: 'nginx',
  caddy: 'Caddyfile',
  caddyfile: 'Caddyfile',
  html: 'HTML',
  css: 'CSS',
  diff: 'Diff',
  md: 'Markdown',
  markdown: 'Markdown',
  mermaid: 'Mermaid',
  text: 'Text',
  txt: 'Text',
  plaintext: 'Text',
};

export function isTerminal(lang: string | undefined): boolean {
  return LABELS[lang?.toLowerCase() ?? ''] === 'Terminal';
}

export function codeLabel(lang: string | undefined): string {
  if (!lang) return 'Text';
  return LABELS[lang.toLowerCase()] ?? lang;
}

/**
 * Text for the copy button. Terminal blocks lose comment lines and trailing `# comments`,
 * because zsh doesn't treat a pasted `#` as a comment.
 */
export function copyText(code: string, lang: string | undefined): string {
  const lines = code.replace(/\n+$/, '').split('\n');
  if (!isTerminal(lang)) return lines.join('\n');
  return lines
    .filter(line => !/^\s*#/.test(line))
    .map(line => line.replace(/\s+#.*$/, '').trimEnd())
    .join('\n');
}
