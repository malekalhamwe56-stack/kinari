# Roadmap

Ordered by what blocks a real launch. "Exists" means code is present; see STATUS.md for what has actually been verified.

## Phase A — make it real (blocks any release)
1. **Run the iOS app** on a simulator and a real device; fix what breaks; add UI tests. (Compiles and unit tests pass on CI; never launched.)
2. **Supabase integration test** on a real project: migrations, Apple/email sign-in, JWT verification (confirm HS256 vs asymmetric keys), `SET ROLE service_role`, Storage adapter (`SupabaseObjectStore` has only met a mock server), LISTEN via the direct connection.
3. **Identity-verification adapter**: pick a vendor after a privacy/DPA review, implement `VerificationProvider` (sessions + webhook mapping). Until then verification is unavailable and fails closed.
4. **Real-device Apple IAP test** (StoreKit sandbox + server notifications) with Apple's real root CA.
5. **APNs and AI providers**: send a real push; call Anthropic/OpenAI with real keys; confirm timeouts, budget and fallback behave as tested with mocks.
6. **Container runs and the TestFlight workflow**: build the Dockerfile, run compose, run `.github/workflows/testflight.yml` (neither has run; `ci.yml` has).
7. **Legal and policy**: name/trademark/domain clearance, privacy policy and terms, DPA/processor list, age-assurance decision, export-compliance confirmation.
8. **Native-speaker review** of all 137 UI strings × 9 languages, the interest labels (migration 0011), permission prompts and store listings.

## Phase B — product gaps (specified, partly or not implemented)
| Feature | State |
|---|---|
| Voice/video **call UI** (LiveKit SDK, CallKit, permissions) | backend `CallService` + token minting only; no iOS call screens |
| Stories, interest rooms, date planner, favorites | tables exist; **API routes and UI do not** |
| Profile visitors | visits are recorded server-side (respecting incognito); **no "who viewed me" route or UI** |
| Daily connections | `GET /v1/discovery/daily` exists and is tested; **no dedicated iOS screen** |
| Photo/video **moderation classifier** (assistive only, never sole basis for a ban) | none; video is human-reviewed by design |
| SwiftData **chat cache** / offline reading | not built; chat uses the network + SSE with polling fallback |
| Video: **HLS** ladders, thumbnails at scale, direct-to-storage playback | single re-encode through the API process today |
| End-to-end encryption decision for messages | open design question (moderation vs. privacy trade-off) |
| Search/filter UI breadth (all spec filters), rewind/boost polish, in-app notifications center | partial |
| Localized *content* (profile prompts, personality questionnaire in 9 languages) | English only in the database |
| Admin: bulk actions, saved filters, SLA timers, MFA enforcement | basic queue/decision flows only |

## Phase C — scale, operations, assurance
- **Load test** (API, SSE fan-out, discovery queries at 1M-row scale with EXPLAIN review) before publishing any capacity claim.
- Serve media straight from storage/CDN with signed URLs instead of proxying through the API (today 80 MB buffered in memory).
- Observability: structured metrics, tracing, error tracking (Sentry is **not** integrated), alerting, dashboards, runbooks; incident drills.
- Independent **penetration test**, dependency/secret scanning gated in CI, WAF/DDoS layer, certificate-pinning decision.
- Data lifecycle: tested backup restore, deletion-propagation to backups and processors, retention review with counsel.
- Optional realtime upgrade (Supabase Realtime or WebSocket gateway) if SSE/LISTEN fan-out becomes a bottleneck.

## Phase D — growth
- Matching quality: collect explicit feedback, offline evaluation of `kinari-compat` versions, fairness review (ranking inputs are pinned by a test so protected attributes cannot silently become features).
- Android client (shared API), web client, additional languages, regional compliance packs (age rules per `jurisdiction_rules`).
- Pricing experiments via feature flags (admin UI exists); Apple promotional offers.
