import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Db } from '../db.js';
import { AppError, forbidden, notFound } from '../errors.js';
import type { MediaSigner, ObjectStore } from '../media/storage.js';
import type { VideoModerator } from './moderation.js';
import { FfmpegProcessor, VideoRejected } from './processor.js';

const ALLOWED_TYPES = ['video/mp4', 'video/quicktime'];
export const MAX_UPLOAD_BYTES = 80 * 1024 * 1024;

/**
 * Profile video lifecycle (server-driven state machine):
 *   draft → uploaded → processing → (moderation) → approved | rejected → removed
 * A video becomes visible ONLY in `approved`, which requires a passed automated screen or an explicit
 * human approval. Clients cannot write `state` (column grants + RLS).
 */
export class VideoService {
  constructor(
    private db: Db, private store: ObjectStore, private signer: MediaSigner, private moderator: VideoModerator,
    private processor = new FfmpegProcessor({ maxDurationMs: 30_000 }),
  ) {}

  private async maxDurationMs() { return (await this.db.query(`select app.config_int('video_max_duration_ms', 30000) as v`)).rows[0].v as number; }

  /** Step 1: reserve a video row and hand the client a short-lived signed PUT URL (never a public URL). */
  async createUpload(userId: string, opts: { contentType: string; promptKey?: string; caption?: string; visibility?: 'private' | 'matches' | 'everyone' }) {
    if (!ALLOWED_TYPES.includes(opts.contentType)) throw new AppError(415, 'UNSUPPORTED_MEDIA', 'Upload an MP4 or MOV video');
    const id = randomUUID();
    await this.db.tx(async (c) => {
      // replacing: the previous live video is retired (and its objects deleted) in the same transaction
      const old = await c.query(`update profile_videos set state = 'removed', published_at = null where user_id = $1 and kind = 'intro' and state <> 'removed' returning id`, [userId]);
      for (const r of old.rows) await this.purgeObjects(c, r.id);
      await c.query(
        `insert into profile_videos (id, user_id, kind, prompt_key, caption, visibility) values ($1,$2,'intro',$3,$4,$5)`,
        [id, userId, opts.promptKey ?? null, opts.caption ?? null, opts.visibility ?? 'everyone']);
    });
    const key = this.originalKey(userId, id);
    return { videoId: id, uploadUrl: this.signer.sign('PUT', key, 15 * 60, { maxBytes: MAX_UPLOAD_BYTES, contentType: opts.contentType }), expiresInSec: 900 };
  }

  private originalKey(userId: string, videoId: string) { return `videos/${userId}/${videoId}/original`; }
  private renditionKey(userId: string, videoId: string, name: string) { return `videos/${userId}/${videoId}/${name}`; }

  /** Step 2: client says the upload finished; we verify the object really exists, then queue processing. */
  async completeUpload(userId: string, videoId: string, trim?: { startMs: number; endMs: number }) {
    const v = await this.db.query(`select state from profile_videos where id = $1 and user_id = $2`, [videoId, userId]);
    if (!v.rowCount) throw notFound('video');
    if (v.rows[0].state !== 'draft') throw new AppError(409, 'BAD_STATE', 'Video was already submitted');
    const stat = await this.store.stat(this.originalKey(userId, videoId));
    if (!stat) throw new AppError(409, 'UPLOAD_MISSING', 'The video file has not been uploaded yet');
    if (stat.bytes > MAX_UPLOAD_BYTES) throw new AppError(413, 'TOO_LARGE', 'Video is too large');
    await this.db.tx(async (c) => {
      await c.query(`update profile_videos set state = 'processing' where id = $1`, [videoId]);
      await c.query(`insert into video_assets (video_id, owner_id, rendition, storage_path, bytes) values ($1,$2,'original',$3,$4)`,
        [videoId, userId, this.originalKey(userId, videoId), stat.bytes]);
      await c.query(`insert into video_processing_jobs (video_id) values ($1)`, [videoId]);
      if (trim) await c.query(`update video_processing_jobs set last_error = $2 where video_id = $1`, [videoId, `trim:${trim.startMs}-${trim.endMs}`]);
    });
    return { state: 'processing' as const };
  }

