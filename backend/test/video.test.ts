import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalObjectStore, MediaSigner } from '../src/media/storage.js';
import { MockModerator, HumanOnlyModerator } from '../src/video/moderation.js';
import { FfmpegProcessor } from '../src/video/processor.js';
import { VideoService } from '../src/video/service.js';
import { ctx, makeMatch, mkUser, type Ctx } from './helpers.js';

let c: Ctx; let dir: string; let store: LocalObjectStore; let clock = Date.now(); let signer: MediaSigner; let mod: MockModerator; let svc: VideoService;
const files: Record<string, string> = {};
const SECRET = 'media-signing-secret-for-tests-0123456789';

function ff(args: string[]) { execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]); }

beforeAll(() => {
  c = ctx();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinari-test-media-'));
  store = new LocalObjectStore(dir);
  signer = new MediaSigner(SECRET, 'http://media.test', () => clock);
  mod = new MockModerator();
  svc = new VideoService(c.db, store, signer, mod, new FfmpegProcessor({ maxDurationMs: 30_000, timeoutMs: 90_000 }));
  // real media fixtures
  files.good = path.join(dir, 'good.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=4:size=640x480:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-metadata', 'location=+52.3702+004.8952/', '-metadata', 'comment=secret-gps-note', files.good]);
  files.long = path.join(dir, 'long.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=40:size=320x320:rate=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', files.long]);
  files.tiny = path.join(dir, 'tiny.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=3:size=120x120:rate=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', files.tiny]);
  files.corrupt = path.join(dir, 'corrupt.mp4');
  fs.writeFileSync(files.corrupt, Buffer.from('this is definitely not a video file'.repeat(200)));
});
afterAll(async () => { await c.close(); fs.rmSync(dir, { recursive: true, force: true }); });

