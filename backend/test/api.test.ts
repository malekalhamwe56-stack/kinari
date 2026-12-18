import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { buildContainer, type Container } from '../src/container.js';
import { MediaSigner } from '../src/media/storage.js';
import { ctx, giveTier, makeMatch, mkUser, type Ctx } from './helpers.js';

const JWT = 'j'.repeat(40); const MEDIA = 'm'.repeat(40); const HOOK = 'h'.repeat(24);
let c: Ctx; let k: Container; let app: FastifyInstance; let dir: string;

const env = (over: Record<string, string> = {}) => ({
  NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL!, SUPABASE_JWT_SECRET: JWT, MEDIA_SIGNING_SECRET: MEDIA,
  VERIFICATION_WEBHOOK_SECRET: HOOK, MEDIA_BASE_URL: 'http://media.test/media', MEDIA_LOCAL_DIR: dir, AI_PROVIDERS: 'rules',
  RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'silent', ...over,
});

async function token(sub: string, o: { role?: string; aud?: string; exp?: string; secret?: string } = {}) {
  return new SignJWT({ role: o.role ?? 'authenticated' }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub)
    .setAudience(o.aud ?? 'authenticated').setExpirationTime(o.exp ?? '1h').sign(new TextEncoder().encode(o.secret ?? JWT));
}
const as = async (u: string) => ({ authorization: `Bearer ${await token(u)}` });
async function call(method: string, url: string, user?: string, payload?: unknown, headers: Record<string, string> = {}) {
  const h = { ...(user ? await as(user) : {}), ...headers };
  const res = await app.inject({ method: method as any, url, headers: h, payload: payload as any });
  let json: any; try { json = res.json(); } catch { json = undefined; }
  return { status: res.statusCode, json, res };
}
const staffRole = async (u: string, role: string) => { await c.admin.query(`insert into staff_roles (user_id, role) values ($1,$2)`, [u, role]); };
const pathOf = (u: string) => { const x = new URL(u); return x.pathname + x.search; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinari-api-'));
  c = ctx();
  k = buildContainer(loadConfig(env() as any), { db: c.db });
  app = await buildApp(k);
});
afterAll(async () => { await app.close(); await c.close(); });

describe('authentication', () => {
  it('rejects missing, malformed, expired, wrong-audience, forged and non-user (service_role/anon) tokens', async () => {
    const u = await mkUser(c);
    expect((await call('GET', '/v1/me')).status).toBe(401);
    expect((await call('GET', '/v1/me', undefined, undefined, { authorization: 'Bearer nope' })).status).toBe(401);
    expect((await call('GET', '/v1/me', undefined, undefined, { authorization: `Bearer ${await token(u, { exp: '-10s' })}` })).status).toBe(401);
    expect((await call('GET', '/v1/me', undefined, undefined, { authorization: `Bearer ${await token(u, { aud: 'other' })}` })).status).toBe(401);
    expect((await call('GET', '/v1/me', undefined, undefined, { authorization: `Bearer ${await token(u, { secret: 'x'.repeat(40) })}` })).status).toBe(401);
    expect((await call('GET', '/v1/me', undefined, undefined, { authorization: `Bearer ${await token(u, { role: 'service_role' })}` })).status).toBe(401);
    expect((await call('GET', '/v1/me', undefined, undefined, { authorization: `Bearer ${await token(randomUUID())}` })).status).toBe(401);   // unknown account
    const ok = await call('GET', '/v1/me', u);
    expect(ok.status).toBe(200);
    expect(ok.json.entitlements.tier).toBe('free');
  });

  it('suspended and banned accounts are locked out of the product but can still read their data, export it and appeal', async () => {
    for (const status of ['suspended', 'banned']) {
      const u = await mkUser(c, { status });
      expect((await call('GET', '/v1/discovery', u)).json.error.code).toBe('ACCOUNT_RESTRICTED');
      expect((await call('POST', '/v1/swipes', u, { targetId: randomUUID(), action: 'like' })).status).toBe(403);
      expect((await call('GET', '/v1/me', u)).status).toBe(200);
      expect((await call('POST', '/v1/privacy/export', u)).status).toBe(200);
      expect((await call('POST', '/v1/appeals', u, { statement: 'I believe this was a mistake, please review.' })).status).toBe(200);
    }
  });

  it('validates input and never leaks internals on errors', async () => {
    const u = await mkUser(c);
    const bad = await call('POST', '/v1/swipes', u, { targetId: 'not-a-uuid', action: 'hug' });
    expect(bad.status).toBe(400); expect(bad.json.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(bad.json)).not.toMatch(/stack|node_modules|select |pg_/i);
    expect((await call('GET', '/nope', u)).status).toBe(404);
  });
});

