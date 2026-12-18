import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { buildContainer, type Container } from '../src/container.js';
import { ctx, mkUser, type Ctx } from './helpers.js';

const JWT = 'j'.repeat(40);
let c: Ctx; let k: Container; let app: FastifyInstance; let dir: string; let goodJpg: Buffer; let barsJpg: Buffer; let cloneJpg: Buffer; let tinyPng: Buffer;

const tok = (sub: string) => new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(new TextEncoder().encode(JWT));
async function call(method: string, url: string, user: string, payload?: unknown) {
  const res = await app.inject({ method: method as any, url, headers: { authorization: `Bearer ${await tok(user)}` }, payload: payload as any });
  let json: any; try { json = res.json(); } catch { /* no body */ }
  return { status: res.statusCode, json };
}
const pathOf = (u: string) => { const x = new URL(u); return x.pathname + x.search; };
const newPendingUser = async () => {
  const id = randomUUID();
  await c.admin.query(`insert into auth.users (id, email) values ($1,$2)`, [id, `${id}@test.local`]);
  return id;
};
async function uploadPhoto(user: string, position: number, body: Buffer, contentType = 'image/jpeg') {
  const created = await call('POST', '/v1/photos', user, { position, contentType });
  expect(created.status).toBe(201);
  const put = await app.inject({ method: 'PUT', url: pathOf(created.json.uploadUrl), headers: { 'content-type': contentType }, payload: body });
  expect(put.statusCode).toBe(201);
  return { id: created.json.photoId as string, done: await call('POST', `/v1/photos/${created.json.photoId}/complete`, user) };
}
const ff = (args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'pipe' });

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinari-onb-'));
  // a JPEG that really carries EXIF (GPS, camera make, a description with a name/address): fixture generated with Pillow + piexif
  goodJpg = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures/exif-gps.jpg'));
  // a different picture, and the same picture re-encoded at another size (a "stolen photo" re-upload by a second account)
  ff(['-f', 'lavfi', '-i', 'smptebars=size=640x480:rate=1', '-frames:v', '1', path.join(dir, 'bars.jpg')]);
  barsJpg = fs.readFileSync(path.join(dir, 'bars.jpg'));
  ff(['-i', path.join(dir, 'bars.jpg'), '-vf', 'scale=480:360', '-q:v', '5', path.join(dir, 'bars-clone.jpg')]);
  cloneJpg = fs.readFileSync(path.join(dir, 'bars-clone.jpg'));
  ff(['-f', 'lavfi', '-i', 'color=c=red:size=64x64:rate=1', '-frames:v', '1', path.join(dir, 'tiny.png')]);
  tinyPng = fs.readFileSync(path.join(dir, 'tiny.png'));
  c = ctx();
  k = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL!, SUPABASE_JWT_SECRET: JWT, MEDIA_SIGNING_SECRET: 'm'.repeat(40),
    VERIFICATION_WEBHOOK_SECRET: 'h'.repeat(24), MEDIA_BASE_URL: 'http://media.test/media', MEDIA_LOCAL_DIR: dir, AI_PROVIDERS: 'rules', RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'silent' } as any), { db: c.db });
  app = await buildApp(k);
});
afterAll(async () => { await app.close(); await c.close(); });

const goodProfile = (over: Record<string, unknown> = {}) => ({
  firstName: 'Mira', birthday: '1994-05-17', gender: 'woman', bio: 'Climbing, cooking, long walks.', city: 'Amsterdam', countryCode: 'NL', languages: ['en', 'nl'],
  preferredLanguage: 'nl', interests: ['hiking', 'cooking'], prompts: [{ key: 'ideal_sunday', answer: 'Market, then a long walk.' }],
  relationship: { modes: ['serious'], intention: 'long_term' }, discovery: { interestedIn: ['man', 'woman'], minAge: 25, maxAge: 45, maxDistanceKm: 50 }, ...over,
});

