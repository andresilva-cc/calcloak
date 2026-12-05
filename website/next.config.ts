import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';

import docSources from './src/lib/doc-sources.json' with { type: 'json' };

const websiteDir = path.dirname(fileURLToPath(import.meta.url));
const monorepoRoot = path.resolve(websiteDir, '..');
// Docs are read from the repo at build time. CALCLOAK_DOCS_ROOT renders them from another checkout.
const docsRoot = path.resolve(process.env['CALCLOAK_DOCS_ROOT'] ?? monorepoRoot);

function assertDocSourcesExist(): void {
  const missing = docSources.map(d => path.join(docsRoot, d.file)).filter(p => !existsSync(p));
  if (missing.length === 0) return;
  throw new Error(
    `[website] Docs source file(s) not found:\n${missing.map(p => `  - ${p}`).join('\n')}\n`
    + 'The docs pages are rendered at build time from these repo files. '
    + 'Restore them, or set CALCLOAK_DOCS_ROOT to a checkout that has them.',
  );
}

export default function config(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD) assertDocSourcesExist();

  return {
    output: 'export',
    trailingSlash: true,
    images: { unoptimized: true },
    reactStrictMode: true,
    // @calcloak/ui ships TypeScript source. Its `react` imports would resolve to the repo
    // root's React 18 (the Vite app's), but the App Router rewrites every `react`,
    // `react-dom` and `react/jsx-runtime` import in the bundle, packages/ui included, to
    // Next's built-in React 19. So there's one React instance and no alias is needed
    // (a turbopack.resolveAlias for `react` is ignored for app/ code). Type duplication
    // is handled by `paths` in tsconfig.json.
    transpilePackages: ['@calcloak/ui'],
    outputFileTracingRoot: monorepoRoot,
    turbopack: { root: monorepoRoot },
    env: { CALCLOAK_DOCS_ROOT_RESOLVED: docsRoot },
  };
}