describe('discovery, swipes, matches and the premium paywall', () => {
  it('like → mutual like → match with a conversation; passes are remembered; rewind restores', async () => {
    const a = await mkUser(c, { name: 'Ada', interests: ['hiking'] }); const b = await mkUser(c, { name: 'Bo', interests: ['hiking'] });
    const disc = await call('GET', '/v1/discovery', a);
    expect(disc.status).toBe(200);
    const ids = disc.json.cards.map((x: any) => x.card.user_id);
    expect(ids).toContain(b);
    const card = disc.json.cards.find((x: any) => x.card.user_id === b).card;
    expect(JSON.stringify(card)).not.toMatch(/approx_location|"lat"|"lon"|latitude|longitude|date_of_birth|email/i);
    expect((await call('POST', '/v1/swipes', a, { targetId: b, action: 'like' })).json.matched).toBe(false);
    const m = await call('POST', '/v1/swipes', b, { targetId: a, action: 'like' });
    expect(m.json.matched).toBe(true); expect(m.json.conversationId).toBeTruthy();
    const retry = await call('POST', '/v1/swipes', a, { targetId: b, action: 'like' });                     // network retry of the same swipe
    expect(retry.status).toBe(200); expect(retry.json.matchId).toBe(m.json.matchId);                        // idempotent, no duplicate match
    const x = await mkUser(c); const y = await mkUser(c);
    await call('POST', '/v1/swipes', x, { targetId: y, action: 'pass' });
    expect((await call('POST', '/v1/swipes', x, { targetId: y, action: 'like' })).json.error.code).toBe('ALREADY_SWIPED');   // changing your mind needs Rewind
    expect((await call('GET', '/v1/discovery', x)).json.cards.map((q: any) => q.card.user_id)).not.toContain(y);
    const free = await call('POST', '/v1/swipes/rewind', x);
    expect(free.status).toBe(402); expect(free.json.error.code).toBe('ENTITLEMENT_REQUIRED');                // Rewind is a Premium feature, enforced server-side
    await giveTier(c, x, 'premium');
    expect((await call('POST', '/v1/swipes/rewind', x)).json.restoredId).toBe(y);
  });

  it('"who liked me": free users get only a count (server-enforced), Premium gets the profiles', async () => {
    const me = await mkUser(c); const fan = await mkUser(c, { name: 'Fan' });
    await call('POST', '/v1/swipes', fan, { targetId: me, action: 'like' });
    const free = await call('GET', '/v1/likes/incoming', me);
    expect(free.json).toMatchObject({ locked: true, count: 1, likes: [] });
    await giveTier(c, me, 'premium');
    const prem = await call('GET', '/v1/likes/incoming', me);
    expect(prem.json.locked).toBe(false); expect(prem.json.likes[0].card.user_id).toBe(fan);
  });

  it('daily like limit and Super Like balance map to 429 / 402', async () => {
    const me = await mkUser(c); const t = await mkUser(c);
    expect((await call('POST', '/v1/swipes', me, { targetId: t, action: 'super_like' })).json.error.code).toBe('SUPER_LIKE_BALANCE');
    await c.admin.query(`update system_config set value = '2'::jsonb where key = 'likes_per_day_free'`);
    try {
      const ts = [await mkUser(c), await mkUser(c), await mkUser(c)];
      expect((await call('POST', '/v1/swipes', me, { targetId: ts[0], action: 'like' })).status).toBe(200);
      expect((await call('POST', '/v1/swipes', me, { targetId: ts[1], action: 'like' })).status).toBe(200);
      const over = await call('POST', '/v1/swipes', me, { targetId: ts[2], action: 'like' });
      expect(over.status).toBe(429); expect(over.json.error.code).toBe('LIKE_LIMIT_REACHED');
    } finally { await c.admin.query(`update system_config set value = '25'::jsonb where key = 'likes_per_day_free'`); }
  });
});