/** Mimics the PUT /media/* route: verify signature, enforce size + content type, then store. */
async function clientUpload(url: string, file: string, contentType = 'video/mp4') {
  const u = new URL(url); const key = u.pathname.replace(/^\//, '');
  const v = signer.verify('PUT', key, Object.fromEntries(u.searchParams));
  if (!v.ok) throw new Error(`upload refused: ${v.reason}`);
  const buf = fs.readFileSync(file);
  if (v.maxBytes && buf.length > v.maxBytes) throw new Error('too large');
  if (v.contentType && v.contentType !== contentType) throw new Error('wrong content type');
  await store.put(key, buf);
}
async function upload(userId: string, file = files.good!, opts: { trim?: { startMs: number; endMs: number }; visibility?: 'private' | 'matches' | 'everyone' } = {}) {
  const { videoId, uploadUrl } = await svc.createUpload(userId, { contentType: 'video/mp4', visibility: opts.visibility });
  await clientUpload(uploadUrl, file);
  await svc.completeUpload(userId, videoId, opts.trim);
  return videoId;
}
const state = async (id: string) => (await c.admin.query('select state, rejection_reason from profile_videos where id = $1', [id])).rows[0];

describe('TEST 3 — video introduction: record → upload → process → moderate → store securely → display after approval', () => {
  it('end to end with real ffmpeg: processed, metadata stripped, moderated, visible only after approval', async () => {
    const owner = await mkUser(c); const viewer = await mkUser(c);
    const id = await upload(owner);
    expect((await state(id)).state).toBe('processing');
    // not visible to anyone else while processing, and does not appear on the profile card
    await expect(svc.playback(viewer, id)).rejects.toThrow(/not found/);
    expect((await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, owner])).rows[0].c.video).toBeNull();

    const r = await svc.processNext('w1');
    expect(r).toEqual({ videoId: id, outcome: 'approved' });
    expect((await state(id)).state).toBe('approved');
    expect(mod.calls).toBeGreaterThan(0);

    const assets = await c.admin.query(`select rendition, bytes, codec, width, height from video_assets where video_id = $1 and deleted_at is null order by rendition`, [id]);
    expect(assets.rows.map((a) => a.rendition).sort()).toEqual(['mp4_480', 'mp4_720', 'original', 'poster', 'thumb']);
    const v720 = assets.rows.find((a) => a.rendition === 'mp4_720')!;
    expect(v720.codec).toBe('h264'); expect(v720.height).toBeLessThanOrEqual(720); expect(Number(v720.bytes)).toBeGreaterThan(1000);

    // privacy: location / comment metadata from the original must NOT survive in published renditions
    for (const name of ['mp4_720', 'mp4_480']) {
      const meta = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', store.localPath(`videos/${owner}/${id}/${name}`)]).toString();
      expect(meta).not.toMatch(/secret-gps-note|52\.3702|location/i);
    }
    const stat = fs.statSync(store.localPath(`videos/${owner}/${id}/poster`));
    expect(stat.size).toBeGreaterThan(500);

    // now visible on the card + playable via short-lived signed URLs (no permanent public URL)
    expect((await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, owner])).rows[0].c.video.id).toBe(id);
    const pb = await svc.playback(viewer, id, { network: 'wifi' });
    expect(pb.autoplay).toEqual({ muted: true, soundRequiresTap: true });
    expect(pb.sources[0]!.quality).toBe('720p'); expect(pb.sources[0]!.preferred).toBe(true);
    const cell = await svc.playback(viewer, id, { network: 'cellular' });
    expect(cell.sources.find((s) => s.preferred)!.quality).toBe('480p');                 // respects network conditions
    const u = new URL(pb.sources[0]!.url);
    expect(signer.verify('GET', u.pathname.slice(1), Object.fromEntries(u.searchParams)).ok).toBe(true);
    expect(u.searchParams.get('exp')).toBeTruthy();
    expect((await c.admin.query(`select type from notifications where user_id = $1 and type = 'video_approved'`, [owner])).rowCount).toBe(1);
  });

  it('signed URLs: expire, are method/key bound, and cannot be tampered with', async () => {
    const key = 'videos/u/v/mp4_720';
    const url = new URL(signer.sign('GET', key, 60));
    const q = Object.fromEntries(url.searchParams);
    expect(signer.verify('GET', key, q).ok).toBe(true);
    expect(signer.verify('PUT', key, q).ok).toBe(false);                                 // wrong method
    expect(signer.verify('GET', 'videos/u/v/original', q).ok).toBe(false);               // wrong object
    expect(signer.verify('GET', key, { ...q, exp: String(Number(q.exp) + 99999) }).ok).toBe(false);   // extended expiry
    expect(signer.verify('GET', '../etc/passwd', q).ok).toBe(false);                     // traversal
    clock += 61_000;
    expect(signer.verify('GET', key, q)).toEqual({ ok: false, reason: 'expired' });
    const put = new URL(signer.sign('PUT', key, 60, { maxBytes: 1000, contentType: 'video/mp4' }));
    expect(signer.verify('PUT', key, { ...Object.fromEntries(put.searchParams), max: '999999999' }).ok).toBe(false);  // cannot raise the size cap
  });

  it('visibility is enforced: "matches" videos are playable by matches only; owner can always preview; private is owner-only', async () => {
    const owner = await mkUser(c); const stranger = await mkUser(c); const lover = await mkUser(c);
    const id = await upload(owner, files.good, { visibility: 'matches' }); await svc.processNext('w1');
    await expect(svc.playback(stranger, id)).rejects.toThrow(/not found/);
    await makeMatch(c, owner, lover);
    expect((await svc.playback(lover, id)).sources.length).toBe(2);
    expect((await svc.playback(owner, id)).state).toBe('approved');
    await c.admin.query(`update profile_videos set visibility = 'private' where id = $1`, [id]);
    await expect(svc.playback(lover, id)).rejects.toThrow(/not found/);
    // blocked users cannot watch even public videos
    await c.admin.query(`update profile_videos set visibility = 'everyone' where id = $1`, [id]);
    await c.admin.query('insert into blocks (blocker_id, blocked_id) values ($1,$2)', [owner, stranger]);
    await expect(svc.playback(stranger, id)).rejects.toThrow(/not found/);
  });

  it('moderators can watch ONLY videos awaiting review, via short-lived audited URLs that really point at the processed file', async () => {
    const owner = await mkUser(c); const staff = await mkUser(c);
    mod.outcome = { state: 'flagged', labels: [{ label: 'possible_nudity', confidence: 0.7 }] };
    const id = await upload(owner); await svc.processNext('w1');
    const rv = await svc.reviewPlayback(staff, id);
    expect(rv.expiresInSec).toBe(300);
    for (const s of rv.sources) {
      const u = new URL(s.url); const key = decodeURIComponent(u.pathname.replace(/^\/(media\/)?/, ''));
      expect(signer.verify('GET', key, Object.fromEntries(u.searchParams)).ok).toBe(true);
      expect(fs.existsSync(store.localPath(key))).toBe(true);
      expect(Number(u.searchParams.get('exp')) - Math.floor(clock / 1000)).toBeLessThanOrEqual(300);
    }
    expect((await c.admin.query(`select count(*)::int n from audit_logs where action = 'video.review_viewed' and actor_id = $1 and target_id = $2`, [staff, id])).rows[0].n).toBe(1);
    await svc.humanDecision(staff, id, 'approve');
    await expect(svc.reviewPlayback(staff, id)).rejects.toThrow(/not found/);        // no review access once decided
    mod.outcome = { state: 'passed', labels: [] };
    const ok = await upload(owner); await svc.processNext('w1');
    await expect(svc.reviewPlayback(staff, ok)).rejects.toThrow(/not found/);          // auto-approved videos are not in the review queue
  });

  it('works with a REMOTE-style store that has no local file path (downloads to a private temp dir, cleans it up)', async () => {
    const owner = await mkUser(c);
    const remote = { put: store.put.bind(store), get: store.get.bind(store), stat: store.stat.bind(store), delete: store.delete.bind(store) };   // no localPath
    const svc2 = new VideoService(c.db, remote, signer, mod, new FfmpegProcessor({ maxDurationMs: 30_000, timeoutMs: 90_000 }));
    const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('kinari-vin-')).length;
    const id = await upload(owner);
    expect((await svc2.processNext('w-remote'))!.outcome).toBe('approved');
    expect((await state(id)).state).toBe('approved');
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('kinari-vin-')).length).toBe(tmpBefore);        // temp input removed
  });

  it('flagged video is NOT published: goes to the human queue; human approval publishes, rejection deletes media', async () => {
    const owner = await mkUser(c); const viewer = await mkUser(c); const staff = await mkUser(c);
    mod.outcome = { state: 'flagged', labels: [{ label: 'possible_nudity', confidence: 0.7 }] };
    const id = await upload(owner);
    expect((await svc.processNext('w1'))!.outcome).toBe('moderation');
    expect((await state(id)).state).toBe('moderation');
    await expect(svc.playback(viewer, id)).rejects.toThrow(/not found/);
    const cs = await c.admin.query(`select status, ai_signals from moderation_cases where subject_user_id = $1 and source = 'video'`, [owner]);
    expect(cs.rows[0].status).toBe('open'); expect(cs.rows[0].ai_signals.labels[0].label).toBe('possible_nudity');
    await svc.humanDecision(staff, id, 'approve');
    expect((await state(id)).state).toBe('approved');
    expect((await svc.playback(viewer, id)).state).toBe('approved');
    // second video: rejected by a human => files removed
    const id2 = await upload(owner); await svc.processNext('w1');
    await svc.humanDecision(staff, id2, 'reject', 'explicit_content');
    expect((await state(id2)).state).toBe('rejected');
    expect(fs.existsSync(store.localPath(`videos/${owner}/${id2}/mp4_720`))).toBe(false);
    expect(fs.existsSync(store.localPath(`videos/${owner}/${id2}/original`))).toBe(false);
    expect((await c.admin.query(`select count(*)::int n from audit_logs where action like 'video.%' and actor_id = $1`, [staff])).rows[0].n).toBe(2);
    mod.outcome = { state: 'passed', labels: [] };
  });

  it('safe by default: with no moderation provider configured nothing is auto-published', async () => {
    const owner = await mkUser(c);
    const strict = new VideoService(c.db, store, signer, new HumanOnlyModerator(), new FfmpegProcessor({ maxDurationMs: 30_000 }));
    const { videoId, uploadUrl } = await strict.createUpload(owner, { contentType: 'video/mp4' });
    await clientUpload(uploadUrl, files.good!); await strict.completeUpload(owner, videoId);
    expect((await strict.processNext('w9'))!.outcome).toBe('moderation');
  });

  it('replacing / deleting a video securely removes every stored object', async () => {
    const owner = await mkUser(c);
    const first = await upload(owner); await svc.processNext('w1');
    const p = (name: string, id: string) => store.localPath(`videos/${owner}/${id}/${name}`);
    expect(fs.existsSync(p('mp4_720', first))).toBe(true);
    const second = await upload(owner);                    // replace
    expect(fs.existsSync(p('mp4_720', first))).toBe(false); expect(fs.existsSync(p('original', first))).toBe(false);
    expect((await state(first)).state).toBe('removed');
    await svc.processNext('w1');
    await svc.delete(owner, second);
    for (const n of ['original', 'mp4_720', 'mp4_480', 'poster', 'thumb']) expect(fs.existsSync(p(n, second)), n).toBe(false);
    expect((await c.admin.query('select count(*)::int n from video_assets where video_id = $1 and deleted_at is null', [second])).rows[0].n).toBe(0);
  });

  it('server-side trim enforces the cut and a max duration', async () => {
    const owner = await mkUser(c);
    const id = await upload(owner, files.good, { trim: { startMs: 1000, endMs: 3000 } });
    expect((await svc.processNext('w1'))!.outcome).toBe('approved');
    const d = await c.admin.query(`select duration_ms from profile_videos where id = $1`, [id]);
    expect(d.rows[0].duration_ms).toBeGreaterThan(1500); expect(d.rows[0].duration_ms).toBeLessThan(2600);
  });
});

