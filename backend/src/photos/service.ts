import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Db } from '../db.js';
import { AppError, notFound } from '../errors.js';
import type { MediaSigner, ObjectStore } from '../media/storage.js';
import { sha256 } from '../util.js';

const run = promisify(execFile);
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp'];            // the app converts HEIC to JPEG before upload
const MAX_BYTES = 12 * 1024 * 1024;

/** Average-hash (64-bit) of an image via ffmpeg: used to spot the same picture on several accounts. */
export async function averageHash(file: string, ffmpeg = 'ffmpeg'): Promise<bigint> {
  const { stdout } = await run(ffmpeg, ['-v', 'error', '-i', file, '-vf', 'scale=8:8:flags=area,format=gray', '-frames:v', '1', '-f', 'rawvideo', '-'],
    { encoding: 'buffer', maxBuffer: 1 << 20, timeout: 20_000 }) as unknown as { stdout: Buffer };
  if (stdout.length !== 64) throw new Error('unexpected hash input');
  const mean = stdout.reduce((a, b) => a + b, 0) / 64;
  let bits = 0n;
  for (const px of stdout) bits = (bits << 1n) | (px >= mean ? 1n : 0n);
  return BigInt.asIntN(64, bits);
}

/**
 * Profile photos. Every upload is re-encoded server-side to a sanitised JPEG (max 2048 px, ALL metadata including GPS removed),
 * hashed for duplicate / stolen-image detection, and enters a moderation queue. Nothing is shown to other users until a human
 * (or, only if an operator enables `photo_auto_approve` after wiring a classifier, the system) approves it.
 */
export class PhotoService {
  constructor(private db: Db, private store: ObjectStore, private signer: MediaSigner, private ffmpeg = 'ffmpeg') {}

  private key(userId: string, photoId: string) { return `photos/${userId}/${photoId}.jpg`; }
  private rawKey(userId: string, photoId: string) { return `photos-raw/${userId}/${photoId}`; }

  async createUpload(userId: string, opts: { position: number; contentType: string }) {
    if (!ALLOWED.includes(opts.contentType)) throw new AppError(415, 'UNSUPPORTED_MEDIA', 'Upload a JPEG, PNG or WebP image');
    const max = (await this.db.query(`select app.config_int('profile_max_photos', 9) as n`)).rows[0].n as number;
    if (opts.position < 0 || opts.position >= max) throw new AppError(400, 'BAD_POSITION', 'Invalid photo position');
    const id = randomUUID();
    // placeholder row (pending) reserves the slot; replacing an existing position removes the old photo + object
    await this.db.tx(async (c) => {
      const old = await c.query(`delete from profile_photos where user_id = $1 and position = $2 returning id`, [userId, opts.position]);
      for (const r of old.rows) await this.store.delete(this.key(userId, r.id));
      await c.query(`insert into profile_photos (id, user_id, storage_path, position, moderation_state) values ($1,$2,$3,$4,'pending')`, [id, userId, this.key(userId, id), opts.position]);
    });
    return { photoId: id, uploadUrl: this.signer.sign('PUT', this.rawKey(userId, id), 15 * 60, { maxBytes: MAX_BYTES, contentType: opts.contentType }), expiresInSec: 900 };
  }

  async complete(userId: string, photoId: string) {
    const row = (await this.db.query(`select id from profile_photos where id = $1 and user_id = $2`, [photoId, userId])).rows[0];
    if (!row) throw notFound('photo');
    const rawKey = this.rawKey(userId, photoId);
    if (!(await this.store.stat(rawKey))) throw new AppError(409, 'UPLOAD_MISSING', 'The photo has not been uploaded yet');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kinari-photo-'));
    try {
      const inFile = path.join(dir, 'in'); const outFile = path.join(dir, 'out.jpg');
      await fs.writeFile(inFile, await this.store.get(rawKey));
      try {
        await run(this.ffmpeg, ['-v', 'error', '-y', '-i', inFile, '-map_metadata', '-1', '-frames:v', '1', '-vf', "scale='min(2048,iw)':-2", '-q:v', '3', outFile], { timeout: 30_000 });
      } catch { await this.discard(userId, photoId); throw new AppError(422, 'INVALID_IMAGE', 'That file is not a valid image'); }
      const clean = await fs.readFile(outFile);
      const probe = JSON.parse((await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', outFile])).stdout);
      const { width, height } = probe.streams[0] as { width: number; height: number };
      if (width < 200 || height < 200) { await this.discard(userId, photoId); throw new AppError(422, 'IMAGE_TOO_SMALL', 'Photo is too small (min 200 px)'); }
      const phash = await averageHash(outFile, this.ffmpeg);
      await this.store.put(this.key(userId, photoId), clean);
      await this.store.delete(rawKey);                                             // the unsanitised original is never kept

      const dup = await this.db.query(`select user_id from app.find_similar_photos($1::bigint, 6, $2) limit 5`, [phash.toString(), userId]);
      let state: 'pending' | 'approved' = 'pending';
      if (dup.rowCount) {
        await this.db.query(`insert into account_risk_signals (user_id, signal, score, detail) values ($1,'reused_photo',50,$2)`, [userId, JSON.stringify({ photo_id: photoId, matches: dup.rowCount })]);
        await this.db.query(`insert into moderation_cases (subject_user_id, source, priority, ai_signals) values ($1,'photo',3,$2)`, [userId, JSON.stringify({ reason: 'near_duplicate_of_other_account', assistive_only: true })]);
      } else {
        const auto = (await this.db.query(`select coalesce((select value::text = 'true' from system_config where key = 'photo_auto_approve'), false) as on`)).rows[0].on as boolean;
        if (auto) state = 'approved';
      }
      await this.db.query(`update profile_photos set width = $2, height = $3, bytes = $4, sha256 = $5, phash = $6::bigint, moderation_state = $7 where id = $1`,
        [photoId, width, height, clean.length, sha256(clean), phash.toString(), state]);
      return { photoId, moderationState: state, duplicateSuspected: !!dup.rowCount };
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }

  private async discard(userId: string, photoId: string) {
    await this.db.query(`delete from profile_photos where id = $1 and user_id = $2`, [photoId, userId]);
    await this.store.delete(this.rawKey(userId, photoId));
  }

  async remove(userId: string, photoId: string) {
    const r = await this.db.query(`delete from profile_photos where id = $1 and user_id = $2 returning id`, [photoId, userId]);
    if (!r.rowCount) throw notFound('photo');
    await this.store.delete(this.key(userId, photoId));
  }

  async pending(limit = 50) {
    const r = await this.db.query(`select id, user_id, position, created_at from profile_photos where moderation_state = 'pending' and sha256 is not null order by created_at limit $1`, [limit]);
    return r.rows.map((x) => ({ id: x.id, userId: x.user_id, position: x.position, createdAt: x.created_at, url: this.signer.sign('GET', this.key(x.user_id, x.id), 600) }));
  }

  async decide(staffId: string, photoId: string, decision: 'approve' | 'reject', reason?: string) {
    const r = await this.db.query(`update profile_photos set moderation_state = $2 where id = $1 and sha256 is not null returning user_id`, [photoId, decision === 'approve' ? 'approved' : 'rejected']);
    if (!r.rowCount) throw notFound('photo');
    if (decision === 'reject') await this.store.delete(this.key(r.rows[0].user_id, photoId));
    await this.db.query(`select app.write_audit($1,'staff','photo_decided','photo',$2,$3)`, [staffId, photoId, JSON.stringify({ decision, reason: reason ?? null })]);
  }
}