describe('messaging (Row Level Security is the authority) — TEST 5', () => {
  it('send is idempotent, creates a body-free notification, and outsiders cannot read or post', async () => {
    const a = await mkUser(c); const b = await mkUser(c); const outsider = await mkUser(c);
    const { conversation_id: conv } = await makeMatch(c, a, b);
    const cid = randomUUID();
    const first = await call('POST', `/v1/conversations/${conv}/messages`, a, { body: 'Hi there, secret-words-123', clientMsgId: cid });
    expect(first.status).toBe(201);
    const again = await call('POST', `/v1/conversations/${conv}/messages`, a, { body: 'Hi there, secret-words-123', clientMsgId: cid });
    expect(again.status).toBe(200); expect(again.json.duplicate).toBe(true); expect(again.json.message.id).toBe(first.json.message.id);

    const n = await c.admin.query(`select type, payload from notifications where user_id = $1 and type = 'message'`, [b]);
    expect(n.rowCount).toBe(1);
    expect(JSON.stringify(n.rows[0].payload)).not.toContain('secret-words');                   // no message text in push payloads
    expect((await c.admin.query(`select count(*)::int n from notifications where user_id = $1 and type = 'message'`, [a])).rows[0].n).toBe(0);

    const list = await call('GET', `/v1/conversations/${conv}/messages`, b);
    expect(list.json.messages.map((m: any) => m.body)).toEqual(['Hi there, secret-words-123']);
    expect((await call('GET', `/v1/conversations`, b)).json.conversations[0]).toMatchObject({ id: conv, unread: 1 });
    await call('POST', `/v1/conversations/${conv}/read`, b);
    expect((await call('GET', `/v1/conversations`, b)).json.conversations[0].unread).toBe(0);

    expect((await call('GET', `/v1/conversations/${conv}/messages`, outsider)).status).toBe(404);
    const post = await call('POST', `/v1/conversations/${conv}/messages`, outsider, { body: 'let me in', clientMsgId: randomUUID() });
    expect(post.status).toBe(403);
    expect((await call('PATCH', `/v1/messages/${first.json.message.id}`, outsider, { body: 'tampered' })).status).toBe(404);
    expect((await call('PATCH', `/v1/messages/${first.json.message.id}`, b, { body: 'tampered' })).status).toBe(404);   // not the sender
  });

  it('blocking ends the match and the conversation; unmatching stops messaging; blocked users cannot see the profile', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    const { conversation_id: conv, match_id } = await makeMatch(c, a, b);
    expect((await call('GET', `/v1/profiles/${a}`, b)).status).toBe(200);
    expect((await call('POST', '/v1/blocks', a, { userId: b })).status).toBe(200);
    expect((await call('GET', `/v1/profiles/${a}`, b)).status).toBe(404);
    expect((await call('GET', `/v1/profiles/${b}`, a)).status).toBe(404);
    expect((await call('POST', `/v1/conversations/${conv}/messages`, b, { body: 'hello?', clientMsgId: randomUUID() })).status).toBe(403);
    expect((await call('GET', '/v1/conversations', b)).json.conversations).toEqual([]);
    expect((await call('DELETE', `/v1/matches/${match_id}`, a)).status).toBe(200);
    expect((await call('DELETE', '/v1/blocks/' + b, a)).status).toBe(200);
  });

  it('message edit window and soft-delete are enforced for the sender only', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    const { conversation_id: conv } = await makeMatch(c, a, b);
    const m = (await call('POST', `/v1/conversations/${conv}/messages`, a, { body: 'first', clientMsgId: randomUUID() })).json.message;
    expect((await call('PATCH', `/v1/messages/${m.id}`, a, { body: 'second' })).json.body).toBe('second');
    expect((await call('DELETE', `/v1/messages/${m.id}`, a)).status).toBe(200);
    expect((await call('GET', `/v1/conversations/${conv}/messages`, b)).json.messages[0]).toMatchObject({ deleted: true, body: null });
  });
});