  /** Worker loop body. Returns the processed video id, or null if the queue is empty. Safe to run concurrently. */
  async processNext(workerId: string): Promise<{ videoId: string; outcome: string } | null> {
    const claimed = await this.db.query(`select * from app.claim_video_job($1)`, [workerId]);
    if (!claimed.rowCount) return null;
    const job = claimed.rows[0];
    const vid = await this.db.query(`select id, user_id from profile_videos where id = $1`, [job.video_id]);
    if (!vid.rowCount || (await this.db.query(`select 1 from profile_videos where id = $1 and state = 'removed'`, [job.video_id])).rowCount) {
      await this.db.query(`update video_processing_jobs set state = 'succeeded' where id = $1`, [job.id]);   // user deleted meanwhile
      return { videoId: job.video_id, outcome: 'cancelled' };
    }
    const userId: string = vid.rows[0].user_id;
    const trimMatch = /^trim:(\d+)-(\d+)$/.exec(job.last_error ?? '');
    const trim = trimMatch ? { startMs: Number(trimMatch[1]), endMs: Number(trimMatch[2]) } : undefined;
    let out: Awaited<ReturnType<FfmpegProcessor['process']>> | null = null;
    let tmpIn: string | null = null;
    try {
      const key = this.originalKey(userId, job.video_id);
      let src = this.store.localPath?.(key);
      if (!src) {                                                    // remote store (e.g. Supabase Storage): ffmpeg needs a file, so download to a private temp dir
        tmpIn = await fs.mkdtemp(path.join(os.tmpdir(), 'kinari-vin-'));
        src = path.join(tmpIn, 'original');
        await fs.writeFile(src, await this.store.get(key), { mode: 0o600 });
      }
      out = await this.processor.process(src, trim);

      for (const r of out.renditions) {
        await this.store.put(this.renditionKey(userId, job.video_id, r.name), await fs.readFile(r.file));
      }
      const screen = await this.moderator.screen(out.frames);          // throws on provider outage → retry below
      await this.db.tx(async (c) => {
        for (const r of out!.renditions) {
          await c.query(
            `insert into video_assets (video_id, owner_id, rendition, storage_path, bytes, width, height, duration_ms, codec) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             on conflict (video_id, rendition) do update set storage_path = excluded.storage_path, bytes = excluded.bytes, deleted_at = null`,
            [job.video_id, userId, r.name, this.renditionKey(userId, job.video_id, r.name), r.bytes, r.width ?? null, r.height ?? null, r.durationMs ?? null, r.codec ?? null]);
        }
        const hdur = out!.renditions[0]!.durationMs ?? out!.probe.durationMs;
        await c.query(`insert into video_moderation_results (video_id, provider, state, labels, human_review_required) values ($1,$2,$3,$4,$5)`,
          [job.video_id, this.moderator.name, screen.state, JSON.stringify(screen.labels), screen.state !== 'passed']);
        if (screen.state === 'passed') {
          await c.query(`update profile_videos set state = 'approved', published_at = now(), duration_ms = $2, poster_path = $3 where id = $1`,
            [job.video_id, hdur, this.renditionKey(userId, job.video_id, 'poster')]);
        } else {
          await c.query(`update profile_videos set state = 'moderation', duration_ms = $2, poster_path = $3 where id = $1`,
            [job.video_id, hdur, this.renditionKey(userId, job.video_id, 'poster')]);
          await c.query(`insert into moderation_cases (subject_user_id, source, priority, ai_signals) values ($1,'video',3,$2)`, [userId, JSON.stringify({ video_id: job.video_id, labels: screen.labels })]);
        }
        await c.query(`update video_processing_jobs set state = 'succeeded', locked_by = null, locked_at = null, last_error = null, updated_at = now() where id = $1`, [job.id]);
        await c.query(`insert into notifications (user_id, type, payload) values ($1,$2,$3)`,
          [userId, screen.state === 'passed' ? 'video_approved' : 'video_in_review', JSON.stringify({ video_id: job.video_id })]);
      });
      return { videoId: job.video_id, outcome: screen.state === 'passed' ? 'approved' : 'moderation' };
    } catch (e) {
      const permanent = e instanceof VideoRejected;
      if (permanent) {
        await this.db.tx(async (c) => {
          await c.query(`update profile_videos set state = 'rejected', rejection_reason = $2 where id = $1`, [job.video_id, (e as VideoRejected).reason]);
          await c.query(`update video_processing_jobs set state = 'dead', last_error = $2, locked_by = null where id = $1`, [job.id, (e as VideoRejected).reason]);
          await c.query(`insert into notifications (user_id, type, payload) values ($1,'video_rejected',$2)`, [userId, JSON.stringify({ video_id: job.video_id, reason: (e as VideoRejected).reason })]);
          await this.purgeObjects(c, job.video_id, true);
        });
        return { videoId: job.video_id, outcome: `rejected:${(e as VideoRejected).reason}` };
      }
      // transient (ffmpeg crash, moderation provider outage, storage error): retry with exponential backoff
      await this.db.query(`select app.fail_video_job($1,$2)`, [job.id, String((e as Error).message)]);
      const j = await this.db.query(`select state from video_processing_jobs where id = $1`, [job.id]);
      if (j.rows[0].state === 'dead') {
        // exhausted retries: never auto-publish; hand to a human and tell the user plainly
        await this.db.tx(async (c) => {
          await c.query(`update profile_videos set state = 'moderation' where id = $1`, [job.video_id]);
          await c.query(`insert into moderation_cases (subject_user_id, source, priority, ai_signals) values ($1,'video',2,$2)`, [userId, JSON.stringify({ video_id: job.video_id, reason: 'processing_failed' })]);
          await c.query(`insert into notifications (user_id, type, payload) values ($1,'video_delayed',$2)`, [userId, JSON.stringify({ video_id: job.video_id })]);
        });
        return { videoId: job.video_id, outcome: 'escalated' };
      }
      return { videoId: job.video_id, outcome: 'retry_scheduled' };
    } finally {
      if (out) await fs.rm(out.dir, { recursive: true, force: true });
      if (tmpIn) await fs.rm(tmpIn, { recursive: true, force: true });
    }
  }

