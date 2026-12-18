# Deployment and external-service setup

Nothing in this guide has been executed against real infrastructure. The Docker image, compose file, CI workflow and every
third-party step below are **unverified**; each section says what to check. Verified: the backend runs from `dist/` against a real
Postgres 16 + PostGIS (see tests), and `npm run dev` + `scripts/dev-token.mjs` works locally.

## 0. Topology

```
iPhone app ──HTTPS──► API (backend/dist/server.js, N replicas) ──► Postgres (Supabase)
Admin SPA  ──HTTPS──►        │  also serves /media/* (signed, proxied from private storage)
                             └─ SSE /v1/events  (needs a DIRECT Postgres connection for LISTEN)
Worker (backend/dist/workers/main.js, ≥1 replica): video processing, push, missed calls, retention purge
```

Supabase provides Postgres, Auth (sign-in, JWT) and optionally Storage. The API verifies Supabase-issued JWTs (HS256) itself.

## 1. Supabase project

1. Create a project in the region that matches your data-residency decision (EU users → an EU region; get legal advice).
2. Auth → Providers: enable **Email (OTP)** and **Apple**. Apple needs your Services ID, Team ID, Key ID and a `.p8` key from Apple Developer.
   The app sends a SHA-256-hashed nonce; keep "nonce check" on.
3. Settings → API: note `Project URL`, the **anon/publishable key** (public; goes in the app and admin config) and the **JWT secret**
   (`SUPABASE_JWT_SECRET`, server only). Newer Supabase projects may sign tokens with asymmetric keys; this API verifies **HS256 only**,
   so use the legacy JWT secret option or extend `src/auth.ts` first. This is untested against a real project.
4. Storage: create a **private** bucket named as `MEDIA_BUCKET` (default `kinari-private`). Never make it public.
5. Database → connection strings: use the **pooled** URL for `DATABASE_URL` and the **direct** URL for `REALTIME_DATABASE_URL`
   (LISTEN does not work through a transaction pooler).
6. Backups: enable point-in-time recovery on a paid plan. Test a restore before launch.

## 2. Database migrations

```bash
export DATABASE_URL='<direct or session-mode connection string, superuser/postgres role>'
infra/migrate.sh            # NO --with-dev-shim against Supabase, ever
```

Each migration runs in one transaction and is recorded in `public.schema_migrations`; re-running skips applied ones.
Check that the roles `anon`, `authenticated`, `service_role` already exist (Supabase creates them) and that PostGIS is enabled
(migration 0001 runs `create extension if not exists postgis`; on Supabase this may need enabling in the dashboard first).
The migrations have been run only on plain Postgres 16 with the dev shim, not on a Supabase project.

