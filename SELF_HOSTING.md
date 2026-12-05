# Self-hosting Calcloak

This guide takes you from a fresh clone to a running instance: first on your laptop, then on a public server with real-time sync.

## What it takes

Rough estimates for a first-time setup. Most of the time goes into the Google and Microsoft consoles, not into Calcloak.

| Step                                                                                                                                                                                                                | Estimate                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Google OAuth client: project, consent screen, scopes, test users ([section 2](#2-google-create-your-own-oauth-client))                                                                                              | ~30&#8288;–&#8288;60&nbsp;min |
| Microsoft app registration, which may need a free tenant first ([section 3](#3-microsoft-create-your-own-app-registration))                                                                                         | ~30&#8288;–&#8288;60&nbsp;min |
| Local run, once those exist ([section 1](#1-run-it-locally))                                                                                                                                                        | ~15 min                       |
| Public deploy with HTTPS for webhooks ([sections 4–7](#4-webhooks-need-a-public-https-url))                                                                                                                         | ~1–2 h                        |
| _Optional, only when opening the instance to the public:_ Google verification (privacy policy, terms, scope justifications, demo video) and Microsoft publisher verification (needs a Microsoft Partner Network ID) | weeks                         |

Work or school accounts (Microsoft 365, Google Workspace) may need an IT admin to approve your app before they can connect. That’s outside your control.

## What you’re running

| Piece  | What it is                                                                    | Needs                           |
| ------ | ----------------------------------------------------------------------------- | ------------------------------- |
| API    | Hono HTTP server (`packages/api`): sign-in, OAuth, settings, webhook receiver | Node 22, Postgres, Redis        |
| Engine | BullMQ worker (`packages/engine`): runs every sync, renews webhooks, cleanup  | Node 22, Postgres, Redis        |
| Web    | React SPA (`packages/web`), built to static files                             | Any static host                 |
| Data   | PostgreSQL 16+ and Redis 7+                                                   | Persistent storage for Postgres |

Postgres holds everything that matters: users, connected accounts (tokens encrypted with `ENCRYPTION_KEY`), mappings, and the links between source events and busy blocks. Redis holds queues, locks, rate limits and short-lived sign-in tokens. Losing Redis is recoverable (the engine rebuilds its schedules at boot). Losing Postgres or `ENCRYPTION_KEY` is not.

## 1. Run it locally

Prerequisites: Node 22 (`nvm use` reads `.nvmrc`), npm 10+, Docker.

```bash
git clone https://github.com/andresilva-cc/calcloak.git
cd calcloak
npm ci
cp .env.example .env
docker compose up -d          # Postgres 16 on :5432, Redis 7 on :6379
```

Fill in `.env`:

```bash
openssl rand -hex 32      # → ENCRYPTION_KEY
openssl rand -base64 32   # → JWT_SECRET
```

Add your Google and/or Microsoft OAuth credentials (sections 2 and 3). You can start with just one provider. Then create the schema and start the three processes, each in its own terminal:

```bash
npm run db:migrate
npm -w @calcloak/api run dev       # http://localhost:3000
npm -w @calcloak/engine run dev
npm -w @calcloak/web run dev       # http://localhost:5173
```

Open http://localhost:5173 and enter your email. Without an email provider configured, the API prints the sign-in link and a 6-digit code to its terminal (development only). Open that link in the same browser. The first account on a fresh database becomes the admin; anyone who signs up after that waits for your approval (see [Access control](#access-control)).

Locally there are no webhooks, so changes sync on the polling schedule (every 15 minutes by default; set `SYNC_POLL_INTERVAL_MS=60000` in `.env` to make testing faster).

## 2. Google: create your own OAuth client

Every instance needs its own OAuth client. Calcloak never uses a shared one.

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project (e.g. “Calcloak”).
2. **APIs & Services → Library**: enable **Google Calendar API**.
3. **Google Auth Platform → Branding / Audience** (older consoles call this the “OAuth consent screen”):
   - User type: **External**, unless every account you’ll connect belongs to one Google Workspace organization. In that case choose **Internal**, which needs no verification.
   - Fill in the app name and the support and developer emails.
4. **Data access → Add or remove scopes**, add exactly:
   - `https://www.googleapis.com/auth/calendar`
   - `https://www.googleapis.com/auth/userinfo.email`
   - `openid`
5. **Clients → Create client → Web application**. Under **Authorized redirect URIs** add:
   - `http://localhost:3000/v1/accounts/connect/google/callback`
   - `https://<your-api-host>/v1/accounts/connect/google/callback` (for production)
6. Copy the client ID and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

### Testing mode vs verification

`calendar` is a _sensitive_ scope, so an External app’s publishing status matters:

- **Testing**: only the Google accounts you add under **Audience → Test users** can connect (up to 100). Google expires refresh tokens for these apps after 7 days, so every Google account has to be reconnected each week. Use this to try Calcloak, not to run it.
- **In production, unverified**: anyone can connect, but they first see a “Google hasn’t verified this app” screen (choose _Advanced → Go to …_). Google caps unverified apps at 100 users. Refresh tokens don’t expire on a schedule. For a personal or family instance, this is the usual setting.
- **In production, verified**: no warning and no user cap. Verification means Google reviews your app, and you need a privacy policy and terms on a domain you own. It’s only worth it if you’re opening the instance to the public.

Google changes these rules from time to time. Check the current wording in the console.

## 3. Microsoft: create your own app registration

1. In the [Azure portal](https://portal.azure.com/) (Microsoft Entra ID), open **App registrations → New registration**.
   - If the portal says your account isn’t in a directory, create a free tenant first ([Microsoft 365 Developer Program](https://developer.microsoft.com/microsoft-365/dev-program) or an Azure free account).
2. Name it “Calcloak”. For **Supported account types**, choose **Accounts in any organizational directory and personal Microsoft accounts**. Calcloak signs in through the `common` endpoint, so it needs both work/school and Outlook.com accounts.
3. **Redirect URI**: platform **Web**, then:
   - `http://localhost:3000/v1/accounts/connect/microsoft/callback`
   - after creating it, add `https://<your-api-host>/v1/accounts/connect/microsoft/callback` under **Authentication**
4. **API permissions → Add a permission → Microsoft Graph → Delegated**, add exactly:
   - `Calendars.ReadWrite`
   - `offline_access`
   - `User.Read`

   None of these need admin consent in a default tenant. Some organizations block user consent to third-party apps, and an IT admin then has to approve the app for their tenant.

5. **Certificates & secrets → New client secret**. Copy the **Value** (not the ID) into `MICROSOFT_CLIENT_SECRET`. Note the expiry: when it lapses, Microsoft sign-in breaks until you rotate it.
6. Copy **Application (client) ID** from the Overview page into `MICROSOFT_CLIENT_ID`.

## 4. Webhooks need a public HTTPS URL

With webhooks, a change in a source calendar syncs within seconds. Without them, the engine polls every 15 minutes.

- Google push channels and Microsoft Graph subscriptions both call `https://<your-api-host>/v1/webhooks/google` and `/v1/webhooks/microsoft`. The URL must be **HTTPS with a valid certificate** and reachable from the internet. Self-signed certificates and `localhost` don’t work.
- Set `WEBHOOK_CALLBACK_BASE_URL` on the **engine** to the API’s public base URL (usually the same as `API_BASE_URL`). If it’s unset, the engine doesn’t create subscriptions and polls instead.
- The engine renews subscriptions before they expire (Google channels last up to about a week, Graph calendar subscriptions about three days). If deliveries stop arriving while polling still sees changes, the engine logs a zero-delivery warning.
- To try webhooks locally, put the API behind a tunnel (Cloudflare Tunnel, ngrok) and use the tunnel URL for `API_BASE_URL` and `WEBHOOK_CALLBACK_BASE_URL`. Add the tunnel’s callback URLs to both OAuth apps.

## 5. Environment variables

One `.env` (or your platform’s variables) feeds every process. The API and engine read it at runtime. The web app only sees `VITE_*` variables, and only at **build time**.

### Required

| Variable                                         | Used by                 | What it is                                                                                                                                                                                  |
| ------------------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                   | API, engine, migrations | Postgres connection string.                                                                                                                                                                 |
| `REDIS_URL`                                      | API, engine             | Redis connection string. `rediss://` for TLS.                                                                                                                                               |
| `ENCRYPTION_KEY`                                 | API, engine             | 64 hex chars (`openssl rand -hex 32`). Encrypts OAuth tokens at rest with AES-256-GCM. Use the same value on both services, and back it up. If you lose it, every account has to reconnect. |
| `JWT_SECRET`                                     | API                     | 32+ chars (`openssl rand -base64 32`). Signs session access tokens. Rotating it signs everyone out.                                                                                         |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`       | API, engine             | From section 2. Leave empty if you don’t use Google.                                                                                                                                        |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | API, engine             | From section 3. Leave empty if you don’t use Microsoft.                                                                                                                                     |
| `API_BASE_URL`                                   | API                     | Public URL of the API. OAuth redirect URIs are built from it.                                                                                                                               |
| `WEB_BASE_URL`                                   | API, engine             | Public URL of the web app. Used for the CORS allow-list and email links. Must be `https://` when `NODE_ENV=production`.                                                                     |
| `VITE_API_BASE_URL`                              | web (build)             | Where the browser calls the API.                                                                                                                                                            |
| `NODE_ENV`                                       | all                     | `production` in production: secure cookies, strict CORS, and no sign-in links in logs.                                                                                                      |
| `PORT`                                           | API                     | HTTP port. Most platforms inject it.                                                                                                                                                        |
| `TRUSTED_PROXY_COUNT`                            | API                     | Optional, default `1`. How many reverse proxies in front of the API append to `X-Forwarded-For`; used to find the client IP for rate limits. `0` = no proxy. See section 7.                 |

### Email

Sign-in is passwordless: Calcloak emails a link and a 6-digit code. **In production you need an email provider**, or nobody can sign in.

| Variable                       | Used by     | What it is                                                                                                                                                               |
| ------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RESEND_API_KEY`, `EMAIL_FROM` | API, engine | [Resend](https://resend.com) API key and a sender on a domain you’ve verified there, e.g. `"Calcloak <noreply@example.com>"`. While either is unset, sending is skipped. |
| `SUPPORT_EMAIL`                | API, engine | Shown in email footers. The line is left out when unset.                                                                                                                 |

The engine also emails users when something needs their attention: an account got disconnected, permission was lost, or a safety threshold paused a mapping. `NOTIFICATION_EMAIL_COOLDOWN_SECONDS` (default 86400) limits how often it sends the same alert.

### Access control

| Variable                   | Used by | What it is                                                                                                                                                                                                                                           |
| -------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVITE_ONLY_REGISTRATION` | API     | On unless set to `false`. New accounts wait as _pending_ until an admin approves them at `/admin` or they redeem an invite code. Set it to `false` only if you want anyone who finds your URL to be able to sync through your server and OAuth apps. |

Your instance is on a public URL, so this gate is what keeps strangers out:

1. **Sign in first.** The first account created on an empty database becomes an active admin automatically.
2. **Let others in** with an invite code they enter after signing in: `npm run invite:create -- --uses 5` (add `--expires <ISO date>`, e.g. `--expires 2030-01-01T00:00:00Z`, for an expiry). Or approve them at `/admin`.

Recovery: if no account is an admin (for example, after restoring a database where no admin exists), promote one by hand:

```sql
UPDATE users SET role = 'admin', status = 'active' WHERE email = 'you@example.com';
```

### Webhooks

| Variable                    | Used by | What it is                                                          |
| --------------------------- | ------- | ------------------------------------------------------------------- |
| `WEBHOOK_CALLBACK_BASE_URL` | engine  | Public HTTPS base URL of the API (section 4). Unset = polling only. |

### Web app (build time, optional)

| Variable                                            | What it is                                                                                                                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_SUPPORT_EMAIL`                                | Adds “Contact support” links to the footer and error pages.                                                                                                                  |
| `VITE_TERMS_URL`, `VITE_PRIVACY_URL`                | Your own terms and privacy policy. Calcloak ships none, because the person running an instance is the one responsible for it. With both set, the sign-in page links to them. |
| `VITE_SENTRY_DSN`                                   | Browser error reporting.                                                                                                                                                     |
| `VITE_VERCEL_ANALYTICS`                             | `true` loads Vercel Analytics and Speed Insights (only useful on Vercel).                                                                                                    |
| `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` | Uploads source maps during the build. All three are required.                                                                                                                |
| `VITE_RELEASE_SHA`                                  | Release name reported to Sentry (default `dev`; Vercel’s commit SHA is picked up automatically).                                                                             |

### Observability (optional)

| Variable             | Used by     | What it is                                                                                                            |
| -------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------- |
| `SENTRY_DSN`         | API, engine | Error tracking. Without it, errors only go to the logs.                                                               |
| `SENTRY_SAMPLE_RATE` | API, engine | Error event sample rate (default 0.25).                                                                               |
| `LOG_LEVEL`          | API, engine | `trace` … `fatal` (default `info`). Logs are JSON on stdout.                                                          |
| `RELEASE_SHA`        | API, engine | Commit SHA shown in `/health`, the engine heartbeat and Sentry (default `dev`; Railway’s is picked up automatically). |

### Database and tuning (optional, defaults are fine)

| Variable                                                                                                 | Default              | What it is                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_SSL`                                                                                           | off                  | `require` turns on TLS to Postgres (most managed providers need it).                                                                            |
| `DATABASE_POOL_MAX`                                                                                      | 10                   | Postgres pool size per process. About 25 suits the default worker concurrency.                                                                  |
| `SYNC_WORKER_CONCURRENCY`                                                                                | 10                   | Sync jobs run in parallel. A per-user lock still serialises each user’s jobs.                                                                   |
| `SYNC_POLL_INTERVAL_MS`                                                                                  | 900000               | Polling interval per user (15 min).                                                                                                             |
| `SUBSCRIBED_POLL_INTERVAL_MS`                                                                            | 3600000              | Polling for read-only subscribed calendars, which can’t send webhooks.                                                                          |
| `PROVIDER_QUOTA_GOOGLE_DAILY`, `PROVIDER_QUOTA_MICROSOFT_DAILY`                                          | 1000000              | Estimated daily API-call ceiling per provider. Sync cycles pause at `PROVIDER_QUOTA_TRIP_RATIO` (0.8) × the ceiling and resume at UTC midnight. |
| `WEBHOOK_USER_CAP_PER_MIN`                                                                               | 120                  | Most webhook events queued per user per minute.                                                                                                 |
| `WEBHOOK_USER_BREAKER_CONSEC`, `WEBHOOK_USER_BACKOFF_SECONDS`                                            | 3, 300               | After this many over-cap minutes in a row, that user’s webhooks pause for the backoff period.                                                   |
| `WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES`                                                                   | 1440                 | Window for the “webhooks subscribed but nothing arriving” warning.                                                                              |
| `TRANSIENT_ERROR_SUSTAINED_MS`, `TRANSIENT_ERROR_RESET_GAP_MS`, `TRANSIENT_ERROR_ESCALATION_COOLDOWN_MS` | 60000, 30000, 900000 | When repeated network blips (e.g. Redis reconnects) count as an outage worth reporting.                                                         |
| `FEATURE_FLAGS`                                                                                          | empty                | Comma-separated global feature flags.                                                                                                           |

## 6. Postgres and Redis

- **Postgres 16+**: any managed service (Railway, Neon, Supabase, RDS) or your own. Calcloak only uses standard SQL, with no extensions. Set `DATABASE_SSL=require` if your provider needs TLS.
- **Redis 7+**: managed Redis, Upstash, or your own. Don’t use an eviction policy that drops keys (`allkeys-lru` and similar), because BullMQ needs its keys to stick around. `noeviction` is the safe choice. Persistence (AOF or RDB) is nice to have but optional. If Redis is wiped, the engine rebuilds every user’s schedule at boot and re-queues unfinished account deletions, and in-flight jobs run again on the next cycle.
- Both should be in the same region as the API and engine.

## 7. Deploy (example recipe)

Any platform that runs two long-lived Node processes works: a VPS, Fly.io, Render, Kubernetes. On a VPS, run `npm -w @calcloak/api run start` and `npm -w @calcloak/engine run start` under a process manager (systemd, pm2) behind a reverse proxy such as Caddy or nginx; no Dockerfile ships. The repo ships Railway configs, so here’s that path:

**API, engine, Postgres and Redis on Railway**

1. Create a project from your fork. Add a **PostgreSQL** and a **Redis** database. Railway injects `DATABASE_URL` and `REDIS_URL`.
2. Add a service named `api` from the repo. Leave the **root directory at the repo root** (npm workspaces need it) and set the config file to `packages/api/railway.toml`. Its pre-deploy step runs `drizzle-kit migrate`, and it health-checks `/health/live`.
3. Add a service named `engine` from the same repo with `packages/engine/railway.toml`.
4. Set the variables from section 5 on both services (`NODE_ENV=production`). Give `api` a public domain and use it for `API_BASE_URL` and `WEBHOOK_CALLBACK_BASE_URL`.
5. Add the production redirect URIs to your Google and Microsoft apps.
6. Once the web app (below) is up, **sign in before anyone else**: the first account becomes the admin.

**Web on any static host**

```bash
VITE_API_BASE_URL=https://api.example.com npm -w @calcloak/web run build
# upload packages/web/dist/
```

Serve `index.html` for unknown paths (SPA fallback). The build writes the Content-Security-Policy into `index.html` and allows the API origin from `VITE_API_BASE_URL`, so no host config needs editing. For Vercel, `packages/web/vercel.json` already sets up the fallback and the remaining security headers. Set `WEB_BASE_URL` on the API to the web app’s URL.

**Cookies across domains:** the session cookie is `SameSite=Strict`, so the web app and the API must share a registrable domain (e.g. `app.example.com` and `api.example.com`). If they can’t, proxy `/api/*` from the web host to the API and build with `VITE_API_BASE_URL=/api`. On Vercel, add this rewrite before the SPA fallback in `vercel.json`:

```json
{
  "source": "/api/v1/:path*",
  "destination": "https://api.example.com/v1/:path*"
}
```

**Client IPs:** per-IP rate limits (including sign-in) read the client IP from `X-Forwarded-For`, assuming exactly one reverse proxy that appends to it (Railway’s edge, Caddy, or nginx with `$proxy_add_x_forwarded_for`). With no proxy in front of the API, set `TRUSTED_PROXY_COUNT=0`. With two proxies that each append, such as a CDN in front of nginx, set it to `2`. A wrong value makes rate limits key on the wrong address.

More operational detail: [docs/guides/runbooks/](docs/guides/runbooks/) (backup, restore, rollback, disaster scenarios).

## 8. Upgrades and migrations

```bash
git pull
npm ci
npm run db:migrate     # apply new migrations before starting new code
# restart api and engine, rebuild and redeploy web
```

- Migrations live in `drizzle/` and are applied in order. Back up the database before upgrading.
- Migrations only move forward. To undo one, restore a backup (see [rollback](docs/guides/runbooks/rollback.md)). Most are additive, but a few drop old columns or tables, so read the diff of `drizzle/` before upgrading across many versions.
- Restart the engine after the migration. At boot it rebuilds every user’s sync schedule.

## 9. Backups

What to protect, in order:

1. **`ENCRYPTION_KEY`**: keep it in a password manager. Without it, the encrypted tokens in a backup are useless and every account has to reconnect.
2. **Postgres**: everything else. Managed providers keep automatic snapshots. Also take your own off-site copy:

   ```bash
   pg_dump -Fc --no-owner --no-privileges "$DATABASE_URL" -f calcloak-$(date -u +%F).dump
   # restore into an empty database:
   pg_restore --no-owner --no-privileges -d "$TARGET_DATABASE_URL" calcloak-YYYY-MM-DD.dump
   ```

   For a scheduled, encrypted, off-site version (`pg_dump` → `age` → S3-compatible storage), see [db-backup.md](docs/guides/runbooks/db-backup.md). Test a restore at least once ([db-restore.md](docs/guides/runbooks/db-restore.md)).

3. **Redis**: no backup needed.

## Troubleshooting

- **Sign-in email never arrives**: check that `RESEND_API_KEY` and `EMAIL_FROM` are set on the API and that the sender’s domain is verified in Resend. Locally, look for the link in the API log.
- **`redirect_uri_mismatch` / `AADSTS50011`**: the redirect URI registered with Google or Microsoft must match `API_BASE_URL` + `/v1/accounts/connect/<provider>/callback` exactly, including scheme and port.
- **Google accounts need reconnecting every week**: the OAuth app is still in _Testing_ (section 2).
- **CORS errors in the browser**: `WEB_BASE_URL` on the API must exactly match the origin the web app is served from.
- **Changes take minutes, not seconds**: webhooks aren’t active. Check `WEBHOOK_CALLBACK_BASE_URL` and that `https://<api>/v1/webhooks/google` is reachable from the internet.
