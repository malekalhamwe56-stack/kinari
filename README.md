# Kinari — dating platform (working name, not legally cleared)

A privacy-first dating platform: native iOS app (SwiftUI), TypeScript API, Postgres/PostGIS schema with strict RLS,
server-side AI matchmaking/assistant, verification and moderation pipelines, StoreKit 2 subscriptions and a
role-based admin dashboard.

> **Read [docs/STATUS.md](docs/STATUS.md) first.** It lists exactly what was built, what was tested and what was *not*.
> In short: the backend and admin dashboard are tested against a real Postgres (and the admin against a real browser);
> **the iOS code has never been compiled** (it was written without Swift/Xcode available) and **no external service
> (AI provider, ID verification, Supabase hosted, APNs, LiveKit, App Store) has been verified.**

## Layout

| Path | What |
|---|---|
| `supabase/migrations/` | Postgres schema, RLS, functions, seeds (0001–0011). `supabase/dev/` is a local-only auth shim. |
| `backend/` | Fastify 5 API + workers (TypeScript, Node 22). Tests in `backend/test/` run against a real Postgres and real ffmpeg. |
| `ios/KinariKit/` | Swift package: models, API client, auth, view models, localization (9 languages), StoreKit, realtime. |
| `ios/KinariApp/` | SwiftUI app target. The Xcode project is generated from `ios/project.yml` with XcodeGen. |
| `admin/` | Static admin SPA (vanilla JS, strict CSP). E2E test in `admin/e2e/`. |
| `infra/` | `migrate.sh`, local `docker-compose.yml` (never run here). |
| `docs/` | BRAND, ARCHITECTURE, SECURITY, PRIVACY, API (generated), DEPLOYMENT, APP_STORE, ROADMAP, STATUS. |
| `tools/` | `gen_l10n.py` (localization catalog), `gen_api_doc.py`. |

## Run the backend locally (verified path)

Requirements: Node 22, Postgres 16 with PostGIS, `psql`, `ffmpeg`.

```bash
# 1. database (any local Postgres 16 + PostGIS)
createdb kinari && psql kinari -c "create extension if not exists postgis"
export DATABASE_URL=postgresql://localhost/kinari
infra/migrate.sh --with-dev-shim        # the shim fakes Supabase's auth schema. NEVER use it against real Supabase.

# 2. API
cd backend && npm ci
cp .env.example .env                    # then set SUPABASE_JWT_SECRET, MEDIA_SIGNING_SECRET (>= 32 chars each),
                                        # VERIFICATION_WEBHOOK_SECRET (>= 16). Keep VERIFICATION_PROVIDER=mock, MEDIA_BACKEND=local.
npm run dev                             # http://localhost:8080

# 3. a user token for curl / the admin dashboard (dev shim only; the script refuses real Supabase schemas)
set -a; . ./.env; set +a
TOKEN=$(node scripts/dev-token.mjs me@kinari.local)
curl -H "Authorization: Bearer $TOKEN" localhost:8080/v1/me
node scripts/dev-token.mjs mod@kinari.local --staff moderator   # staff roles for the admin dashboard
```

Tests (need a Postgres superuser URL they can create databases with):

```bash
cd backend
export TEST_ADMIN_URL=postgresql://postgres@127.0.0.1:5432/postgres
npm run typecheck && npx vitest run     # last run here: 12 files, 148 tests passing
```

Admin dashboard in a real browser (needs Chrome and Python `playwright`; the Supabase OTP call is stubbed):

```bash
npm run build --prefix backend && python3 admin/e2e/run.py   # last run here: 21/21 checks
```

To use the dashboard by hand: `cp admin/config.example.js admin/config.js`, fill in public values, serve `admin/` statically,
and set `ADMIN_ORIGIN` on the API to that exact origin.

## Run the iOS app (UNVERIFIED — never compiled)

Requirements: macOS with Xcode 15.3+ (Swift 5.10, iOS 17 SDK), `brew install xcodegen`.

```bash
cd ios
swift test --package-path KinariKit     # KinariKit tests (written, never run)
xcodegen generate                       # creates Kinari.xcodeproj from project.yml (never run)
open Kinari.xcodeproj
```

Set the public values in `ios/Config/*.xcconfig` (API URL, Supabase URL and anon key; the Release values are intentionally
empty). Expect to fix compile errors on the first build: the code has only been checked by reading and by brace/key
consistency scripts. Report or fix them before trusting anything about the app.

## Deploy and publish
- Backend, database, admin, secrets and third-party setup: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- TestFlight from GitHub Actions (Arabic, never run): [docs/TESTFLIGHT.md](docs/TESTFLIGHT.md)
- App Store release: [docs/APP_STORE.md](docs/APP_STORE.md)
- What is next: [docs/ROADMAP.md](docs/ROADMAP.md)

## Rules this project holds itself to
No secrets in the app or the repo · AI never sends messages or bans anyone · exact location is never stored · biometric and
identity data minimized and consent-gated · no claim of legal compliance, trademark clearance or load capacity without
the corresponding review or test (none has happened).
