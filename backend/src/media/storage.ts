import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeEqual } from '../util.js';

/** Private object storage. Objects are NEVER publicly addressable: access is by short-lived signed URL only. */
export interface ObjectStore {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  stat(key: string): Promise<{ bytes: number } | null>;
  delete(key: string): Promise<void>;
  /** Local filesystem path if the backend has one (used by ffmpeg); remote stores download to a temp file instead. */
  localPath?(key: string): string;
}

const safeKey = (key: string) => {
  if (!/^[a-zA-Z0-9/_.-]+$/.test(key) || key.includes('..') || key.startsWith('/')) throw new Error('invalid object key');
  return key;
};

export class LocalObjectStore implements ObjectStore {
  constructor(private root: string) {}
  localPath(key: string) { return path.join(this.root, safeKey(key)); }
  async put(key: string, data: Buffer) { const p = this.localPath(key); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, data); }
  async get(key: string) { return fs.readFile(this.localPath(key)); }
  async stat(key: string) { try { return { bytes: (await fs.stat(this.localPath(key))).size }; } catch { return null; } }
  async delete(key: string) { await fs.rm(this.localPath(key), { force: true }); }
}

export type SignedAction = 'GET' | 'PUT';

/**
 * Expiring signed URLs. The signature binds method + key + expiry (+ max size / content type for uploads),
 * so a URL for one object/action cannot be reused for another. Compare Supabase Storage / S3 presigning.
 */
export class MediaSigner {
  constructor(private secret: string, private baseUrl: string, private now: () => number = Date.now) {}

  private sig(method: SignedAction, key: string, exp: number, extra: string) {
    return createHmac('sha256', this.secret).update([method, key, exp, extra].join('\n')).digest('base64url');
  }

  sign(method: SignedAction, key: string, ttlSec: number, opts: { maxBytes?: number; contentType?: string } = {}): string {
    safeKey(key);
    const exp = Math.floor(this.now() / 1000) + ttlSec;
    const extra = `${opts.maxBytes ?? ''}|${opts.contentType ?? ''}`;
    const q = new URLSearchParams({ exp: String(exp), sig: this.sig(method, key, exp, extra) });
    if (opts.maxBytes) q.set('max', String(opts.maxBytes));
    if (opts.contentType) q.set('ct', opts.contentType);
    return `${this.baseUrl}/${key}?${q.toString()}`;
  }

  verify(method: SignedAction, key: string, query: Record<string, string | undefined>):
    { ok: true; maxBytes?: number; contentType?: string } | { ok: false; reason: 'expired' | 'invalid' } {
    const exp = Number(query.exp); const sig = query.sig;
    if (!sig || !Number.isFinite(exp)) return { ok: false, reason: 'invalid' };
    const extra = `${query.max ?? ''}|${query.ct ?? ''}`;
    let expected: string;
    try { safeKey(key); expected = this.sig(method, key, exp, extra); } catch { return { ok: false, reason: 'invalid' }; }
    if (!safeEqual(sig, expected)) return { ok: false, reason: 'invalid' };
    if (exp < this.now() / 1000) return { ok: false, reason: 'expired' };
    return { ok: true, maxBytes: query.max ? Number(query.max) : undefined, contentType: query.ct };
  }
}
