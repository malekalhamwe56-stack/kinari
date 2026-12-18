# Security & threat model

| Threat | Mitigation | Where tested |
|---|---|---|
| Client forges "verified" badge / subscription | Badge from `verification_status` (no client write); IAP via Apple JWS chain + pinned root + OID checks, fail-closed | `verification.test`, `billing.test`, `api.test` |
| Webhook replay / forgery | HMAC over raw body, timestamp tolerance, unique `(provider,event_id)`; Apple `notificationUUID` idempotency | `verification.test`, `billing.test`, `api.test` |
| Reading other users' data (IDOR) | RLS forced everywhere; messaging runs *as the user*; profile access via masking function | `db-privacy.test`, `api.test` |
| Location leak / trilateration | Stored snapped to 0.01°; distance bucketed to 5 km; no raw coordinates in API | `db-privacy.test`, `api.test` |
| Double-spend / race (super likes, quota) | Per-pair then per-user advisory locks | `matching.test` (concurrent) |
| Leaked AI keys / prompt injection | Keys server-only; untrusted text fenced in `<data>`; output moderation; icebreakers must cite known facts | `assistant.test` |
| AI auto-messaging / impersonation | No send path; `markUsed` verifies the user actually sent the message | `assistant.test` |
| Unsafe or hostile uploads | Signed, expiring, purpose-bound URLs (method/key/size/type bound); ffmpeg re-encode; **all metadata stripped (GPS verified gone)**; human moderation by default | `video.test`, `api.test` |
| Evidence tampering | Reports snapshot the conversation; audit log is append-only with a verifiable hash chain | `api.test`, `db-privacy.test` |
| Automated bans | Bans require a human `decided_by` (DB check) and an administrator; rule/AI signals only queue a case | `api.test`, schema constraint |
| Staff over-reach | RBAC per route; support agents see account status only; analysts see aggregates only; viewing evidence is audited | `api.test` |
| Account takeover of restricted users | Suspended/banned/deleting accounts refused except export/appeal | `api.test` |
| Abuse / scraping | Global + per-route rate limits; discovery is paged and server-ranked; daily list is finite | `api.test` |
| Info leaks in errors/logs | Generic 500s; Authorization and signature headers redacted; bodies never logged | `api.test` |

## Secrets
Environment variables / secret manager only. `.env` is git-ignored. `loadConfig` reports *names* of missing variables,
never values, and refuses `mock` verification or local media in production. Rotate: JWT secret, media signing secret,
webhook secrets, Apple/APNs keys, AI keys (document in runbook).

## Not done (do before launch)
Independent penetration test · dependency audit in CI (`npm audit` script exists, not gated) · WAF / DDoS layer ·
SAST · secret scanning · formal abuse-case review of the iOS app (cert pinning decision, jailbreak signals, screenshot
policy for private photos) · incident-response runbook rehearsal · bug-bounty / disclosure policy.