describe('trust & safety: reports, moderation, appeals, scam signals', () => {
  it('a report freezes the conversation as evidence; later edits/deletes cannot erase it; only humans decide', async () => {
    const reporter = await mkUser(c); const bad = await mkUser(c); const mod = await mkUser(c); const mod2 = await mkUser(c); const admin = await mkUser(c);
    await staffRole(mod, 'moderator'); await staffRole(mod2, 'moderator'); await staffRole(admin, 'administrator');
    const { conversation_id: conv } = await makeMatch(c, reporter, bad);
    const sent = (await call('POST', `/v1/conversations/${conv}/messages`, bad, { body: 'you are going to regret this', clientMsgId: randomUUID() })).json.message;
    const rep = await call('POST', '/v1/reports', reporter, { reportedId: bad, category: 'harassment', conversationId: conv, messageId: sent.id, details: 'threats' });
    expect(rep.status).toBe(201);
    await call('DELETE', `/v1/messages/${sent.id}`, bad);                                      // offender deletes the message afterwards
    const ev = (await c.admin.query(`select evidence from reports where id = $1`, [rep.json.reportId])).rows[0].evidence;
    expect(ev).toHaveLength(1); expect(ev[0].body).toBe('you are going to regret this');

    // reporting someone from a conversation you are not part of is refused
    const stranger = await mkUser(c);
    expect((await call('POST', '/v1/reports', stranger, { reportedId: bad, category: 'spam', conversationId: conv })).status).toBe(403);
    expect((await call('POST', '/v1/reports', reporter, { reportedId: reporter, category: 'spam' })).status).toBe(400);

    // RBAC
    expect((await call('GET', '/v1/staff/cases', reporter)).json.error.code).toBe('STAFF_ROLE_REQUIRED');
    const queue = await call('GET', '/v1/staff/cases', mod);
    const row = queue.json.cases.find((q: any) => q.subject_user_id === bad);
    expect(row).toMatchObject({ category: 'harassment', priority: 2, evidence_items: 1 });
    expect((await call('GET', `/v1/staff/cases/${row.id}`, mod)).json.case.evidence[0].body).toBe('you are going to regret this');

    // moderators can suspend with a reason, but cannot permanently ban; the decision needs a written reason
    expect((await call('POST', `/v1/staff/cases/${row.id}/decision`, mod, { decision: 'suspended', reason: 'x' })).status).toBe(400);
    expect((await call('POST', `/v1/staff/cases/${row.id}/decision`, mod, { decision: 'banned', reason: 'threats against a user' })).status).toBe(403);
    expect((await call('POST', `/v1/staff/cases/${row.id}/decision`, mod, { decision: 'suspended', reason: 'threats against a user' })).status).toBe(200);
    expect((await call('GET', '/v1/discovery', bad)).json.error.code).toBe('ACCOUNT_RESTRICTED');

    // appeal → reviewed by a DIFFERENT staff member → overturn restores access
    const ap = await call('POST', '/v1/appeals', bad, { statement: 'It was a joke between friends, I am sorry.', caseId: row.id });
    expect(ap.status).toBe(200);
    expect((await call('POST', '/v1/appeals', bad, { statement: 'Second appeal for the very same case.', caseId: row.id })).status).toBe(409);
    expect((await call('POST', `/v1/staff/appeals/${ap.json.appealId}/decision`, mod, { outcome: 'overturned', note: 'self review' })).status).toBe(403);
    expect((await call('POST', `/v1/staff/appeals/${ap.json.appealId}/decision`, mod2, { outcome: 'overturned', note: 'context shows banter' })).status).toBe(200);
    expect((await call('GET', '/v1/discovery', bad)).status).toBe(200);

    // everything above is in the tamper-evident audit log
    const audit = await call('GET', '/v1/staff/audit?targetType=moderation_case', admin);
    expect(audit.json.entries.map((e: any) => e.action)).toEqual(expect.arrayContaining(['case_decided', 'case_viewed']));
    expect((await call('GET', '/v1/staff/audit', mod)).status).toBe(403);
    expect((await call('GET', '/v1/staff/audit/verify', admin)).json.intact).toBe(true);
  });

  it('only an administrator can permanently ban; AI/rule signals alone never suspend or ban anyone', async () => {
    const victim = await mkUser(c); const scammer = await mkUser(c); const admin = await mkUser(c);
    await staffRole(admin, 'administrator');
    const { conversation_id: conv } = await makeMatch(c, victim, scammer);
    await call('POST', `/v1/conversations/${conv}/messages`, scammer,
      { body: 'Join my trading platform, guaranteed profit! Send gift cards or text me on WhatsApp +31 6 1234 5678', clientMsgId: randomUUID() });
    let flagged: any;
    for (let i = 0; i < 20 && !flagged; i++) {
      flagged = (await c.admin.query(`select * from moderation_cases where subject_user_id = $1 and source = 'ai_flag'`, [scammer])).rows[0];
      if (!flagged) await sleep(100);
    }
    expect(flagged).toBeTruthy();
    expect(flagged.ai_signals.assistive_only).toBe(true);
    expect((await c.admin.query(`select status::text s from users where id = $1`, [scammer])).rows[0].s).toBe('active');   // message delivered, account untouched
    expect((await call('GET', `/v1/conversations/${conv}/messages`, victim)).json.messages).toHaveLength(1);
    expect((await call('POST', `/v1/staff/cases/${flagged.id}/decision`, admin, { decision: 'banned', reason: 'romance scam pattern confirmed by review' })).status).toBe(200);
    expect((await c.admin.query(`select status::text s from users where id = $1`, [scammer])).rows[0].s).toBe('banned');
  });

  it('staff roles are least-privilege: analysts see aggregates only, support agents see account status but not cases or evidence', async () => {
    const analyst = await mkUser(c); const support = await mkUser(c); const target = await mkUser(c);
    await staffRole(analyst, 'analyst'); await staffRole(support, 'support_agent');
    expect((await call('GET', '/v1/staff/metrics', analyst)).status).toBe(200);
    expect((await call('GET', '/v1/staff/cases', analyst)).status).toBe(403);
    expect((await call('GET', '/v1/staff/cases', support)).status).toBe(403);
    expect((await call('GET', `/v1/staff/support/users/${target}`, analyst)).status).toBe(403);
    const sup = await call('GET', `/v1/staff/support/users/${target}`, support);
    expect(sup.status).toBe(200);
    expect(JSON.stringify(sup.json)).not.toMatch(/date_of_birth|email|evidence|messages/);
    expect((await call('PUT', '/v1/staff/flags/e2ee_chat', analyst, { enabled: true })).status).toBe(403);
  });
});

