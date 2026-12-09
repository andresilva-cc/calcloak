# Contributing

Thanks for helping. Bug reports, fixes and small focused features are all welcome. For anything large, open an issue first so we can agree on the shape before you write the code.

## Setup

Follow the local setup in [SELF_HOSTING.md](SELF_HOSTING.md#1-run-it-locally). `npm ci` also installs the git hooks.

## Before you open a PR

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

CI runs the same commands, plus a migration-file consistency check, a migration run against an empty Postgres with the database tests, and a gitleaks secret scan.

## Conventions

- **Commits** follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:` …). commitlint enforces this.
- **Tests** sit next to the code (`*.test.ts`, `__tests__/`). A bug fix comes with a test that fails without it.
- **Schema changes** go in `packages/shared/src/db/schema.ts`, with a migration from `npx drizzle-kit generate`. Don’t hand-edit `drizzle/meta/`.
- **UI strings** live in `packages/web/src/locales/` (en-US and pt-BR). Add the key to both files.
- **Privacy is the product.** A change must never copy event titles, descriptions, attendees or locations into a destination calendar, the database or the logs.

## Git hooks

- **pre-commit**: gitleaks scans staged files (skipped with a warning if gitleaks isn’t installed: `brew install gitleaks`), then lint-staged runs ESLint and Prettier.
- **commit-msg**: commitlint.

## Security

Please don’t open public issues for vulnerabilities. See [SECURITY.md](.github/SECURITY.md).

## Code of conduct

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions are licensed under [AGPL-3.0-only](LICENSE).
