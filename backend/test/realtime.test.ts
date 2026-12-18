import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { buildContainer, type Container } from '../src/container.js';
import { ctx, makeMatch, mkUser, type Ctx } from './helpers.js';

const JWT = 'j'.repeat(40); let c: Ctx; let k: Container; let app: FastifyInstance; let port = 0;
const token = (sub: string) => new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(new TextEncoder().encode(JWT));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 4000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await sleep(20); } };

beforeAll(async () => {
  c = ctx();
  k = buildContainer(loadConfig({ NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL!, SUPABASE_JWT_SECRET: JWT, MEDIA_SIGNING_SECRET: 'm'.repeat(40), VERIFICATION_WEBHOOK_SECRET: 'h'.repeat(24),
    MEDIA_LOCAL_DIR: '/tmp/kinari-rt', AI_PROVIDERS: 'rules', RATE_LIMIT_PER_MINUTE: '100000', LOG_LEVEL: 'silent' } as any));
  app = await buildApp(k); await k.realtime.start();
  await app.listen({ port: 0, host: '127.0.0.1' }); port = (app.server.address() as AddressInfo).port;
});
afterAll(async () => { await k.realtime.stop(); await app.close(); await c.close(); });

/** Opens a real SSE stream and records everything received. */
async function openStream(userId: string) {
  const out = { chunks: [] as string[], status: 0, ended: false, req: null as http.ClientRequest | null };
  await new Promise<void>((resolve, reject) => {
    out.req = http.get({ host: '127.0.0.1', port, path: '/v1/events', headers: { Authorization: `Bearer ${tokens.get(userId)}` } }, (res) => {
      out.status = res.statusCode!; res.setEncoding('utf8'); res.on('data', (d) => out.chunks.push(d)); res.on('end', () => { out.ended = true; }); res.on('close', () => { out.ended = true; });
      resolve();
    }); out.req.on('error', reject);
  });
  return out;
}
const tokens = new Map<string, string>(); const await_ = (u: string) => tokens.get(u)!;
const post = async (user: string, path: string, body: unknown) => (await app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${tokens.get(user)}` }, payload: body as any }));
const text = (s: { chunks: string[] }) => s.chunks.join('');

describe('E — realtime messaging over Server-Sent Events', () => {
  it('delivers an id-only event to the recipient (and sender devices) and to NOBODY else', async () => {
    const a = await mkUser(c); const b = await mkUser(c); const outsider = await mkUser(c);
    for (const u of [a, b, outsider]) tokens.set(u, await token(u));
    const m = await makeMatch(c, a, b);
    const sa = await openStream(a); const sb = await openStream(b); const so = await openStream(outsider);
    expect([sa.status, sb.status, so.status]).toEqual([200, 200, 200]);
    await until(() => k.realtime.streamCount() >= 3);

    const secret = 'my phone number is 0612345678';
    const res = await post(a, `/v1/conversations/${m.conversation_id}/messages`, { body: secret, clientMsgId: randomUUID() });
    expect(res.statusCode).toBeLessThan(300);
    await until(() => text(sb).includes('event: message'));
    const ev = text(sb).split('\n\n').find((x) => x.startsWith('event: message'))!;
    const data = JSON.parse(ev.split('\n')[1]!.replace('data: ', ''));
    expect(data.conversationId).toBe(m.conversation_id); expect(data.senderId).toBe(a); expect(data.messageId).toBeTruthy();
    expect(text(sb)).not.toContain('0612345678');                      // message content NEVER travels over the event stream
    expect(text(sa)).toContain('event: message');                      // the sender's other devices refresh too
    await sleep(300); expect(text(so)).not.toContain('event:');        // a non-member receives nothing
    for (const s of [sa, sb, so]) s.req!.destroy();
  });

  it('match events reach exactly the two matched users', async () => {
    const a = await mkUser(c); const b = await mkUser(c); const x = await mkUser(c);
    for (const u of [a, b, x]) tokens.set(u, await token(u));
    const sa = await openStream(a); const sb = await openStream(b); const sx = await openStream(x);
    await until(() => k.realtime.streamCount(a) === 1 && k.realtime.streamCount(b) === 1 && k.realtime.streamCount(x) === 1);
    await makeMatch(c, a, b);
    await until(() => text(sa).includes('event: match') && text(sb).includes('event: match'));
    await sleep(200); expect(text(sx)).not.toContain('event: match');
    for (const s of [sa, sb, sx]) s.req!.destroy();
  });

  it('requires a valid session, and caps concurrent streams per user (oldest is closed)', async () => {
    const res = await new Promise<number>((resolve) => http.get({ host: '127.0.0.1', port, path: '/v1/events' }, (r) => { r.resume(); resolve(r.statusCode!); }));
    expect(res).toBe(401);
    const u = await mkUser(c); tokens.set(u, await token(u));
    const streams = []; for (let i = 0; i < 6; i++) streams.push(await openStream(u));
    await until(() => streams[0]!.ended);                                        // the 6th connection evicts the 1st
    expect(streams[1]!.ended).toBe(false); expect(k.realtime.streamCount(u)).toBe(5);
    for (const s of streams) s.req!.destroy();
    await until(() => k.realtime.streamCount(u) === 0);                          // closed sockets are cleaned up: no leak
  });

  it('survives the LISTEN connection being killed: it reconnects and keeps delivering', async () => {
    const a = await mkUser(c); const b = await mkUser(c); for (const u of [a, b]) tokens.set(u, await token(u));
    const m = await makeMatch(c, a, b); const sb = await openStream(b); await until(() => k.realtime.streamCount(b) === 1);
    const killed = await c.admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and query like 'listen kinari_events%'`);
    expect(killed.rowCount).toBeGreaterThanOrEqual(1);                           // we really did kill the listener
    await until(() => !k.realtime.connected, 3000).catch(() => {});             // may already have reconnected
    await until(() => k.realtime.connected, 8000);
    await post(a, `/v1/conversations/${m.conversation_id}/messages`, { body: 'after reconnect', clientMsgId: randomUUID() });
    await until(() => text(sb).includes('event: message'));
    sb.req!.destroy();
  });
});