describe('private media (signed, expiring URLs)', () => {
  it('upload requires a valid signature, the exact content type and respects size; playback supports byte ranges', async () => {
    const u = await mkUser(c);
    const created = await call('POST', '/v1/videos', u, { contentType: 'video/mp4' });
    expect(created.status).toBe(201);
    const putPath = pathOf(created.json.uploadUrl);
    const body = Buffer.from('not-a-real-video-but-bytes');
    const tampered = putPath.replace(/sig=(.)/, (_m, ch) => `sig=${ch === 'A' ? 'B' : 'A'}`);
    expect((await app.inject({ method: 'PUT', url: tampered, headers: { 'content-type': 'video/mp4' }, payload: body })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: putPath, headers: { 'content-type': 'image/png' }, payload: body })).statusCode).toBe(415);
    expect((await app.inject({ method: 'PUT', url: putPath, headers: { 'content-type': 'video/mp4' }, payload: body })).statusCode).toBe(201);
    // a GET link cannot be used as a PUT link and vice versa
    const getUrl = k.signer.sign('GET', new URL(created.json.uploadUrl).pathname.replace('/media/', ''), 60);
    expect((await app.inject({ method: 'PUT', url: pathOf(getUrl), headers: { 'content-type': 'video/mp4' }, payload: body })).statusCode).toBe(403);
    // no listing / traversal
    expect((await app.inject({ method: 'GET', url: '/media/../../etc/passwd' })).statusCode).toBeGreaterThanOrEqual(400);

    await k.store.put('t/range.mp4', Buffer.from('0123456789'));
    const g = pathOf(k.signer.sign('GET', 't/range.mp4', 60));
    const full = await app.inject({ method: 'GET', url: g });
    expect(full.statusCode).toBe(200); expect(full.headers['cache-control']).toContain('no-store'); expect(full.headers['content-type']).toBe('video/mp4');
    const part = await app.inject({ method: 'GET', url: g, headers: { range: 'bytes=2-5' } });
    expect(part.statusCode).toBe(206); expect(part.body).toBe('2345'); expect(part.headers['content-range']).toBe('bytes 2-5/10');
    expect((await app.inject({ method: 'GET', url: g, headers: { range: 'bytes=50-60' } })).statusCode).toBe(416);
    await k.store.put('videos/u/v/mp4_720', Buffer.from('abc')); await k.store.put('videos/u/v/poster', Buffer.from('abc'));
    expect((await app.inject({ method: 'GET', url: pathOf(k.signer.sign('GET', 'videos/u/v/mp4_720', 60)) })).headers['content-type']).toBe('video/mp4');   // extension-less renditions still play in AVPlayer
    expect((await app.inject({ method: 'GET', url: pathOf(k.signer.sign('GET', 'videos/u/v/poster', 60)) })).headers['content-type']).toBe('image/jpeg');
    const expired = pathOf(new MediaSigner(MEDIA, 'http://media.test/media', () => Date.now() - 3_600_000).sign('GET', 't/range.mp4', 60));
    expect((await app.inject({ method: 'GET', url: expired })).statusCode).toBe(410);
    expect((await app.inject({ method: 'GET', url: '/media/t/range.mp4' })).statusCode).toBe(403);         // unsigned
  });
});

