# Architecture

```
iPhone app (SwiftUI, MVVM, Swift Concurrency)            Admin web app (static SPA)
   │ HTTPS + Bearer JWT                                       │ same API, staff roles
   ▼                                                          ▼
┌───────────────────────── API (Fastify / Node 22) ─────────────────────────┐
│ auth · rate limit · zod validation · RBAC · error mapping                  │
│ discovery · swipes · messaging(RLS) · compatibility · AI assistant         │
│ verification · video · billing(StoreKit2) · safety · calls · privacy       │
└──────────────┬─────────────────────────────────────┬───────────────────────┘
               │ pg (role service_role, never superuser)   │ signed URLs
               ▼                                           ▼
   Postgres 16 + PostGIS (Supabase compatible)     Private object storage (local dir for dev; Supabase Storage adapter,
                                                      NOT verified against a real project; no S3 adapter)
   RLS on every table · SECURITY DEFINER fns       never public; expiring signed GET/PUT
               ▲
   Worker (video ffmpeg · push · missed calls · retention purge)

Realtime: Postgres NOTIFY (ids only) → API LISTEN connection → SSE `GET /v1/events` → app refetches via normal endpoints.

External (all behind interfaces, none verified here): AI providers · ID-verification provider ·
Apple App Store Server · APNs · LiveKit · video-moderation provider
```

## Principles
1. **The database is the last line of defence.** RLS is enabled *and forced* on every table; clients get column-level
   grants only. Anything involving *other* users goes through SECURITY DEFINER functions that mask fields
   (`app.get_profile_card`), enforce entitlements (`record_swipe`, `rewind_last_pass`) and take advisory locks (no races).
2. **Clients never hold secrets.** The iOS app contains only the public API URL and Supabase anon/publishable values.
   Service-role keys, AI keys, Apple/APNs/LiveKit/KYC secrets live in server environment variables only.
3. **Server is the source of truth for entitlements, verification and moderation.** Badges derive from
   `verification_status`, which clients cannot write; subscriptions come from Apple-signed JWS verified against a pinned root.
4. **AI is assistive.** Provider-independent gateway (timeouts, circuit breaker, budget and per-tier quotas, output
   moderation, deterministic localized fallback). Nothing is ever auto-sent; nothing AI-derived bans anyone.
5. **Privacy by default.** Exact GPS is never stored (snapped to ~1 km, distance bucketed to 5 km); sensitive profile
   fields default to private; consents are append-only; derived AI data is deletable.

## Data model (50+ tables, migrations 0001–0011)
Identity & privacy (users, consents, privacy_settings, sessions, audit_logs with hash chain) · Profiles (profiles,
photos, prompts, videos, interests, preferences) · Social graph (likes, super_likes, passes, matches, blocks,
favorites, visits, stories, rooms, date_plans, daily_connections) · Messaging (conversations, members, messages,
attachments, reactions, calls, notifications) · Safety (reports, moderation_cases/actions, appeals,
account_risk_signals) · Monetization (subscriptions, entitlements, payments, credit_ledger, boosts,
apple_notification_events) · Verification (sessions, provider events, status, identity records, appeals, audit) ·
AI/compat (personality_*, compatibility_*, user_weight_profiles, recommendation_history, ai_*) · Video (assets,
processing_jobs, moderation_results, view_events) · Ops (feature_flags, system_config, ai_provider_settings, job_runs).

## Compatibility engine (`kinari-compat-1.0.0`)
Pure, deterministic, explainable. A factor exists only when **both** sides supplied the data. Sensitive fields count only
if both owners' visibility lets the other party see them. Personality answers need explicit consent and are exposed only as
per-dimension similarity. Weights are recalibrated from explicit feedback (clamped 0.5–1.5). Every score carries
confidence, per-factor evidence, and the disclaimer that it is not a scientific prediction. Ranking inputs are pinned
by a test so protected attributes can never silently become ranking features.

## Scaling notes (not load-tested: see STATUS.md)
Stateless API (horizontal), connection pooling (PgBouncer in transaction mode is compatible: no session state is used
except `SET LOCAL` inside transactions), PostGIS GiST index for radius queries (verified by EXPLAIN at 3k rows only),
worker uses `FOR UPDATE SKIP LOCKED`.

## Realtime (SSE)
Triggers on `messages` and `matches` call `pg_notify('kinari_events', …)` with **ids only** and the recipient list (never message text).
`RealtimeHub` holds one dedicated LISTEN connection (reconnect with backoff) and fans events out to open `GET /v1/events` streams.
Limits: 5 streams per user (oldest evicted), 25 s keepalive, 15 min maximum stream lifetime so an expired token cannot linger.
The client fetches content through normal RLS-checked endpoints; if the stream drops, the chat view falls back to polling.
LISTEN needs a **direct** Postgres connection (`REALTIME_DATABASE_URL`), not a transaction pooler. Because each API instance holds its own
LISTEN connection and every instance receives every notification, this scales horizontally in principle; it has **not** been load-tested.
Notifications are not durable: an event missed while disconnected is recovered only by the client's refetch/poll.
