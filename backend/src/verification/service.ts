import { createHmac } from 'node:crypto';
import type { Db } from '../db.js';
import { AppError, forbidden, notFound, unavailable } from '../errors.js';
import { randomToken, safeEqual, sha256, withTimeout } from '../util.js';

/**
 * Identity / selfie verification.
 *
 * Trust model: the CLIENT can only *start* a session and upload to the specialist provider. The ONLY
 * way a user becomes "verified" is a provider webhook whose signature we validate server-side, whose
 * timestamp is fresh and whose event id has not been seen (anti-replay). The result is applied by
 * app.apply_verification_result(), a single transaction that also writes the audit trail.
 * No raw identity documents or biometric templates are stored by us.
 */

export interface VerificationProvider {
  readonly name: string;
  /** Creates a hosted verification session at the provider; returns what the client SDK needs. */
  createSession(args: { sessionId: string; kind: 'selfie' | 'identity'; userRef: string; country?: string }): Promise<{ providerSessionId: string; clientToken: string; expiresAt: Date }>;
  /** Verifies the webhook authenticity. Must be constant-time and must not throw on bad input. */
  verifyWebhook(rawBody: string, headers: Record<string, string | undefined>, nowMs: number): { valid: boolean; reason?: string; timestampMs?: number };
}

/**
 * Used whenever no real adapter is wired (any VERIFICATION_PROVIDER other than the dev-only "mock"). It fails CLOSED: sessions cannot be
 * started (the app shows "temporarily unavailable"), and every webhook is rejected, so nothing can ever be marked verified.
 * To go live, implement `VerificationProvider` for a real vendor and pass it to buildContainer (docs/DEPLOYMENT.md).
 */
export class UnconfiguredVerificationProvider implements VerificationProvider {
  constructor(readonly name: string) {}
  async createSession(): Promise<never> { throw new Error(`no verification adapter is configured for provider "${this.name}"`); }
  verifyWebhook() { return { valid: false as const, reason: 'no_provider_adapter' }; }
}

/** Deterministic provider for tests/dev: HMAC-SHA256 over `${timestamp}.${rawBody}` (the common scheme). */
export class MockVerificationProvider implements VerificationProvider {
  readonly name = 'mock';
  constructor(private secret: string, private toleranceSec = 300) {}
  async createSession(a: { sessionId: string }) {
    return { providerSessionId: `mock_${a.sessionId}`, clientToken: `tok_${randomToken(12)}`, expiresAt: new Date(Date.now() + 30 * 60_000) };
  }
  sign(rawBody: string, ts: number) { return createHmac('sha256', this.secret).update(`${ts}.${rawBody}`).digest('hex'); }
  verifyWebhook(rawBody: string, headers: Record<string, string | undefined>, nowMs: number) {
    const ts = Number(headers['x-kinari-timestamp']); const sig = headers['x-kinari-signature'];
    if (!sig || !Number.isFinite(ts)) return { valid: false, reason: 'missing_signature' };
    if (Math.abs(nowMs / 1000 - ts) > this.toleranceSec) return { valid: false, reason: 'timestamp_out_of_tolerance' };
    return safeEqual(sig, this.sign(rawBody, ts)) ? { valid: true, timestampMs: ts * 1000 } : { valid: false, reason: 'bad_signature' };
  }
}

export interface WebhookEvent {
  eventId: string; sessionId: string; outcome: 'verified' | 'failed' | 'review_required';
  liveness?: boolean; faceMatch?: number; failureCodes?: string[];
  document?: { country?: string; type?: string; expiresOn?: string; ageConfirmed?: boolean };
}

export class VerificationService {
  constructor(private db: Db, private provider: VerificationProvider, private now: () => number = Date.now) {}

  async status(userId: string) {
    const r = await this.db.query(
      `select state, verified_at, expires_at, (select count(*)::int from verification_appeals where user_id = $1 and status = 'open') as open_appeals
         from verification_status where user_id = $1`, [userId]);
    return r.rows[0] ?? { state: 'none' };
  }