describe('webhooks', () => {
  it('verification webhook is verified over the RAW body (not a re-serialised copy) and unsigned calls are refused', async () => {
    const raw = JSON.stringify({ eventId: 'evt1', sessionId: randomUUID(), outcome: 'verified' }, null, 3);   // odd whitespace on purpose
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', HOOK).update(`${ts}.${raw}`).digest('hex');
    const good = await app.inject({ method: 'POST', url: '/v1/webhooks/verification', headers: { 'content-type': 'application/json', 'x-kinari-timestamp': ts, 'x-kinari-signature': sig }, payload: raw });
    expect(good.statusCode).toBe(404);                                                                         // signature accepted → processed → unknown session
    expect(good.json().result).toBe('unknown_session');
    const bad = await app.inject({ method: 'POST', url: '/v1/webhooks/verification', headers: { 'content-type': 'application/json', 'x-kinari-timestamp': ts, 'x-kinari-signature': 'deadbeef' }, payload: raw });
    expect(bad.statusCode).toBe(401);
    const none = await app.inject({ method: 'POST', url: '/v1/webhooks/verification', headers: { 'content-type': 'application/json' }, payload: raw });
    expect(none.statusCode).toBe(401);
    const replayOld = await app.inject({ method: 'POST', url: '/v1/webhooks/verification', headers: { 'content-type': 'application/json', 'x-kinari-timestamp': '1000', 'x-kinari-signature': createHmac('sha256', HOOK).update(`1000.${raw}`).digest('hex') }, payload: raw });
    expect(replayOld.statusCode).toBe(401);
  });

  it('Apple notifications and purchase claims are verified server-side and fail closed', async () => {
    // no pinned Apple root configured → refuse to trust anything (503), never "accept because we cannot check"
    const garbage = { signedPayload: 'a.b.c'.padEnd(40, 'x') };
    expect((await app.inject({ method: 'POST', url: '/v1/webhooks/apple', payload: garbage })).statusCode).toBe(503);
    const u = await mkUser(c);
    expect((await call('POST', '/v1/billing/transactions', u, { signedTransaction: 'eyJhbGciOiJFUzI1NiJ9.e30.sig'.padEnd(40, 'x') })).status).toBe(503);
    expect((await call('GET', '/v1/billing/entitlements', u)).json.tier).toBe('free');

    // with a pinned root, a payload that is not signed by it is a 400
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'root-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(d, 'k.pem'), '-subj', '/CN=Test Root', '-days', '2', '-out', path.join(d, 'root.pem')], { stdio: 'pipe' });
    const pinned = await buildApp(buildContainer(loadConfig(env({ APPLE_ROOT_CA_PEM: fs.readFileSync(path.join(d, 'root.pem'), 'utf8') }) as any), { db: c.db }));
    expect((await pinned.inject({ method: 'POST', url: '/v1/webhooks/apple', payload: garbage })).statusCode).toBe(400);
    expect((await pinned.inject({ method: 'POST', url: '/v1/billing/transactions', headers: await as(u), payload: { signedTransaction: 'eyJhbGciOiJFUzI1NiJ9.e30.sig'.padEnd(40, 'x') } })).statusCode).toBe(400);
    await pinned.close();
  });
});

describe('privacy rights', () => {
  it('export contains only the caller\'s own data (never other people\'s messages); deletion needs explicit confirmation and hides the profile at once', async () => {
    const a = await mkUser(c, { name: 'Alice' }); const b = await mkUser(c, { name: 'Bob' });
    const { conversation_id: conv } = await makeMatch(c, a, b);
    await call('POST', `/v1/conversations/${conv}/messages`, a, { body: 'alice-says-hello', clientMsgId: randomUUID() });
    await call('POST', `/v1/conversations/${conv}/messages`, b, { body: 'bob-private-reply', clientMsgId: randomUUID() });
    const ex = await call('POST', '/v1/privacy/export', a);
    expect(ex.status).toBe(200);
    const text = JSON.stringify(ex.json);
    expect(text).toContain('alice-says-hello'); expect(text).not.toContain('bob-private-reply');
    expect(text).not.toMatch(/\"sha256\"|\"phash\"/);

    expect((await call('POST', '/v1/privacy/delete-account', a, {})).status).toBe(400);
    expect((await call('POST', '/v1/privacy/delete-account', a, { confirm: 'delete' })).status).toBe(400);
    const del = await call('POST', '/v1/privacy/delete-account', a, { confirm: 'DELETE' });
    expect(del.status).toBe(200); expect(del.json.graceDays).toBe(30);
    expect((await call('GET', `/v1/profiles/${a}`, b)).status).toBe(404);
    expect((await call('GET', '/v1/discovery', a)).json.error.code).toBe('ACCOUNT_RESTRICTED');
    expect((await c.admin.query(`select count(*)::int n from audit_logs where actor_id = $1 and action in ('data_export','account_deletion_requested')`, [a])).rows[0].n).toBe(2);
  });

  it('consent is append-only; withdrawing AI consent erases derived AI data and blocks AI features', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    const { conversation_id: conv } = await makeMatch(c, a, b);
    expect((await call('POST', '/v1/consents', a, { type: 'ai_processing', granted: true, policyVersion: 'v1' })).status).toBe(200);
    expect((await call('POST', '/v1/consents', a, { type: 'ai_processing', granted: false, policyVersion: 'v1' })).status).toBe(200);
    expect((await c.admin.query(`select count(*)::int n from user_consents where user_id = $1 and consent_type = 'ai_processing'`, [a])).rows[0].n).toBe(2);
    const ice = await call('POST', `/v1/conversations/${conv}/assistant/icebreakers`, a, { style: 'friendly', language: 'en' });
    expect([403, 200]).toContain(ice.status);
    if (ice.status === 200) expect(ice.json.suggestions.every((s: any) => s.source !== 'ai')).toBe(true);   // without consent: rule-based fallback only
  });
});