  /** Human moderator decision for flagged videos. */
  async humanDecision(staffId: string, videoId: string, decision: 'approve' | 'reject', reason?: string) {
    await this.db.tx(async (c) => {
      const v = await c.query(`select user_id, state from profile_videos where id = $1 for update`, [videoId]);
      if (!v.rowCount) throw notFound('video');
      if (v.rows[0].state !== 'moderation') throw new AppError(409, 'BAD_STATE', 'Video is not awaiting review');
      await c.query(`update video_moderation_results set reviewed_by = $2, reviewed_at = now(), human_decision = $3 where id = (select id from video_moderation_results where video_id = $1 order by created_at desc limit 1)`, [videoId, staffId, decision]);
      if (decision === 'approve') await c.query(`update profile_videos set state = 'approved', published_at = now() where id = $1`, [videoId]);
      else { await c.query(`update profile_videos set state = 'rejected', rejection_reason = $2 where id = $1`, [videoId, reason ?? 'policy_violation']); await this.purgeObjects(c, videoId); }
      await c.query(`update moderation_cases set status = 'resolved', decided_by = $2, decided_at = now(), decision = $3 where ai_signals->>'video_id' = $1 and status <> 'resolved'`,
        [videoId, staffId, decision === 'approve' ? 'no_action' : 'content_removed']);
      await c.query(`select app.write_audit($1,'moderator',$2,'video',$3,$4)`, [staffId, `video.${decision}`, videoId, JSON.stringify({ reason: reason ?? null })]);
      await c.query(`insert into notifications (user_id, type, payload) values ($1,$2,$3)`, [v.rows[0].user_id, decision === 'approve' ? 'video_approved' : 'video_rejected', JSON.stringify({ video_id: videoId })]);
    });
  }

