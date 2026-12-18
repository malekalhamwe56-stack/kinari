import type { ObjectStore } from './storage.js';

const enc = (key: string) => key.split('/').map(encodeURIComponent).join('/');
const safeKey = (key: string) => {
  if (!/^[a-zA-Z0-9/_.-]+$/.test(key) || key.includes('..') || key.startsWith('/')) throw new Error('invalid object key');
  return key;
};

/**
 * Supabase Storage (private bucket) through its REST API, authenticated with the SERVICE-ROLE key (server side only).
 * Objects are never public: clients only ever get short-lived URLs from OUR API (`MediaSigner`), which streams from here.
 *
 * UNVERIFIED against a real Supabase project: the request shapes follow Supabase's documented Storage API and are tested
 * against a local mock server only (test/supabase-store.test.ts). Run a smoke test against a staging project before launch.
 */
export class SupabaseObjectStore implements ObjectStore {
  private base: string;
  constructor(supabaseUrl: string, private serviceKey: string, private bucket: string, private fetchImpl: typeof fetch = fetch, private timeoutMs = 30_000) {
    this.base = `${supabaseUrl.replace(/\/$/, '')}/storage/v1/object/${encodeURIComponent(bucket)}`;
  }
  private headers(extra: Record<string, string> = {}) { return { Authorization: `Bearer ${this.serviceKey}`, apikey: this.serviceKey, ...extra }; }
  private async call(method: string, key: string, init: { body?: Buffer; headers?: Record<string, string> } = {}) {
    const res = await this.fetchImpl(`${this.base}/${enc(safeKey(key))}`, {
      method, headers: this.headers(init.headers), body: init.body ? new Uint8Array(init.body) : undefined, signal: AbortSignal.timeout(this.timeoutMs),
    });
    return res;
  }
  private async fail(op: string, res: Response): Promise<never> {
    // never include the response body or key in thrown errors: they can reach logs
    throw new Error(`storage ${op} failed with HTTP ${res.status}`);
  }

  async put(key: string, data: Buffer) {
    const res = await this.call('POST', key, { body: data, headers: { 'Content-Type': 'application/octet-stream', 'x-upsert': 'true', 'Cache-Control': 'private, max-age=0, no-store' } });
    if (!res.ok) await this.fail('put', res);
  }
  async get(key: string) {
    const res = await this.call('GET', key);
    if (!res.ok) await this.fail('get', res);
    return Buffer.from(await res.arrayBuffer());
  }
  async stat(key: string) {
    const res = await this.call('HEAD', key);
    if (res.status === 404 || res.status === 400) return null;            // Supabase answers 400 or 404 for a missing object depending on version
    if (!res.ok) await this.fail('stat', res);
    const len = Number(res.headers.get('content-length'));
    return { bytes: Number.isFinite(len) ? len : 0 };
  }
  async delete(key: string) {
    const res = await this.call('DELETE', key);
    if (res.ok || res.status === 404 || res.status === 400) return;          // deleting something already gone is success
    await this.fail('delete', res);
  }
}
