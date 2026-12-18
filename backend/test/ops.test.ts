import { randomUUID } from 'node:crypto';
import { jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CallService } from '../src/calls/livekit.js';
import { rank, RANK_INPUT_KEYS, scoreOne, type RankInput } from '../src/discovery/ranking.js';
import { deliverPendingPushes } from '../src/push/worker.js';
import { pushText } from '../src/push/messages.js';
import type { PushSender } from '../src/push/apns.js';
import { scanText, totalScore } from '../src/safety/scam.js';
import { ctx, makeMatch, mkUser, type Ctx } from './helpers.js';

let c: Ctx;
beforeAll(() => { c = ctx(); });
afterAll(async () => { await c.close(); });

const base: RankInput = { candidateId: 'x', distanceM: 5000, sharedInterests: 2, verified: false, lastActive: new Date('2026-01-01T10:00:00Z'), boosted: false, compat: 60 };
const rctx = { viewerId: 'v', mode: 'nearby' as const, now: new Date('2026-01-02T10:00:00Z'), maxDistanceKm: 50 };

describe('ranking fairness', () => {
  it('the ranking input has NO protected-attribute fields (pinned key set: adding one is a reviewed change)', () => {
    expect(Object.keys(base).sort()).toEqual([...RANK_INPUT_KEYS]);
    const banned = /gender|sex|age|birth|race|ethnic|religion|orient|nationality|country|disab|height|weight|body|photo|income/i;
    for (const key of RANK_INPUT_KEYS) expect(key).not.toMatch(banned);
  });
  it('is deterministic per viewer/day, ignores unknown extra attributes, and prefers active, nearby, compatible, shared-interest profiles', () => {
    const noisy = { ...base, gender: 'woman', age: 99, religion: 'x' } as unknown as RankInput;
    expect(scoreOne(noisy, rctx)).toBe(scoreOne(base, rctx));
    expect(scoreOne(base, rctx)).toBe(scoreOne(base, rctx));
    const better = { ...base, candidateId: 'b', sharedInterests: 5, compat: 90, distanceM: 500, lastActive: rctx.now };
    const worse = { ...base, candidateId: 'w', sharedInterests: 0, compat: 20, distanceM: 49_000, lastActive: new Date('2025-11-01') };
    expect(rank([worse, better], rctx).map((r) => r.candidateId)).toEqual(['b', 'w']);
  });
  it('a boost is a bounded lift (cannot outrank a far better match by more than its cap) and compat unknown is not punished to zero', () => {
    const unknown = scoreOne({ ...base, compat: null }, rctx); const poor = scoreOne({ ...base, compat: 0 }, rctx);
    expect(unknown).toBeGreaterThan(poor);
    const boosted = scoreOne({ ...base, boosted: true }, rctx) - scoreOne(base, rctx);
    expect(boosted).toBeCloseTo(0.15, 5);
  });
});

describe('scam & abuse signals are assistive and conservative', () => {
  it('flags payment/investment/off-platform patterns and leaves ordinary conversation alone', () => {
    expect(scanText('Send me gift cards please')).toEqual([{ signal: 'payment_request', score: 35 }]);
    expect(totalScore(scanText('guaranteed profit with my trading platform, text me on telegram'))).toBeGreaterThanOrEqual(60);
    for (const ok of ['Do you want to grab coffee on Saturday?', 'I love hiking and cooking', 'Let me show you a photo from my trip', 'Ik hou van koken en wandelen']) expect(scanText(ok)).toEqual([]);
  });
});