describe('rate limiting & resilience — TEST 6', () => {
  it('per-route and global limits return 429 with retry information', async () => {
    const small = await buildApp(buildContainer(loadConfig(env({ RATE_LIMIT_PER_MINUTE: '5' }) as any), { db: c.db }));
    const u = await mkUser(c); const h = await as(u);
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await small.inject({ method: 'GET', url: '/v1/me', headers: h })).statusCode);
    expect(codes.slice(0, 5).every((x) => x === 200)).toBe(true);
    expect(codes.slice(5).every((x) => x === 429)).toBe(true);
    await small.close();
  });

  it('health is cheap and readiness reflects the database', async () => {
    expect((await call('GET', '/healthz')).json.ok).toBe(true);
    expect((await call('GET', '/readyz')).json.ok).toBe(true);
    const down = await buildApp({ ...k, db: { ...c.db, ping: async () => { throw new Error('db down'); } } });
    expect((await down.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503);
    await down.close();
  });

  it('an unexpected server error is a generic 500 that leaks nothing', async () => {
    const broken = await buildApp({ ...k, discovery: { page: async () => { throw new Error('SECRET connection string postgres://user:pw@host'); } } as any });
    const u = await mkUser(c);
    const r = await broken.inject({ method: 'GET', url: '/v1/discovery', headers: await as(u) });
    expect(r.statusCode).toBe(500); expect(r.body).not.toMatch(/SECRET|postgres:\/\//);
    await broken.close();
  });
});


describe('GET /v1/me consents', () => {
  it('reports the latest consent decision and defaults to NOT consented', async () => {
    const u = await mkUser(c);
    let me = await call('GET', '/v1/me', u);
    expect(me.status).toBe(200);
    expect(me.json.consents).toEqual({ aiProcessing: false, aiConversationAnalysis: false });
    expect((await call('POST', '/v1/consents', u, { type: 'ai_processing', granted: true, policyVersion: 'v1' })).status).toBeLessThan(300);
    me = await call('GET', '/v1/me', u);
    expect(me.json.consents.aiProcessing).toBe(true);
    expect((await call('POST', '/v1/consents', u, { type: 'ai_processing', granted: false, policyVersion: 'v1' })).status).toBeLessThan(300);
    me = await call('GET', '/v1/me', u);
    expect(me.json.consents.aiProcessing).toBe(false);          // withdrawal wins over the earlier grant
  });
});

describe('staff video review route', () => {
  it('is moderator-only and 404s for anything not awaiting review', async () => {
    const plain = await mkUser(c); const analyst = await mkUser(c); const mod = await mkUser(c);
    await staffRole(analyst, 'analyst'); await staffRole(mod, 'moderator');
    const id = randomUUID();
    expect((await call('GET', `/v1/staff/videos/${id}/review`)).status).toBe(401);
    expect((await call('GET', `/v1/staff/videos/${id}/review`, plain)).json.error.code).toBe('STAFF_ROLE_REQUIRED');
    expect((await call('GET', `/v1/staff/videos/${id}/review`, analyst)).status).toBe(403);
    expect((await call('GET', `/v1/staff/videos/${id}/review`, mod)).status).toBe(404);
  });
});


describe('CORS for the admin dashboard', () => {
  it('allows exactly the configured origin on /v1/staff/* and nothing else', async () => {
    const restore = app;
    const a2 = await buildApp(await buildContainer(loadConfig(env({ ADMIN_ORIGIN: 'https://admin.example.com' }))));
    try {
      const pre = await a2.inject({ method: 'OPTIONS', url: '/v1/staff/cases', headers: { origin: 'https://admin.example.com', 'access-control-request-method': 'GET' } });
      expect(pre.statusCode).toBe(204);
      expect(pre.headers['access-control-allow-origin']).toBe('https://admin.example.com');
      expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
      const evil = await a2.inject({ method: 'OPTIONS', url: '/v1/staff/cases', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } });
      expect(evil.headers['access-control-allow-origin']).toBeUndefined();
      const user = await a2.inject({ method: 'GET', url: '/v1/me', headers: { origin: 'https://admin.example.com' } });
      expect(user.headers['access-control-allow-origin']).toBeUndefined();           // not a staff path
    } finally { await a2.close(); }
    const off = await app.inject({ method: 'OPTIONS', url: '/v1/staff/cases', headers: { origin: 'https://admin.example.com' } });
    expect(off.headers['access-control-allow-origin']).toBeUndefined();               // default config: CORS fully off
    void restore;
  });
});


