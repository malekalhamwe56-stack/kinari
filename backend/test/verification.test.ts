import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockVerificationProvider, VerificationService, type VerificationProvider } from '../src/verification/service.js';
import { ctx, grantConsent, mkUser, type Ctx } from './helpers.js';

const SECRET = 'verification-webhook-secret-for-tests';
let c: Ctx; let provider: MockVerificationProvider; let svc: VerificationService; let now = Date.now();

beforeAll(() => { c = ctx(); provider = new MockVerificationProvider(SECRET, 300); svc = new VerificationService(c.db, provider, () => now); });
afterAll(async () => { await c.close(); });

function signed(body: object, ts = Math.floor(now / 1000), secret = SECRET) {
  const raw = JSON.stringify(body);
  const sig = new MockVerificationProvider(secret).sign(raw, ts);
  return { raw, headers: { 'x-kinari-timestamp': String(ts), 'x-kinari-signature': sig } };
}
const card = async (viewer: string, target: string) => (await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, target])).rows[0].c;

describe('TEST 2 — identity verification', () => {
  it('badge appears ONLY after a validly signed provider result is confirmed server-side', async () => {
    const u = await mkUser(c); const viewer = await mkUser(c);
    expect((await card(viewer, u)).verified).toBe(false);
    const { sessionId } = await svc.startSession(u, 'selfie', { consentGiven: true });
    expect((await svc.status(u)).state).toBe('pending');
    expect((await card(viewer, u)).verified).toBe(false);                       // pending is NOT verified
    const ev = signed({ eventId: 'evt_1', sessionId, outcome: 'verified', liveness: true, faceMatch: 0.97 });
    const res = await svc.handleWebhook(ev.raw, ev.headers);
    expect(res).toEqual({ status: 200, result: 'verified' });
    expect((await svc.status(u)).state).toBe('verified');
    expect((await card(viewer, u)).verified).toBe(true);
    const pv = await c.admin.query('select method, state, liveness_passed, face_match_score::float8 f from profile_verifications where user_id = $1', [u]);
    expect(pv.rows[0]).toMatchObject({ method: 'selfie_liveness', state: 'verified', liveness_passed: true, f: 0.97 });
    const audit = await c.admin.query(`select event from verification_audit_logs where user_id = $1 order by id`, [u]);
    expect(audit.rows.map((r) => r.event)).toEqual(['session_started', 'result_applied']);
  });

  it('forged / unsigned / stale webhooks never grant a badge and are logged as invalid', async () => {
    const u = await mkUser(c); const { sessionId } = await svc.startSession(u, 'selfie', { consentGiven: true });
    const body = { eventId: 'evt_forged', sessionId, outcome: 'verified' };
    const forged = signed(body, undefined, 'attacker-guessed-secret-123');
    expect((await svc.handleWebhook(forged.raw, forged.headers)).status).toBe(401);
    expect((await svc.handleWebhook(JSON.stringify(body), {})).status).toBe(401);                       // no signature
    const stale = signed(body, Math.floor(now / 1000) - 3600);
    expect(await svc.handleWebhook(stale.raw, stale.headers)).toMatchObject({ status: 401, result: 'timestamp_out_of_tolerance' });
    const tampered = signed({ ...body, outcome: 'failed' }); // valid signature, then body swapped
    expect((await svc.handleWebhook(JSON.stringify(body), tampered.headers)).status).toBe(401);
    expect((await svc.status(u)).state).toBe('pending');
    const ev = await c.admin.query(`select signature_valid from verification_provider_events where session_id = $1`, [sessionId]);
    expect(ev.rows.length).toBeGreaterThan(0); expect(ev.rows.every((r) => r.signature_valid === false)).toBe(true);
  });

  it('anti-replay: the same provider event is applied once; a replay cannot resurrect a revoked badge', async () => {
    const u = await mkUser(c); const { sessionId } = await svc.startSession(u, 'selfie', { consentGiven: true });
    const ev = signed({ eventId: 'evt_replay', sessionId, outcome: 'verified' });
    expect((await svc.handleWebhook(ev.raw, ev.headers)).result).toBe('verified');
    expect(await svc.handleWebhook(ev.raw, ev.headers)).toEqual({ status: 200, result: 'replay' });
    await svc.staffDecide(await mkUser(c), u, 'failed', 'fraud confirmed');
    expect((await svc.status(u)).state).toBe('failed');
    expect((await svc.handleWebhook(ev.raw, ev.headers)).result).toBe('replay');
    expect((await svc.status(u)).state).toBe('failed');
    const n = await c.admin.query(`select count(*)::int n from profile_verifications where user_id = $1`, [u]);
    expect(n.rows[0].n).toBe(1);
  });

  it('a session is single-use and expires; unknown sessions are rejected', async () => {
    const u = await mkUser(c); const { sessionId } = await svc.startSession(u, 'selfie', { consentGiven: true });
    const a = signed({ eventId: 'evt_a', sessionId, outcome: 'failed', failureCodes: ['face_mismatch'] });
    expect((await svc.handleWebhook(a.raw, a.headers)).result).toBe('failed');
    const b = signed({ eventId: 'evt_b', sessionId, outcome: 'verified' });                    // different event, same (consumed) session
    expect((await svc.handleWebhook(b.raw, b.headers)).result).toBe('session_already_consumed');
    expect((await svc.status(u)).state).toBe('failed');
    const u2 = await mkUser(c); const s2 = await svc.startSession(u2, 'selfie', { consentGiven: true });
    await c.admin.query(`update verification_sessions set expires_at = now() - interval '1 minute' where id = $1`, [s2.sessionId]);
    const e = signed({ eventId: 'evt_exp', sessionId: s2.sessionId, outcome: 'verified' });
    expect((await svc.handleWebhook(e.raw, e.headers)).result).toBe('session_expired');
    const unk = signed({ eventId: 'evt_unk', sessionId: '11111111-1111-1111-1111-111111111111', outcome: 'verified' });
    expect((await svc.handleWebhook(unk.raw, unk.headers)).status).toBe(404);
  });

  it('requires recorded explicit biometric consent; withdrawn consent blocks a late "verified" result', async () => {
    const u = await mkUser(c);
    await expect(svc.startSession(u, 'selfie', { consentGiven: false })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    const { sessionId } = await svc.startSession(u, 'selfie', { consentGiven: true });
    await c.admin.query(`insert into user_consents (user_id, consent_type, granted, policy_version) values ($1,'biometric_verification',false,'v1')`, [u]);
    const ev = signed({ eventId: 'evt_nc', sessionId, outcome: 'verified' });
    expect((await svc.handleWebhook(ev.raw, ev.headers)).result).toBe('consent_missing');
    expect((await svc.status(u)).state).not.toBe('verified');
  });

  it('a failed RE-verification of a verified user escalates to human review instead of silently dropping the badge', async () => {
    const u = await mkUser(c); const viewer = await mkUser(c);
    const s1 = await svc.startSession(u, 'selfie', { consentGiven: true });
    const e1 = signed({ eventId: 'evt_r1', sessionId: s1.sessionId, outcome: 'verified' }); await svc.handleWebhook(e1.raw, e1.headers);
    const s2 = await svc.startSession(u, 'selfie', { consentGiven: true });
    const e2 = signed({ eventId: 'evt_r2', sessionId: s2.sessionId, outcome: 'failed', failureCodes: ['liveness_low'] }); await svc.handleWebhook(e2.raw, e2.headers);
    expect((await svc.status(u)).state).toBe('review_required');
    expect((await card(viewer, u)).verified).toBe(false);
    const e3 = signed({ eventId: 'evt_r3', sessionId: (await svc.startSession(u, 'selfie', { consentGiven: true })).sessionId, outcome: 'review_required', failureCodes: ['low_quality'] });
    await svc.handleWebhook(e3.raw, e3.headers);
    const cases = await c.admin.query(`select source, priority from moderation_cases where subject_user_id = $1 and source = 'verification'`, [u]);
    expect(cases.rowCount).toBeGreaterThan(0);
  });

  it('expired verification no longer shows the badge (re-verification workflow)', async () => {
    const u = await mkUser(c); const viewer = await mkUser(c);
    const s = await svc.startSession(u, 'selfie', { consentGiven: true });
    const e = signed({ eventId: 'evt_x', sessionId: s.sessionId, outcome: 'verified' }); await svc.handleWebhook(e.raw, e.headers);
    expect((await card(viewer, u)).verified).toBe(true);
    await c.admin.query(`update verification_status set expires_at = now() - interval '1 day' where user_id = $1`, [u]);
    expect((await card(viewer, u)).verified).toBe(false);
  });

  it('appeals + staff decision are recorded; staff decisions are written to the immutable audit log', async () => {
    const u = await mkUser(c); const staff = await mkUser(c);
    const s = await svc.startSession(u, 'selfie', { consentGiven: true });
    const e = signed({ eventId: 'evt_ap', sessionId: s.sessionId, outcome: 'failed', failureCodes: ['face_mismatch'] }); await svc.handleWebhook(e.raw, e.headers);
    await svc.appeal(u, 'The photo was taken in poor light, please re-check.', s.sessionId);
    await svc.staffDecide(staff, u, 'verified', 'manual review ok');
    expect((await svc.status(u)).state).toBe('verified');
    const ap = await c.admin.query(`select status, reviewed_by from verification_appeals where user_id = $1`, [u]);
    expect(ap.rows[0]).toMatchObject({ status: 'overturned', reviewed_by: staff });
    const al = await c.admin.query(`select action from audit_logs where target_id = $1 and action = 'verification.staff_decision'`, [u]);
    expect(al.rowCount).toBe(1);
    expect((await c.db.query('select app.verify_audit_chain() as ok')).rows[0].ok).toBe(true);
  });

  it('privacy: verification internals are invisible to other users and to matchmaking tables', async () => {
    const u = await mkUser(c); const other = await mkUser(c);
    await svc.startSession(u, 'selfie', { consentGiven: true });
    for (const t of ['verification_sessions', 'verification_status', 'profile_verifications', 'identity_verifications']) {
      expect((await c.db.asUser(other, (q) => q.query(`select * from ${t} where user_id = $1`, [u]))).rowCount, t).toBe(0);
    }
    // compatibility evidence never contains verification data
    const cols = await c.admin.query(`select column_name from information_schema.columns where table_name in ('compatibility_results','compatibility_factors')`);
    expect(cols.rows.map((r) => r.column_name).join(',')).not.toMatch(/verif|biometric|document/);
  });
});

describe('TEST 6 — failure handling for verification', () => {
  it('provider outage returns a retryable error, marks the session failed, and does not lock the user out', async () => {
    const down: VerificationProvider = { name: 'down', createSession: async () => { throw new Error('provider 503'); }, verifyWebhook: () => ({ valid: false }) };
    const s = new VerificationService(c.db, down);
    const u = await mkUser(c);
    await expect(s.startSession(u, 'selfie', { consentGiven: true })).rejects.toMatchObject({ status: 503, code: 'VERIFICATION_PROVIDER_UNAVAILABLE', details: { retryable: true } });
    const row = await c.admin.query(`select state from verification_sessions where user_id = $1`, [u]);
    expect(row.rows[0].state).toBe('failed');
    const retry = await svc.startSession(u, 'selfie', { consentGiven: true });           // provider recovered: user can retry
    expect(retry.sessionId).toBeTruthy();
  });

  it('attempts are rate limited; document verification stays off until enabled', async () => {
    const u = await mkUser(c);
    for (let i = 0; i < 5; i++) await svc.startSession(u, 'selfie', { consentGiven: true });
    await expect(svc.startSession(u, 'selfie', { consentGiven: true })).rejects.toMatchObject({ code: 'VERIFICATION_RATE_LIMITED' });
    const u2 = await mkUser(c);
    await expect(svc.startSession(u2, 'identity', { consentGiven: true })).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
  });

  it('identity records carry a mandatory deletion date and are purged', async () => {
    const u = await mkUser(c);
    await c.admin.query(`update feature_flags set enabled = true where key = 'identity_document_verification'`);
    const s = await svc.startSession(u, 'identity', { consentGiven: true });
    const e = signed({ eventId: 'evt_id1', sessionId: s.sessionId, outcome: 'verified', document: { country: 'NL', type: 'passport', expiresOn: '2032-01-01', ageConfirmed: true } });
    expect((await svc.handleWebhook(e.raw, e.headers)).result).toBe('verified');
    const row = await c.admin.query(`select retention_delete_at, document_type from identity_verifications where user_id = $1`, [u]);
    expect(row.rows[0].retention_delete_at.getTime()).toBeGreaterThan(Date.now());
    expect((await c.admin.query('select age_verified_at from users where id = $1', [u])).rows[0].age_verified_at).not.toBeNull();
    await c.admin.query(`update identity_verifications set retention_delete_at = now() - interval '1 day' where user_id = $1`, [u]);
    const purged = await c.db.query('select app.purge_expired_data() as r');
    expect(purged.rows[0].r.identity_verifications).toBeGreaterThanOrEqual(1);
    expect((await c.admin.query('select 1 from identity_verifications where user_id = $1', [u])).rowCount).toBe(0);
    await c.admin.query(`update feature_flags set enabled = false where key = 'identity_document_verification'`);
  });
});
