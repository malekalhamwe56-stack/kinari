import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { SupabaseObjectStore } from '../src/media/supabase-store.js';

/** A tiny in-memory stand-in for the Supabase Storage REST API. It checks the request SHAPE only; it is not Supabase. */
let server: http.Server; let base = ''; const objects = new Map<string, Buffer>(); const seen: Array<{ method: string; url: string; auth?: string; apikey?: string; upsert?: string }> = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, apikey: req.headers.apikey as string, upsert: req.headers['x-upsert'] as string });
      if (req.headers.authorization !== 'Bearer svc-key') { res.statusCode = 401; return res.end('{}'); }
      const m = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(req.url!); if (!m) { res.statusCode = 404; return res.end(); }
      const k = `${m[1]}/${decodeURIComponent(m[2]!)}`;
      if (req.method === 'POST') { if (objects.has(k) && req.headers['x-upsert'] !== 'true') { res.statusCode = 409; return res.end(); } objects.set(k, Buffer.concat(chunks)); res.statusCode = 200; return res.end('{}'); }
      if (req.method === 'GET' || req.method === 'HEAD') { const o = objects.get(k); if (!o) { res.statusCode = 400; return res.end('{"error":"not_found"}'); } res.setHeader('Content-Length', o.length); res.statusCode = 200; return res.end(req.method === 'GET' ? o : undefined); }
      if (req.method === 'DELETE') { objects.delete(k); res.statusCode = 200; return res.end('{}'); }
      res.statusCode = 405; res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

describe('SupabaseObjectStore (request shape against a local mock; NOT verified against real Supabase)', () => {
  it('puts (upsert), gets, stats, deletes with the service key in a private bucket', async () => {
    const s = new SupabaseObjectStore(base, 'svc-key', 'kinari-private');
    const data = Buffer.from([1, 2, 3, 4, 5]);
    await s.put('photos/u1/p1', data); await s.put('photos/u1/p1', Buffer.from([9, 9]));         // overwrite must succeed
    expect([...(await s.get('photos/u1/p1'))]).toEqual([9, 9]);
    expect(await s.stat('photos/u1/p1')).toEqual({ bytes: 2 });
    expect(await s.stat('photos/u1/missing')).toBeNull();
    await s.delete('photos/u1/p1'); await s.delete('photos/u1/p1');                              // idempotent
    expect(await s.stat('photos/u1/p1')).toBeNull();
    const put = seen.find((r) => r.method === 'POST')!;
    expect(put.url).toBe('/storage/v1/object/kinari-private/photos/u1/p1'); expect(put.auth).toBe('Bearer svc-key'); expect(put.apikey).toBe('svc-key'); expect(put.upsert).toBe('true');
  });

  it('rejects traversal / odd keys before any request is made and never leaks keys or bodies in errors', async () => {
    const s = new SupabaseObjectStore(base, 'svc-key', 'b'); const before = seen.length;
    for (const k of ['../etc/passwd', '/abs', 'a b', 'a//..//b', 'x?y']) await expect(s.get(k)).rejects.toThrow(/invalid object key/);
    expect(seen.length).toBe(before);
    const bad = new SupabaseObjectStore(base, 'WRONG-secret-key', 'b');
    const err = await bad.get('photos/u/x').catch((e) => e as Error);
    expect(String(err.message)).toBe('storage get failed with HTTP 401'); expect(String(err.message)).not.toMatch(/WRONG|photos/);
  });

  it('config: the supabase backend needs its credentials; the local backend is refused in production', () => {
    const env = { DATABASE_URL: 'x', SUPABASE_JWT_SECRET: 'j'.repeat(40), MEDIA_SIGNING_SECRET: 'm'.repeat(40), VERIFICATION_WEBHOOK_SECRET: 'h'.repeat(24) };
    expect(() => loadConfig({ ...env, MEDIA_BACKEND: 'supabase' } as any)).toThrow(/SUPABASE_URL/);
    expect(loadConfig({ ...env, MEDIA_BACKEND: 'supabase', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' } as any).MEDIA_BACKEND).toBe('supabase');
    expect(() => loadConfig({ ...env, NODE_ENV: 'production', VERIFICATION_PROVIDER: 'acme' } as any)).toThrow(/MEDIA_BACKEND=local/);
  });
});