  /** Risk-based: selfie verification is offered to everyone; document verification only where rules/risk require it. */
  async startSession(userId: string, kind: 'selfie' | 'identity', opts: { consentGiven: boolean }) {
    const u = await this.db.query(`select status, country_code from users where id = $1`, [userId]);
    if (!u.rowCount || !['active', 'pending'].includes(u.rows[0].status)) throw forbidden('ACCOUNT_RESTRICTED');
    const consentType = kind === 'selfie' ? 'biometric_verification' : 'identity_document_processing';
    if (opts.consentGiven) {
      await this.db.query(`insert into user_consents (user_id, consent_type, granted, policy_version, jurisdiction) values ($1,$2,true,'v1',$3)`, [userId, consentType, u.rows[0].country_code]);
    }
    const has = await this.db.query(`select app.has_consent($1,$2) as ok`, [userId, consentType]);
    if (!has.rows[0].ok) throw new AppError(403, 'CONSENT_REQUIRED', 'Explicit consent is required before biometric or document processing', { consent: consentType });
    if (kind === 'identity') {
      const flag = await this.db.query(`select enabled from feature_flags where key = 'identity_document_verification'`);
      if (!flag.rows[0]?.enabled) throw new AppError(503, 'FEATURE_DISABLED', 'Document verification is not available yet');
    }
    // limit retries to stop brute-forcing the face matcher
    const recent = await this.db.query(`select count(*)::int n from verification_sessions where user_id = $1 and created_at > now() - interval '24 hours'`, [userId]);
    if (recent.rows[0].n >= 5) throw new AppError(429, 'VERIFICATION_RATE_LIMITED', 'Too many attempts today. Try again tomorrow or contact support.');

    const nonce = randomToken(24);
    const ins = await this.db.query(
      `insert into verification_sessions (user_id, kind, provider, nonce_hash, consent_recorded, state)
       values ($1,$2,$3,$4,true,'created') returning id, expires_at`, [userId, kind, this.provider.name, sha256(nonce)]);
    const sessionId: string = ins.rows[0].id;
    try {
      const ps = await withTimeout(this.provider.createSession({ sessionId, kind, userRef: sessionId, country: u.rows[0].country_code }), 8000, 'verification provider');
      await this.db.query(`update verification_sessions set provider_session_id = $2, state = 'in_progress' where id = $1`, [sessionId, ps.providerSessionId]);
      await this.db.query(`update verification_status set state = case when state in ('none','failed') then 'pending' else state end where user_id = $1`, [userId]);
      await this.db.query(`insert into verification_audit_logs (user_id, actor_id, actor_kind, event, detail) values ($1,$1,'user','session_started',$2)`, [userId, JSON.stringify({ kind, sessionId })]);
      return { sessionId, clientToken: ps.clientToken, expiresAt: ps.expiresAt };
    } catch (e) {
      await this.db.query(`update verification_sessions set state = 'failed' where id = $1`, [sessionId]);
      throw unavailable('VERIFICATION_PROVIDER_UNAVAILABLE', 'Verification is temporarily unavailable. Please retry in a few minutes.', 60);
    }
  }

  /** Webhook entry point. Returns an HTTP-ish outcome; never throws for malformed provider input. */
  async handleWebhook(rawBody: string, headers: Record<string, string | undefined>): Promise<{ status: number; result: string }> {
    const v = this.provider.verifyWebhook(rawBody, headers, this.now());
    let ev: WebhookEvent | null = null;
    try { ev = JSON.parse(rawBody) as WebhookEvent; } catch { /* handled below */ }
    if (!v.valid) {
      // still log (signature_valid=false) so abuse is visible, but NEVER apply
      if (ev?.eventId && ev.sessionId) {
        await this.db.query(`select app.apply_verification_result($1,$2,$3,false,$4)`, [this.provider.name, `${ev.eventId}#invalid#${Date.now()}`, ev.sessionId, 'failed']).catch(() => {});
      }
      return { status: 401, result: v.reason ?? 'invalid_signature' };
    }
    if (!ev || !ev.eventId || !ev.sessionId || !['verified', 'failed', 'review_required'].includes(ev.outcome)) return { status: 400, result: 'malformed' };
    const r = await this.db.query(
      `select app.apply_verification_result($1,$2,$3,true,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12) as res`,
      [this.provider.name, ev.eventId, ev.sessionId, ev.outcome,
       JSON.stringify({ outcome: ev.outcome, codes: ev.failureCodes ?? [] }),   // minimised payload: no images, no document numbers
       ev.faceMatch ?? null, ev.liveness ?? null, ev.failureCodes ?? [],
       ev.document?.country ?? null, ev.document?.type ?? null, ev.document?.expiresOn ?? null, ev.document?.ageConfirmed ?? null]);
    const res: string = r.rows[0].res;
    // replays are acknowledged (200) so the provider stops retrying, but change nothing
    const ok = ['verified', 'failed', 'review_required', 'replay', 'session_already_consumed'];
    return { status: ok.includes(res) ? 200 : res === 'unknown_session' ? 404 : 422, result: res };
  }

  async appeal(userId: string, statement: string, sessionId?: string) {
    const r = await this.db.query(`insert into verification_appeals (user_id, session_id, statement) values ($1,$2,$3) returning id`, [userId, sessionId ?? null, statement]);
    await this.db.query(`insert into verification_audit_logs (user_id, actor_id, actor_kind, event) values ($1,$1,'user','appeal_filed')`, [userId]);
    return { appealId: r.rows[0].id };
  }

  /** Staff decision on a review_required case or an appeal. Sensitive: caller must have enforced RBAC + audit. */
  async staffDecide(staffId: string, userId: string, decision: 'verified' | 'failed', note: string) {
    return this.db.tx(async (c) => {
      const s = await c.query(`select state from verification_status where user_id = $1 for update`, [userId]);
      if (!s.rowCount) throw notFound('user');
      if (decision === 'verified') {
        await c.query(`update verification_status set state = 'verified', verified_at = now(), expires_at = now() + interval '2 years' where user_id = $1`, [userId]);
      } else {
        await c.query(`update verification_status set state = 'failed', verified_at = null, expires_at = null where user_id = $1`, [userId]);
      }
      await c.query(`update verification_appeals set status = $2, reviewed_by = $3, decided_at = now() where user_id = $1 and status in ('open','in_review')`,
        [userId, decision === 'verified' ? 'overturned' : 'upheld', staffId]);
      await c.query(`insert into verification_audit_logs (user_id, actor_id, actor_kind, event, detail) values ($1,$2,'staff','staff_decision',$3)`, [userId, staffId, JSON.stringify({ decision, note })]);
      await c.query(`select app.write_audit($1,'staff','verification.staff_decision','user',$2,$3)`, [staffId, userId, JSON.stringify({ decision })]);
    });
  }
}
