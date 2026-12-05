import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import { defineConfig, loadEnv } from 'vite';
import type { Plugin } from 'vite';

import { buildContentSecurityPolicy } from './src/lib/csp';

const ENV_DIR = fileURLToPath(new URL('../..', import.meta.url));

// Built from VITE_API_BASE_URL so hosts need no hand-edited CSP. Build only: the dev server needs inline HMR code.
function cspMetaTag(apiBaseUrl: string | undefined): Plugin {
  return {
    name: 'calcloak-csp-meta',
    apply: 'build',
    transformIndexHtml: () => [
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', 'content': buildContentSecurityPolicy(apiBaseUrl) },
        injectTo: 'head-prepend',
      },
    ],
  };
}

export default defineConfig(({ mode }) => {
  // Build-time settings from the repo-root .env (shared with the API and engine) or the real environment.
  const env = loadEnv(mode, ENV_DIR, '');
  // Source-map upload is optional: needs SENTRY_AUTH_TOKEN, SENTRY_ORG and SENTRY_PROJECT.
  const hasSentryToken = Boolean(env['SENTRY_AUTH_TOKEN'] && env['SENTRY_ORG'] && env['SENTRY_PROJECT']);
  const releaseSha = env['VITE_RELEASE_SHA'] ?? env['VERCEL_GIT_COMMIT_SHA'] ?? 'dev';

  return {
    envDir: ENV_DIR,
    build: {
      // Generate source maps only when uploading to Sentry.
      // Without the auth token, no .map files are written so they can't be served publicly.
      sourcemap: hasSentryToken,
      rollupOptions: {
        output: {
          manualChunks(id) {
            // React core — smallest possible initial chunk
            if (id.includes('/node_modules/react/') || id.includes('/node_modules/react-dom/')) {
              return 'vendor-react';
            }
            // React Router
            if (id.includes('/node_modules/react-router') || id.includes('/node_modules/@remix-run/')) {
              return 'vendor-router';
            }
            // Radix UI primitives — large but shared across all authenticated pages
            if (id.includes('/node_modules/@radix-ui/')) {
              return 'vendor-radix';
            }
            // Sentry — only loaded after init, keep separate for caching
            if (id.includes('/node_modules/@sentry/')) {
              return 'vendor-sentry';
            }
            // i18next + react-i18next — stable locale chunk, cached across app deploys
            if (
              id.includes('/node_modules/i18next') ||
              id.includes('/node_modules/react-i18next') ||
              id.includes('/node_modules/i18next-browser-languagedetector')
            ) {
              return 'vendor-i18n';
            }
          },
        },
      },
    },
    define: {
      'import.meta.env.VITE_RELEASE_SHA': JSON.stringify(releaseSha),
    },
    plugins: [
      tailwindcss(),
      react(),
      cspMetaTag(env['VITE_API_BASE_URL']),
      // Only upload source maps when the Sentry upload env vars are present.
      ...(hasSentryToken
        ? [
            sentryVitePlugin({
              authToken: env['SENTRY_AUTH_TOKEN'],
              org: env['SENTRY_ORG'],
              project: env['SENTRY_PROJECT'],
              release: {
                name: releaseSha,
              },
              sourcemaps: {
                // Delete source maps from the output directory after upload so they
                // are never publicly served even in a successful CI build.
                filesToDeleteAfterUpload: ['dist/**/*.map'],
              },
            }),
          ]
        : []),
    ],
  };
});