The API connects as the `DATABASE_URL` user and immediately `SET ROLE service_role` (`DB_SET_ROLE`), so it never runs as superuser.
That connecting user must be allowed to `SET ROLE service_role` (true for Supabase's `postgres` role; verify).

## 3. Backend configuration (all variables)

Set these as secrets/environment in your platform, never in git. Names only; the template is `backend/.env.example`.
`loadConfig` refuses to start and names invalid variables (never their values). Empty values are treated as unset.

| Variable | Required | Notes |
|---|---|---|
| `NODE_ENV` | yes | `production` enables the guards below |
| `PORT`, `LOG_LEVEL` | no | defaults 8080, info |
| `DATABASE_URL` | **yes** | pooled connection |
| `DB_SET_ROLE` | no | default `service_role` |
| `REALTIME_DATABASE_URL` | recommended | **direct** connection for LISTEN; defaults to `DATABASE_URL` |
| `SUPABASE_JWT_SECRET` | **yes** | ≥ 32 chars, HS256 secret used to verify user tokens |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | if `MEDIA_BACKEND=supabase` | server only; the service-role key must never reach a client |
| `MEDIA_BACKEND` | yes in prod | `supabase`. `local` is **refused** in production |
| `MEDIA_BUCKET` | no | private bucket, default `kinari-private` |
| `MEDIA_SIGNING_SECRET` | **yes** | ≥ 32 chars; signs upload/download URLs |
| `MEDIA_BASE_URL` | yes in prod | public `https://<api-host>/media` (media is proxied through the API) |
| `VERIFICATION_PROVIDER` | yes | `mock` is **refused** in production. Any other name currently has **no adapter**: sessions return 503 and webhooks are rejected (fail closed). A real adapter must be written, see ROADMAP |
| `VERIFICATION_WEBHOOK_SECRET` | **yes** | ≥ 16 chars; HMAC for provider webhooks |
| `VERIFICATION_WEBHOOK_TOLERANCE_SEC` | no | default 300 |
| `AI_PROVIDERS` | no | ordered list from `anthropic,openai,rules`; default `rules` (deterministic, no external calls) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | if listed | server only. **Provider calls are untested against the real APIs** |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | if listed | same |
| `AI_TIMEOUT_MS` | no | default 8000 |
| `APPLE_BUNDLE_ID` | yes | must equal the app's bundle id |
| `APPLE_ROOT_CA_PEM` | for purchases | PEM of the Apple root you pin (from Apple's PKI page). **Empty = every purchase is refused** (fail closed) |
| `APPLE_APP_STORE_ENV` | yes | `Sandbox` for TestFlight testing, `Production` for release |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | for calls | the API only mints tokens; there is no call UI in the app yet |
| `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`, `APNS_PRODUCTION` | for push | never tested against APNs |
| `RATE_LIMIT_PER_MINUTE` | no | default 240 per client |
| `ADMIN_ORIGIN` | for the dashboard | exact origin, e.g. `https://admin.example.com`; empty disables browser access to `/v1/staff/*` |

The production guards (`mock` verification and `local` media refused) are covered by tests.

## 4. Run the API and the worker

```bash
cd backend && npm ci && npm run build
node dist/server.js              # API: GET /healthz (liveness), GET /readyz (database reachable)
node dist/workers/main.js        # worker: run at least one replica
```

Container: `backend/Dockerfile` (node:22-bookworm-slim, ffmpeg, non-root). Same image, different command, for the worker.
`infra/docker-compose.yml` is a **local** stack only; its database container does not apply migrations (run `infra/migrate.sh --with-dev-shim`
against it). **Neither the Dockerfile nor compose has been built or run** (no container runtime was available).

Put the API behind TLS (platform load balancer or reverse proxy). SSE (`/v1/events`) needs response buffering disabled and a
read timeout above 60 s on the proxy; streams are cut by the server after 15 minutes and the client reconnects.
The API is configured with `trustProxy: true` and rate-limits per client IP, so it **must only be reachable through your load balancer/proxy** (block direct access);
otherwise a client can spoof `X-Forwarded-For` and sidestep rate limits. Make the proxy overwrite, not append to, that header.

Media goes through the API process (PUT/GET `/media/*`, up to 80 MB buffered in memory). That is fine for early scale and
wrong for large scale; see ROADMAP (direct signed storage URLs/CDN, HLS).

### Staff accounts
There is deliberately no public path to become staff. Insert the first administrator with SQL after they sign in once:

```sql
insert into public.staff_roles (user_id, role) values ('<auth user id>', 'administrator');
```

Roles: `administrator`, `moderator`, `support_agent`, `analyst`. Every staff action is written to the hash-chained audit log.

## 5. Admin dashboard

Static files in `admin/`. Create `config.js` from `config.example.js` (public values only), host the folder on any static host
and set `ADMIN_ORIGIN` on the API to that exact origin. **Serve the CSP as an HTTP header too**, plus `frame-ancestors 'none'`
(a `<meta>` CSP cannot set `frame-ancestors`). Restrict access further with your platform (SSO/VPN/IP allow-list); staff roles are the
second layer, not the first. Staff should use accounts with MFA (enable on the Supabase side; not enforced by this code).

## 6. Third-party services still to provision

| Service | What to do | State |
|---|---|---|
| Supabase Auth (Apple, email OTP) | section 1 | not verified |
| Anthropic / OpenAI | create keys, set `AI_PROVIDERS`; review data-processing terms; confirm per-user consent flow | adapters written, **never called** |
| ID-verification provider | choose a vendor (privacy review, DPA, retention), write a `VerificationProvider` adapter, point its webhook at `POST /v1/webhooks/verification` | **no adapter exists** |
| Photo/video moderation classifier | optional; today video moderation is **human-only** by design | none |
| App Store Connect / StoreKit | products and subscription group (docs/APP_STORE.md), server notifications URL `POST /v1/webhooks/apple` (V2) | never run against Apple, only a synthetic signed chain in tests |
| APNs | create a `.p8` key, set the `APNS_*` variables | never run |
| LiveKit | project or self-hosted; set `LIVEKIT_*`; build the call UI in the app | backend only |
| Error tracking / metrics | not integrated (no Sentry); add before launch | missing |

## 7. Data protection operations

- Retention, export and deletion flows exist and are tested at the database/API level (docs/PRIVACY.md). The scheduled purge runs in the worker.
- You must still decide and document: data-residency, backup retention vs. deletion promises, processor agreements (Supabase, AI vendor,
  verification vendor, push), breach-response procedure and a DPO/representative if required. **None of that is legal advice and no legal review has happened.**
- Capacity: **no load test has been run.** Do not publish a concurrent-user figure until one has.

## 8. Release checklist (backend)

1. `npm run typecheck && npx vitest run` green on a clean Postgres.
2. Migrations applied to staging first; restore-tested backup.
3. `NODE_ENV=production` boots with real values (the guards will tell you what is missing).
4. `/readyz` OK, a real sign-in works end to end, `GET /v1/me` returns the account.
5. Sandbox purchase from TestFlight → entitlement appears (first real test of the Apple path).
6. Staff account can open the dashboard from the real admin origin; a non-staff account cannot.
7. Log scrubbing verified on real traffic (Authorization/signature headers are redacted; bodies are never logged).