describe('staff verification review queue', () => {
  it('lists review_required users with state and risk only, for moderators only', async () => {
    const u = await mkUser(c); const mod = await mkUser(c); const plain = await mkUser(c);
    await staffRole(mod, 'moderator');
    await c.admin.query(`insert into verification_status (user_id, state, risk_level) values ($1,'review_required','high') on conflict (user_id) do update set state='review_required', risk_level='high'`, [u]);
    expect((await call('GET', '/v1/staff/verification/pending', plain)).status).toBe(403);
    const r = await call('GET', '/v1/staff/verification/pending', mod);
    expect(r.status).toBe(200);
    const row = r.json.pending.find((x: any) => x.user_id === u);
    expect(row).toBeTruthy(); expect(Object.keys(row).sort()).toEqual(['risk_level', 'updated_at', 'user_id']);
  });
});


describe('verification provider without an adapter fails closed', () => {
  it('a non-mock provider name does NOT silently fall back to the mock: no sessions, no verified badge', async () => {
    const a2 = await buildApp(await buildContainer(loadConfig(env({ VERIFICATION_PROVIDER: 'acme-id' }))));
    try {
      const u = await mkUser(c);
      const start = await a2.inject({ method: 'POST', url: '/v1/verification/start', headers: await as(u), payload: { kind: 'selfie', consentGiven: true } });
      expect(start.statusCode).toBe(503); expect(start.json().error.code).toBe('VERIFICATION_PROVIDER_UNAVAILABLE');
      // even a body signed with the shared secret in the mock scheme must not verify anyone
      const sess = (await c.admin.query(`select id from verification_sessions where user_id = $1`, [u])).rows[0].id;
      const raw = JSON.stringify({ eventId: 'evt-1', sessionId: sess, outcome: 'verified' }); const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', HOOK).update(`${ts}.${raw}`).digest('hex');
      const hook = await a2.inject({ method: 'POST', url: '/v1/webhooks/verification', headers: { 'content-type': 'application/json', 'x-signature': sig, 'x-timestamp': ts }, payload: raw });
      expect(hook.statusCode).toBeGreaterThanOrEqual(400);
      expect((await c.admin.query(`select state from verification_status where user_id = $1`, [u])).rows[0]?.state ?? 'none').not.toBe('verified');
    } finally { await a2.close(); }
  });
});


describe('interest catalogue is fully localized (and the onboarding list is built from it)', () => {
  it('all 36 seeded interests have a non-empty label in every launch language', async () => {
    const r = await c.admin.query(`select slug, labels from interests`);
    expect(r.rowCount).toBeGreaterThanOrEqual(36);
    for (const row of r.rows) for (const l of ['en', 'ar', 'nl', 'fr', 'es', 'de', 'it', 'pt', 'tr']) expect(String(row.labels[l] ?? '').trim().length, `${row.slug}/${l}`).toBeGreaterThan(0);
  });
  it('GET /v1/catalog/interests returns localized labels, falls back to English, and needs a session', async () => {
    const u = await mkUser(c);
    expect((await call('GET', '/v1/catalog/interests')).status).toBe(401);
    const nl = (await call('GET', '/v1/catalog/interests?lang=nl', u)).json.interests;
    expect(nl.find((i: any) => i.slug === 'hiking').label).toBe('Wandelen');
    const ar = (await call('GET', '/v1/catalog/interests?lang=ar', u)).json.interests;
    expect(ar.find((i: any) => i.slug === 'cooking').label).toMatch(/[\u0600-\u06FF]/);
    const xx = (await call('GET', '/v1/catalog/interests?lang=zz', u)).json.interests;
    expect(xx.find((i: any) => i.slug === 'hiking').label).toBe('Hiking');           // unsupported language → English
    expect((await call('GET', '/v1/catalog/interests?lang=not-a-code', u)).status).toBe(400);
  });
});

describe('config loading from a copied .env.example', () => {
  const base = { DATABASE_URL: 'postgresql://x/y', SUPABASE_JWT_SECRET: 'j'.repeat(32), MEDIA_SIGNING_SECRET: 'm'.repeat(32), VERIFICATION_WEBHOOK_SECRET: 'w'.repeat(16) };
  it('empty optional values (FOO=) count as unset instead of failing URL checks', () => {
    const cfg = loadConfig({ ...base, SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', ADMIN_ORIGIN: '', REALTIME_DATABASE_URL: '', ANTHROPIC_API_KEY: '' } as any);
    expect(cfg.SUPABASE_URL).toBeUndefined(); expect(cfg.ADMIN_ORIGIN).toBeUndefined();
  });
  it('empty required secrets still fail, naming the variable but never a value', () => {
    expect(() => loadConfig({ ...base, SUPABASE_JWT_SECRET: '' } as any)).toThrow(/SUPABASE_JWT_SECRET/);
    expect(() => loadConfig({ ...base, MEDIA_BACKEND: 'supabase', SUPABASE_URL: '' } as any)).toThrow(/SUPABASE_URL/);
  });
});