  /** Playback authorisation + short-lived signed URLs (never permanent public URLs). */
  async playback(viewerId: string, videoId: string, opts: { network?: 'wifi' | 'cellular' | 'low' } = {}) {
    const r = await this.db.query(`select user_id, state, visibility, caption, duration_ms from profile_videos where id = $1`, [videoId]);
    if (!r.rowCount) throw notFound('video');
    const v = r.rows[0];
    const owner = v.user_id === viewerId;
    if (!owner) {
      if (v.state !== 'approved') throw notFound('video');           // unpublished media does not exist for others
      const visible = await this.db.query(`select app.get_profile_card($1,$2) is not null as ok`, [viewerId, v.user_id]);
      if (!visible.rows[0].ok) throw notFound('video');
      if (v.visibility === 'private') throw notFound('video');
      if (v.visibility === 'matches') {
        const m = await this.db.query(`select 1 from matches where user_a = least($1::uuid,$2::uuid) and user_b = greatest($1::uuid,$2::uuid) and unmatched_at is null`, [viewerId, v.user_id]);
        if (!m.rowCount) throw notFound('video');
      }
    } else if (v.state === 'removed') throw notFound('video');
    const sign = (name: string) => this.signer.sign('GET', this.renditionKey(v.user_id, videoId, name), 10 * 60);
    const preferLow = opts.network === 'cellular' || opts.network === 'low';
    return {
      state: v.state, caption: v.caption, durationMs: v.duration_ms,
      sources: [{ quality: '720p', url: sign('mp4_720'), preferred: !preferLow }, { quality: '480p', url: sign('mp4_480'), preferred: preferLow }],
      posterUrl: sign('poster'), thumbUrl: sign('thumb'),
      autoplay: { muted: true, soundRequiresTap: true },        // sound is never auto-enabled
      expiresInSec: 600,
    };
  }

  /** Moderator review playback: ONLY for videos awaiting human review; 5-minute signed URLs; every view is audited. */
  async reviewPlayback(staffId: string, videoId: string) {
    const r = await this.db.query(`select user_id, state, caption, duration_ms from profile_videos where id = $1`, [videoId]);
    if (!r.rowCount || r.rows[0].state !== 'moderation') throw notFound('video');
    const v = r.rows[0];
    await this.db.query(`select app.write_audit($1,'moderator','video.review_viewed','video',$2,'{}'::jsonb)`, [staffId, videoId]);
    const sign = (name: string) => this.signer.sign('GET', this.renditionKey(v.user_id, videoId, name), 5 * 60);
    return { caption: v.caption, durationMs: v.duration_ms, sources: [{ quality: '480p', url: sign('mp4_480') }, { quality: '720p', url: sign('mp4_720') }], posterUrl: sign('poster'), expiresInSec: 300 };
  }

  async recordView(viewerId: string, videoId: string, event: 'play' | 'pause' | 'complete' | 'unmute' | 'error', watchMs?: number, network?: string) {
    // analytics only for opted-in viewers; no content is stored, only the event
    const ok = await this.db.query(`select analytics_opt_in from privacy_settings where user_id = $1`, [viewerId]);
    if (!ok.rows[0]?.analytics_opt_in) return;
    await this.db.query(`insert into video_view_events (video_id, viewer_id, event, watch_ms, network) values ($1,$2,$3,$4,$5)`, [videoId, viewerId, event, watchMs ?? null, network ?? null]);
  }

  async delete(userId: string, videoId: string) {
    await this.db.tx(async (c) => {
      const r = await c.query(`update profile_videos set state = 'removed', published_at = null where id = $1 and user_id = $2 and state <> 'removed' returning id`, [videoId, userId]);
      if (!r.rowCount) throw notFound('video');
      await this.purgeObjects(c, videoId);
    });
  }

  /** Secure deletion: remove every stored object, then tombstone asset rows. */
  private async purgeObjects(c: { query: Db['query'] }, videoId: string, keepRows = false) {
    const assets = await c.query(`select storage_path from video_assets where video_id = $1 and deleted_at is null`, [videoId]);
    for (const a of assets.rows) await this.store.delete(a.storage_path);
    await c.query(`update video_assets set deleted_at = now() where video_id = $1`, [videoId]);
    if (!keepRows) await c.query(`update profile_videos set poster_path = null where id = $1`, [videoId]);
  }

  assertOwnerOrStaff(userId: string, ownerId: string) { if (userId !== ownerId) throw forbidden(); }
}