describe('onboarding gate (a new account is "pending" until the safety minimums exist)', () => {
  it('pending accounts cannot use discovery; incomplete onboarding is refused with the exact missing steps', async () => {
    const u = await newPendingUser();
    expect((await call('GET', '/v1/discovery', u)).status).toBe(200);                        // pending users may call it but see nothing (not active)
    const first = await call('POST', '/v1/me/onboarding/complete', u);
    expect(first.status).toBe(422); expect(first.json.error.code).toBe('ONBOARDING_INCOMPLETE');
    expect(first.json.error.details.missing).toEqual(expect.arrayContaining(['birthday', 'profile', 'photos(2)', 'consent_terms', 'consent_privacy']));
  });

  it('under-18 sign-ups are refused by the database rule and mapped to a clear error', async () => {
    const u = await newPendingUser();
    const now = new Date(); const minor = `${now.getUTCFullYear() - 17}-06-15`;
    const r = await call('PUT', '/v1/me/profile', u, goodProfile({ birthday: minor }));
    expect(r.status).toBe(400); expect(r.json.error.code).toBe('UNDERAGE');
    expect((await c.admin.query(`select date_of_birth from users where id = $1`, [u])).rows[0].date_of_birth).toBeNull();
  });

  it('input validation: bad ranges, unknown languages, absurd values never reach the database', async () => {
    const u = await newPendingUser();
    for (const bad of [{ discovery: { interestedIn: ['man'], minAge: 17, maxAge: 40, maxDistanceKm: 5 } }, { languages: ['xx'] }, { gender: 'robot' }, { bio: 'x'.repeat(1001) }, { relationship: { modes: ['serious'], intention: 'relationship' } }, { birthday: '17/05/1994' }, { interests: ['Bad Slug!'] }]) {
      expect((await call('PUT', '/v1/me/profile', u, goodProfile(bad as any))).status).toBe(400);
    }
    expect((await call('PUT', '/v1/me/location', u, { lat: 91, lon: 0 })).status).toBe(400);
  });

  it('full happy path: profile → snapped location → photos (sanitised) → consents → active → visible only after photo approval', async () => {
    const u = await newPendingUser(); const viewer = await mkUser(c, { name: 'Viewer' });
    expect((await call('PUT', '/v1/me/location', u, { lat: 52.3702, lon: 4.8952 })).status).toBe(409);   // location needs a profile first
    expect((await call('PUT', '/v1/me/profile', u, goodProfile())).status).toBe(200);
    const loc = await call('PUT', '/v1/me/location', u, { lat: 52.37021234, lon: 4.89519876 });
    expect(loc.json.precision).toBe('approximate');
    const stored = (await c.admin.query(`select st_x(approx_location::geometry) lon, st_y(approx_location::geometry) lat from profiles where user_id = $1`, [u])).rows[0];
    expect(stored.lat).not.toBe(52.37021234); expect(Math.abs(stored.lat - 52.37021234)).toBeLessThan(0.006);     // exact point is never stored

    const p1 = await uploadPhoto(u, 0, goodJpg); const p2 = await uploadPhoto(u, 1, goodJpg);
    expect(p1.done.status).toBe(200); expect(p1.done.json.moderationState).toBe('pending');
    // the stored object is a sanitised re-encode: GPS / author tags are gone even though the upload had them
    expect(goodJpg.includes(Buffer.from('Exif\0\0'))).toBe(true);                                              // the fixture really has EXIF…
    expect(goodJpg.includes(Buffer.from('Jane Doe home address'))).toBe(true);
    const stored1 = await k.store.get(`photos/${u}/${p1.id}.jpg`);
    expect(stored1.includes(Buffer.from('Exif\0\0'))).toBe(false);                                            // …and the stored copy has none of it
    expect(stored1.includes(Buffer.from('Jane Doe'))).toBe(false); expect(stored1.includes(Buffer.from('AcmeCam'))).toBe(false);
    expect((await k.store.stat(`photos-raw/${u}/${p1.id}`))).toBeNull();                                        // raw original deleted

    // still not activatable without consents
    expect((await call('POST', '/v1/me/onboarding/complete', u)).json.error.details.missing).toEqual(['consent_terms', 'consent_privacy']);
    for (const type of ['terms', 'privacy']) await call('POST', '/v1/consents', u, { type, granted: true, policyVersion: 'v1' });
    const done = await call('POST', '/v1/me/onboarding/complete', u);
    expect(done.json.status).toBe('active');
    expect((await call('POST', '/v1/me/onboarding/complete', u)).json.status).toBe('active');                    // idempotent

    // others can find the profile, but its PENDING photos are not shown to them
    const seen = (await call('GET', `/v1/profiles/${u}`, viewer)).json;
    expect(seen.first_name).toBe('Mira'); expect(seen.photos).toEqual([]);
    // the owner sees their own pending photos
    expect((await call('GET', `/v1/profiles/${u}`, u)).json.photos).toHaveLength(2);
    expect((await call('GET', '/v1/me/profile', u)).json.discovery).toMatchObject({ min_age: 25, max_age: 45 });

    // moderator approves → visible to others
    const mod = await mkUser(c); await c.admin.query(`insert into staff_roles (user_id, role) values ($1,'moderator')`, [mod]);
    const queue = (await call('GET', '/v1/staff/photos/pending', mod)).json.photos.filter((x: any) => x.userId === u);
    expect(queue).toHaveLength(2);
    expect((await call('POST', `/v1/staff/photos/${p1.id}/decision`, viewer, { decision: 'approve' })).status).toBe(403);
    expect((await call('POST', `/v1/staff/photos/${p1.id}/decision`, mod, { decision: 'approve' })).status).toBe(200);
    expect((await call('GET', `/v1/profiles/${u}`, viewer)).json.photos).toHaveLength(1);
    expect((await call('POST', `/v1/staff/photos/${p2.id}/decision`, mod, { decision: 'reject', reason: 'blurry' })).status).toBe(200);
    expect((await k.store.stat(`photos/${u}/${p2.id}.jpg`))).toBeNull();                                         // rejected media is deleted
  });

  it('photo hygiene: wrong type, invalid image, too small, missing upload, and a re-upload of someone else\'s picture is flagged for humans', async () => {
    const u = await newPendingUser(); await call('PUT', '/v1/me/profile', u, goodProfile());
    expect((await call('POST', '/v1/photos', u, { position: 0, contentType: 'image/gif' })).status).toBe(415);
    expect((await call('POST', '/v1/photos', u, { position: 12, contentType: 'image/jpeg' })).status).toBe(400);
    const notImage = await uploadPhoto(u, 0, Buffer.from('definitely not an image'));
    expect(notImage.done.status).toBe(422); expect(notImage.done.json.error.code).toBe('INVALID_IMAGE');
    const small = await uploadPhoto(u, 1, tinyPng, 'image/png');
    expect(small.done.json.error.code).toBe('IMAGE_TOO_SMALL');
    const missing = await call('POST', '/v1/photos', u, { position: 2, contentType: 'image/jpeg' });
    expect((await call('POST', `/v1/photos/${missing.json.photoId}/complete`, u)).json.error.code).toBe('UPLOAD_MISSING');
    expect((await c.admin.query(`select count(*)::int n from profile_photos where user_id = $1 and sha256 is not null`, [u])).rows[0].n).toBe(0);

    const thief = await newPendingUser(); await call('PUT', '/v1/me/profile', thief, goodProfile({ firstName: 'Copycat' }));
    const original = await uploadPhoto(u, 0, barsJpg); expect(original.done.json.duplicateSuspected).toBe(false);
    const stolen = await uploadPhoto(thief, 0, cloneJpg);
    expect(stolen.done.json).toMatchObject({ duplicateSuspected: true, moderationState: 'pending' });
    expect((await c.admin.query(`select signal from account_risk_signals where user_id = $1`, [thief])).rows.map((r) => r.signal)).toContain('reused_photo');
    expect((await c.admin.query(`select source from moderation_cases where subject_user_id = $1`, [thief])).rows.map((r) => r.source)).toContain('photo');
    expect((await c.admin.query(`select status::text s from users where id = $1`, [thief])).rows[0].s).toBe('pending');            // flagged, never auto-banned

    // someone else's photo id is invisible to you
    expect((await call('POST', `/v1/photos/${original.id}/complete`, thief)).status).toBe(404);
    expect((await call('DELETE', `/v1/photos/${original.id}`, thief)).status).toBe(404);
  });

  it('privacy settings are written as the user; Elite-only incognito is enforced by the database', async () => {
    const u = await mkUser(c);
    expect((await call('PUT', '/v1/me/privacy', u, { showAge: false, showDistance: false })).status).toBe(200);
    expect((await call('GET', '/v1/me/profile', u)).json.privacy).toMatchObject({ show_age: false, show_distance: false });
    expect((await call('PUT', '/v1/me/privacy', u, { incognito: true })).status).toBeGreaterThanOrEqual(400);
    expect((await call('PUT', '/v1/me/privacy', u, { admin: true } as any)).status).toBe(200);        // unknown keys are ignored, never written
  });
});
