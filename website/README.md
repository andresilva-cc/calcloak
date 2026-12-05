# Calcloak website

The public site for Calcloak: landing page and docs. Next.js (App Router) with a static export, Tailwind CSS v4, and shared UI from `packages/ui` (`@calcloak/ui`).

The docs pages render `SELF_HOSTING.md` and `docs/how-its-built.md` from the repo root at build time. Edit those files, not copies. The build fails if either is missing.

## Develop

From the repo root (the site is an npm workspace):

```bash
npm ci
npm -w @calcloak/website run dev     # http://localhost:3001
```

## Build

```bash
npm -w @calcloak/website run build   # writes website/out/
npm -w @calcloak/website run lint
```

Set `CALCLOAK_DOCS_ROOT=/path/to/checkout` to render the docs from another checkout.

## Host anywhere

`website/out/` is plain static files. Upload it to any static host (Netlify, Cloudflare Pages, GitHub Pages, S3, nginx). URLs use trailing slashes (`/docs/self-hosting/` is `docs/self-hosting/index.html`), and `404.html` is the not-found page.

Preview the build locally:

```bash
npx serve website/out
```

URLs and the GitHub link live in `src/lib/site.ts`.
