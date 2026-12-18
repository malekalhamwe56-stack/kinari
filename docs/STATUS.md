# Status: what is done, what is verified, what is not

Read this before relying on anything else in the repo. Every claim below is backed by something that was actually run, or is
explicitly marked otherwise. Working brand "Kinari" is **not** cleared for trademark, domain or App Store use.

## Headline

| Area | State |
|---|---|
| Backend API, database, workers | **Built and tested** against a real Postgres 16 + PostGIS and real ffmpeg: 12 test files, **150 tests passing**, `tsc --strict` clean, production build succeeds |
| Admin dashboard | **Built and browser-tested**: 21/21 checks with real Chrome against the real built backend (only the Supabase OTP call is stubbed) |
| iOS app and Swift package | **Compiles and its tests pass on a GitHub macOS runner** (CI run on commit `1ff5f6b`: KinariKit build + tests, XcodeGen, unsigned simulator build of the app, app unit tests all green). **Never launched on a simulator or device, no screen has been looked at, and archive/signing/TestFlight upload have never run** |
| External services | **None verified** (see section 3) |
| Legal, trademark, translation, load, security review | **None done** |

The spec requires "the final project must compile successfully". Backend, admin and iOS (simulator build) now compile on CI.
The first macOS run found real problems (an illegal default argument, actor-isolation errors in tests, and a logic bug where a background
prefetch erased a swipe error), all fixed. **That is a compile and unit-test result, not a usability result:** nobody has run the app, and
the code path to TestFlight (signing, archive, upload) has not been exercised.

## 1. Deliverables A–O

| | Deliverable | State | Where |
|---|---|---|---|
| A | Native iOS source | Written; **compiles for the simulator and its unit tests pass on CI; never run on a device**. SwiftUI app + `KinariKit` package: welcome/Apple+OTP sign-in, 14-step onboarding, discovery with swipe + VoiceOver actions, matches, chat with AI-assist sheet (draft only), paywall (StoreKit 2), profile/settings, report/block, verification and video-intro screens, 9-language catalog, SSE client. **No call UI.** Placeholder app icon | `ios/` |
| B | Backend | **Done and tested**: 83 routes (docs/API.md), RLS-backed messaging, discovery/ranking, compat engine, AI gateway, verification webhooks, video pipeline, StoreKit/Apple verification, push worker, LiveKit token minting, privacy export/delete, staff RBAC, SSE realtime | `backend/` |
| C | DB schema and migrations | **Done**: 11 migrations, 50+ tables, RLS forced everywhere, SECURITY DEFINER functions, hash-chained audit log. Applied and tested on plain Postgres 16 with a dev auth shim; **not run on a Supabase project** | `supabase/` |
| D | AI matchmaking | **Done and tested** at service/DB level: deterministic explainable engine `kinari-compat-1.0.0`, consent-gated personality data, calibration, ranking-input pin test. AI providers (Anthropic/OpenAI) **never called for real** | `backend/src/compat`, `ai`, `assistant` |
| E | Real-time messaging | **Backend tested**: Postgres NOTIFY → SSE, id-only events, 5-stream cap, reconnect after killed connection. **iOS client untested**; chat polls as a fallback. No typing indicators over SSE; not load-tested | `backend/src/realtime`, `ios/…/Realtime.swift` |
| F | Subscriptions and payments | Backend verification of Apple JWS chains and notification handling **tested with a synthetic chain only**. App-side StoreKit 2 code **uncompiled**. Never run against Apple/sandbox | `backend/src/billing`, `ios/…/StoreManager.swift` |
| G | Admin dashboard | **Done and browser-tested**: cases, appeals, photos, videos (audited playback), verification queue, support lookup, metrics, flags, audit log. Not covered by the browser run: photo/video review UI, support lookup, appeals UI (no seeded media/appeals) | `admin/` |
| H | Automated test suite | Backend 150 tests (also green on a clean GitHub runner) + admin E2E: **run and passing**. Swift tests (KinariKit + app): **pass on CI**; no UI tests exist | `backend/test`, `admin/e2e`, `ios/*Tests` |
| I | Security documentation | Written (threat table, secrets, not-done list). **No external review or pen test** | `docs/SECURITY.md` |
| J | Deployment scripts/config | `migrate.sh`, Dockerfile, compose, CI workflow (backend + macOS iOS jobs), `testflight.yml`. **Docker and every GitHub workflow never executed.** Local non-container run verified | `infra/`, `backend/Dockerfile`, `.github/` |
| K | Environment variable template | **Done**, and `loadConfig` validation is tested | `backend/.env.example`, docs/DEPLOYMENT.md |
| L | App Store release checklist | **Done** (a checklist, not an approval claim) | `docs/APP_STORE.md` |
| M | Technical documentation | README, ARCHITECTURE, API (generated), PRIVACY, SECURITY, BRAND, DEPLOYMENT | `docs/` |
| N | Product roadmap | **Done** | `docs/ROADMAP.md` |
| O | Completed/incomplete integrations | This file | here |

## 2. Spec acceptance tests (backend level)