describe('push notifications', () => {
  const sent: any[] = [];
  const sender: PushSender = { send: async (token, p) => { sent.push({ token, ...p }); return token === 'stale' ? { ok: false, status: 410, reason: 'Unregistered', invalidToken: true } : { ok: true, status: 200 }; } };

  it('has localized generic text for all 9 launch languages and never any message content', () => {
    for (const type of ['message', 'match', 'like', 'verification', 'video_approved', 'video_rejected', 'call']) {
      for (const l of ['en', 'ar', 'nl', 'fr', 'es', 'de', 'it', 'pt', 'tr']) { const t = pushText(type, l); expect(t?.body.length).toBeGreaterThan(3); }
    }
    expect(pushText('message', 'xx')).toEqual(pushText('message', 'en'));
    expect(pushText('nonsense', 'en')).toBeNull();
  });

  it('delivers once, in the recipient\'s language, only to active devices; stale APNs tokens are cleared', async () => {
    sent.length = 0;
    await c.admin.query(`update notifications set push_sent_at = now() where push_sent_at is null`);   // other test files leave a backlog; the worker drains oldest-first
    const a = await mkUser(c); const b = await mkUser(c);
    await c.admin.query(`update users set preferred_language = 'de' where id = $1`, [b]);
    await c.admin.query(`insert into user_sessions (user_id, device_id, apns_token) values ($1,'dev-1','tok-good'), ($1,'dev-2','stale')`, [b]);
    await c.admin.query(`insert into user_sessions (user_id, device_id, apns_token, revoked_at) values ($1,'dev-3','tok-revoked', now())`, [b]);
    const { conversation_id: conv } = await makeMatch(c, a, b);
    await c.db.query(`insert into messages (conversation_id, sender_id, body) values ($1,$2,'private words')`, [conv, a]);
    const r1 = await deliverPendingPushes(c.db, sender);
    const mine = sent.filter((s) => ['tok-good', 'stale', 'tok-revoked'].includes(s.token));
    expect([...new Set(mine.map((s) => s.token))].sort()).toEqual(['stale', 'tok-good']);          // revoked device never receives anything
    expect(mine.filter((s) => s.token === 'stale')).toHaveLength(1);                                // once Apple says Unregistered we stop sending to it
    expect(mine.filter((s) => s.token === 'tok-good')).toHaveLength(2);                             // match + message
    expect(mine.every((s) => s.body === pushText('message', 'de')!.body || s.body === pushText('match', 'de')!.body)).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('private words');
    expect((await c.admin.query(`select apns_token from user_sessions where device_id = 'dev-2'`)).rows[0].apns_token).toBeNull();
    expect(r1.sent).toBeGreaterThanOrEqual(1);
    const before = sent.length; await deliverPendingPushes(c.db, sender);
    expect(sent.length).toBe(before);                                          // at-most-once per notification row
  });

  it('a user who is not active gets no push', async () => {
    sent.length = 0;
    await c.admin.query(`update notifications set push_sent_at = now() where push_sent_at is null`);
    const a = await mkUser(c); const b = await mkUser(c);
    await c.admin.query(`insert into user_sessions (user_id, device_id, apns_token) values ($1,'dev-s','tok-susp')`, [b]);
    await makeMatch(c, a, b);
    await c.admin.query(`update users set status = 'suspended' where id = $1`, [b]);
    await deliverPendingPushes(c.db, sender);
    expect(sent.find((s) => s.token === 'tok-susp')).toBeUndefined();
  });
});

describe('calls (LiveKit token minting)', () => {
  const cfg = { LIVEKIT_URL: 'wss://lk.example.test', LIVEKIT_API_KEY: 'APIkey', LIVEKIT_API_SECRET: 's'.repeat(40) };
  const svc = () => new CallService(c.db, cfg);

  it('only matched users can call; tokens are short-lived, room-scoped and carry the right grants', async () => {
    const a = await mkUser(c); const b = await mkUser(c); const stranger = await mkUser(c);
    const { conversation_id: conv } = await makeMatch(c, a, b);
    await expect(svc().start(stranger, conv, 'video')).rejects.toMatchObject({ status: 404 });
    const call = await svc().start(a, conv, 'video');
    const v = await jwtVerify(call.token, new TextEncoder().encode(cfg.LIVEKIT_API_SECRET), { issuer: 'APIkey' });
    expect(v.payload.sub).toBe(a); expect((v.payload as any).video).toMatchObject({ room: `call_${call.callId}`, roomJoin: true });
    expect((v.payload.exp as number) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(600);
    await expect(svc().start(b, conv, 'audio')).rejects.toMatchObject({ code: 'CALL_IN_PROGRESS' });
    await expect(svc().answer(stranger, call.callId, true)).rejects.toMatchObject({ status: 404 });
    await expect(svc().answer(a, call.callId, true)).rejects.toMatchObject({ status: 404 });      // the caller cannot "answer" their own call
    const acc = await svc().answer(b, call.callId, true);
    expect(acc.state).toBe('accepted'); expect((await jwtVerify((acc as any).token, new TextEncoder().encode(cfg.LIVEKIT_API_SECRET))).payload.sub).toBe(b);
    expect((await svc().end(a, call.callId)).state).toBe('ended');
    expect((await c.admin.query(`select count(*)::int n from notifications where user_id = $1 and type = 'call'`, [b])).rows[0].n).toBe(1);
  });

  it('declining, missed-call expiry, blocked pairs and the unconfigured case behave safely', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    const { conversation_id: conv } = await makeMatch(c, a, b);
    const call = await svc().start(a, conv, 'audio');
    expect((await svc().answer(b, call.callId, false)).state).toBe('declined');
    const c2 = await svc().start(a, conv, 'audio');
    await c.admin.query(`update calls set created_at = now() - interval '2 minutes' where id = $1`, [c2.callId]);
    expect(await svc().expireRinging()).toBeGreaterThanOrEqual(1);
    expect((await c.admin.query(`select state from calls where id = $1`, [c2.callId])).rows[0].state).toBe('missed');
    await c.db.query(`insert into blocks (blocker_id, blocked_id) values ($1,$2)`, [b, a]);
    await expect(svc().start(a, conv, 'audio')).rejects.toMatchObject({ status: 404 });
    const off = new CallService(c.db, {});
    const x = await mkUser(c); const y = await mkUser(c); const { conversation_id: cv2 } = await makeMatch(c, x, y);
    await expect(off.start(x, cv2, 'audio')).rejects.toMatchObject({ status: 503, code: 'CALLS_NOT_CONFIGURED' });
    expect(randomUUID()).toBeTruthy();
  });
});