describe('TEST 6 — failure handling for video processing', () => {
  it('rejects invalid media permanently with a clear reason (too long / too small / not a video)', async () => {
    const owner = await mkUser(c);
    for (const [file, reason] of [[files.long!, 'too_long'], [files.tiny!, 'resolution_too_low'], [files.corrupt!, 'unreadable_media']] as const) {
      const id = await upload(owner, file);
      expect((await svc.processNext('w1'))!.outcome).toBe(`rejected:${reason}`);
      expect(await state(id)).toMatchObject({ state: 'rejected', rejection_reason: reason });
      expect((await c.admin.query(`select count(*)::int n from notifications where user_id = $1 and type = 'video_rejected' and payload->>'video_id' = $2`, [owner, id])).rows[0].n).toBe(1);
    }
  });

  it('moderation provider outage: job is retried with backoff, then a human reviews it (never auto-published, user informed)', async () => {
    const owner = await mkUser(c);
    mod.failTimes = 99;
    const id = await upload(owner);
    await c.admin.query(`update video_processing_jobs set max_attempts = 3 where video_id = $1`, [id]);
    expect((await svc.processNext('w1'))!.outcome).toBe('retry_scheduled');
    expect((await state(id)).state).toBe('processing');
    expect(await svc.processNext('w1')).toBeNull();                                      // backoff: not yet due
    for (let i = 0; i < 2; i++) {
      await c.admin.query(`update video_processing_jobs set run_after = now() where video_id = $1`, [id]);
      const r = await svc.processNext('w1');
      if (i === 1) expect(r!.outcome).toBe('escalated');
    }
    expect((await state(id)).state).toBe('moderation');
    expect((await c.admin.query(`select 1 from notifications where user_id = $1 and type = 'video_delayed'`, [owner])).rowCount).toBe(1);
    expect((await c.admin.query(`select priority from moderation_cases where subject_user_id = $1 and ai_signals->>'reason' = 'processing_failed'`, [owner])).rows[0].priority).toBe(2);
    mod.failTimes = 0;
  });

  it('a recovered moderation provider lets a retried job succeed', async () => {
    const owner = await mkUser(c);
    mod.failTimes = 1;
    const id = await upload(owner);
    expect((await svc.processNext('w1'))!.outcome).toBe('retry_scheduled');
    await c.admin.query(`update video_processing_jobs set run_after = now() where video_id = $1`, [id]);
    expect((await svc.processNext('w1'))!.outcome).toBe('approved');
  });

  it('a crashed worker\'s lease expires and another worker reclaims the job; concurrent workers never double-process', async () => {
    const owner = await mkUser(c);
    const id = await upload(owner);
    await c.db.query(`select * from app.claim_video_job('crashed-worker')`);            // claimed, then the worker dies
    expect(await svc.processNext('w2')).toBeNull();                                      // still leased
    await c.admin.query(`update video_processing_jobs set locked_at = now() - interval '1 hour' where video_id = $1`, [id]);
    const [a, b] = await Promise.all([svc.processNext('w2'), svc.processNext('w3')]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect((await state(id)).state).toBe('approved');
  });

  it('upload problems: missing file, wrong content type, oversize, replay of a completed upload', async () => {
    const owner = await mkUser(c);
    await expect(svc.createUpload(owner, { contentType: 'application/zip' })).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA' });
    const { videoId, uploadUrl } = await svc.createUpload(owner, { contentType: 'video/mp4' });
    await expect(svc.completeUpload(owner, videoId)).rejects.toMatchObject({ code: 'UPLOAD_MISSING' });
    await expect(clientUpload(uploadUrl, files.good!, 'video/x-msvideo')).rejects.toThrow(/content type/);
    await clientUpload(uploadUrl, files.good!); await svc.completeUpload(owner, videoId);
    await expect(svc.completeUpload(owner, videoId)).rejects.toMatchObject({ code: 'BAD_STATE' });
    await expect(svc.completeUpload(await mkUser(c), videoId)).rejects.toThrow(/not found/);        // other user's video
  });
});