| Test | Result | Notes |
|---|---|---|
| T1 AI compatibility | passes | `compat.test.ts`; deterministic, evidence per factor, consent and visibility rules enforced |
| T2 Identity verification | passes **with a mock provider** | HMAC webhooks, replay protection, explicit consent required, only minimized outcome metadata stored (no images or document numbers; document country/type/expiry and an age-confirmed flag). **No real provider exists**; production refuses the mock and fails closed |
| T3 Video introduction | passes | real ffmpeg re-encode, metadata (GPS) stripped and verified, human-only moderation, audited moderator playback |
| T4 AI conversation | passes with a mock/rules provider | grounded icebreakers, nothing auto-sent, output moderation, quotas |
| T5 Privacy / unauthorized access | passes | RLS tests against a real DB, IDOR checks through the API, location snapping, staff RBAC |
| T6 Failure handling | passes | AI provider failure/timeouts fall back; DB failure mid-notification does not lose the event; rate limits; video processing failures |
None of these has been run through the iOS app or against a real third-party service.

## 3. Integrations: what exists vs. what was verified

| Integration | Exists in code | Verified against the real service |
|---|---|---|
| Supabase Postgres | migrations, role handling | **No** (plain Postgres + shim only) |
| Supabase Auth (Apple, email OTP) | JWT verification (HS256); app flows | **No**. Asymmetric-key projects need a code change |
| Supabase Storage | `SupabaseObjectStore` adapter | **No**. Tested only against a local mock HTTP server |
| S3 or other storage | — | not implemented |
| Anthropic / OpenAI | gateway with timeouts, breaker, budget | **No** |
| ID-verification vendor | provider interface, mock, fail-closed stub | **No adapter exists** |
| Photo/video moderation classifier | — | none (human review only) |
| Apple App Store Server / StoreKit 2 | JWS chain, OID and bundle checks, notifications | **No**, synthetic chain only |
| Sign in with Apple | app code with nonce hashing | **No**, and iOS uncompiled |
| APNs | push worker | **No** |
| LiveKit | server token minting | **No**; no iOS call UI/SDK |
| Docker / docker-compose / GitHub Actions | files present | **No**, never executed |
| Error tracking / metrics | — | not integrated |

## 4. Known gaps and limitations

- iOS: see section 1A. In addition: placeholder icon; no call screens; no stories/rooms/date planner/favorites/visitors screens (tables only); no SwiftData cache; all UI text machine-translated; Arabic RTL layout never visually checked.
- Features with tables but no routes: stories, interest rooms, date planner, favorites, "who viewed me" (visits are recorded). Details in docs/ROADMAP.md.
- Media is proxied through the API (80 MB buffered in memory per request). Fine for pilots, not for scale.
- Birth date is self-declared; there is no age verification beyond the database check for a minimum age.
- Interest labels (migration 0011), UI strings and permission prompts are machine-written and need native review. Personality questions and profile prompts exist in English only.
- `ITSAppUsesNonExemptEncryption=false` and the privacy manifest are best-effort and must be confirmed by counsel/Xcode's report. The manifest likely under-declares (e.g. gender/orientation as sensitive info).
- The API trusts `X-Forwarded-For` (`trustProxy: true`): do not expose it directly to the internet.
- Staff MFA is not enforced by this code.
- Realtime events are not durable; a dropped stream is repaired by refetch/poll.
- `dist/` is a build artifact: rebuild (`npm run build`) after any source change before running `node dist/server.js` or the admin E2E.

## 5. Things that must happen before launch (none have happened)

1. Compile, test and device-test the iOS app on a Mac; fix what breaks.
2. Trademark, domain and App Store name clearance; privacy policy and terms; legal review of GDPR, age rules, biometric/identity rules, subscription law, export compliance. **No compliance claim is made anywhere in this repo.**
3. A real verification adapter and a vendor privacy review, or launch without verification badges.
4. Real-service integration tests: Supabase (including Storage and Auth), Apple sandbox, APNs, AI providers.
5. Load test, penetration test, backup-restore test, incident runbook, on-call and moderation staffing. **No concurrent-user capacity is claimed**: it has not been measured.
6. Native-speaker localization review.

## 6. How the numbers above were produced

- Backend: `cd backend && TEST_ADMIN_URL=… npx vitest run` → 12 files, 150 tests passed; `npm run typecheck` and `npm run build` clean.
- Admin: `npm run build --prefix backend && python3 admin/e2e/run.py` → 21/21 checks passed (system Chrome via Playwright).
- Local-run path: the README steps were followed literally in a scratch copy (copy `.env.example`, set three secrets, migrate, `npm run dev`, mint a token, `GET /v1/me` → 200). That found and fixed one real bug (empty `FOO=` lines in `.env` crashed config loading).
- Swift: GitHub Actions macOS runner (`.github/workflows/ci.yml`): `swift build/test` for KinariKit, `xcodegen generate`, unsigned simulator `xcodebuild build` and `xcodebuild test` for the app. Step results were read through the GitHub API; the full logs were not read.
- Backend on CI: typecheck, all tests against a PostGIS service, and `npm audit` (which found a high-severity zod advisory; fixed by upgrading to zod 4.6.7).
- Not executed at any point: Docker builds, the TestFlight workflow, archive/signing/upload, any run of the app on a simulator or device, any request to a third-party service.

No git commits have been made.
