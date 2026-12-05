<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logos/calcloak-mark-accent-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/logos/calcloak-mark-accent.svg" />
    <img src="docs/logos/calcloak-mark-accent.svg" alt="Calcloak logo" width="64" />
  </picture>
  <br />
  Calcloak
</h1>

<p align="center">
  Your personal events show up as <b>Busy</b> in your work calendar. Coworkers see you’re unavailable. They never see why.
</p>

<p align="center">
  Open source (AGPL-3.0) · Self-hostable · Google Calendar + Microsoft 365 / Outlook
</p>

<p align="center">
  <a href="https://github.com/andresilva-cc/calcloak/actions/workflows/ci.yml"><img src="https://github.com/andresilva-cc/calcloak/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0" /></a>
</p>

---

## What it does

You have a personal calendar (or three) and a work calendar. Colleagues book over your dentist appointment because they can’t see it. Sharing the personal calendar would show them everything.

Calcloak watches the calendars you choose and mirrors every event into another calendar as an opaque **Busy** block: same start and end, nothing else. The title, description, attendees, location and links stay where they were.

## How it works

```mermaid
flowchart LR
    subgraph Personal["Your personal calendars"]
        G["Google<br/>Dentist 14:00"]
        O["Outlook.com<br/>School pickup 17:30"]
    end
    subgraph Calcloak["Calcloak (your server)"]
        API["API<br/>OAuth, webhooks"]
        ENG["Engine<br/>sync worker"]
        DB[("Postgres<br/>tokens encrypted")]
        R[("Redis<br/>queues, locks")]
    end
    W["Work calendar<br/>Busy 14:00<br/>Busy 17:30"]

    G -- "change notification" --> API
    O -- "change notification" --> API
    API --> R --> ENG
    ENG -- "read start/end" --> G
    ENG -- "read start/end" --> O
    ENG -- "write busy block" --> W
    ENG --- DB
```

1. You connect accounts with OAuth and create **mappings** (source calendar → destination calendar).
2. Google and Microsoft notify Calcloak when a source calendar changes. Calcloak also polls every 15 minutes, which is all it does without a public URL.
3. The engine reads only what it needs, creates, moves or deletes the matching busy block, and tags it so it never syncs its own blocks back (loop prevention).

An architecture overview, covering the sync engine’s trade-offs and the privacy model, is in [docs/how-its-built.md](docs/how-its-built.md).

## Features

- **Google and Microsoft**: Google Calendar, Google Workspace, Outlook.com and Microsoft 365, in any combination.
- **Many accounts, many mappings**: several personal calendars into one work calendar, or one into several.
- **One-way or two-way**: two-way mappings block time in both directions without echoing blocks back.
- **Near real-time**: Google push channels and Microsoft Graph subscriptions, renewed automatically, with polling as a fallback.
- **Block type per mapping**: plain Busy, or Out of office / Focus time on Google destinations.
- **Delete safety**: if a sync cycle would delete an unusual share of your blocks (40% and at least 50), the mapping pauses and asks you instead.
- **Handles the edge cases**: recurring series and exceptions, all-day events, time zones, events marked free, read-only subscribed calendars. Syncs 90 days ahead.
- **Tells you when something breaks**: in-app and email notifications when an account needs reconnecting or permission is lost.
- **Private by design**: OAuth tokens encrypted at rest (AES-256-GCM), event content never stored, passwordless sign-in.
- **Closed by default**: the first account becomes the admin, and everyone else needs an invite code or approval.
- **English and Portuguese (BR)** UI.

## Stack

| Layer        | Tech                                                 |
| ------------ | ---------------------------------------------------- |
| Web app      | React 18, Vite, Tailwind CSS v4, shadcn/ui (Radix)   |
| API          | Node 22, Hono, Drizzle ORM                           |
| Sync engine  | BullMQ workers, Google Calendar API, Microsoft Graph |
| Data         | PostgreSQL 16+, Redis 7+                             |
| Project site | Next.js static export (`website/`)                   |
| Tooling      | TypeScript (strict), Vitest, ESLint, gitleaks        |

```
packages/
  web/      React SPA
  api/      Hono REST API, auth, OAuth, webhook receiver
  engine/   BullMQ sync worker
  shared/   DB schema, types, crypto, email templates
  ui/       Design tokens and components shared by web/ and website/
website/    Public project site (calcloak.com)
drizzle/    SQL migrations
```

## Run it locally

First create your own OAuth app with Google and/or Microsoft. The [self-hosting guide](SELF_HOSTING.md#2-google-create-your-own-oauth-client) walks through it; that’s where most of the setup time goes. You also need Node 22 and Docker. With the credentials in hand:

```bash
git clone https://github.com/andresilva-cc/calcloak.git && cd calcloak
npm ci
cp .env.example .env            # add ENCRYPTION_KEY, JWT_SECRET, OAuth credentials
docker compose up -d            # Postgres + Redis
npm run db:migrate

npm -w @calcloak/api run dev    # :3000
npm -w @calcloak/engine run dev
npm -w @calcloak/web run dev    # :5173
```

Open http://localhost:5173 and sign in with your email. Locally, the sign-in link is printed in the API’s terminal. The first account becomes the admin; anyone after that needs an invite code (`npm run invite:create`) or your approval at `/admin`.

To run it for real, with HTTPS, webhooks, email, backups and upgrades, see **[SELF_HOSTING.md](SELF_HOSTING.md)**.

## Development

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Architecture notes, scenarios and runbooks live in [`docs/`](docs/README.md).

Calcloak was written by AI coding agents (Claude Code), from my product idea and direction.

## License

[AGPL-3.0-only](LICENSE) © André Silva. You can run, modify and share Calcloak. If you run a modified version as a service for others, the AGPL requires you to offer them its source.
