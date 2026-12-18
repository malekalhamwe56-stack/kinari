import { hostname } from 'node:os';
import { loadConfig } from '../config.js';
import { buildContainer } from '../container.js';
import { ApnsSender } from '../push/apns.js';
import { deliverPendingPushes } from '../push/worker.js';
import { sleep } from '../util.js';

/**
 * Background worker: video processing, push delivery, missed-call expiry and the daily retention purge.
 * Safe to run several replicas: every job uses SKIP LOCKED / idempotent SQL.
 */
const cfg = loadConfig();
const k = buildContainer(cfg);
const workerId = `${hostname()}-${process.pid}`;
const apns = new ApnsSender(cfg);
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { stopping = true; });

async function recorded<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const run = (await k.db.query(`insert into job_runs (job_name, state) values ($1,'running') returning id`, [name])).rows[0].id;
  try {
    const out = await fn();
    await k.db.query(`update job_runs set state = 'succeeded', finished_at = now(), detail = $2 where id = $1`, [run, JSON.stringify(out ?? {})]);
    return out;
  } catch (e: any) {
    await k.db.query(`update job_runs set state = 'failed', finished_at = now(), detail = $2 where id = $1`, [run, JSON.stringify({ error: String(e?.message ?? e).slice(0, 300) })]);
    return undefined;
  }
}

let lastPurge = 0;
while (!stopping) {
  try {
    // video: drain a few jobs per tick
    for (let i = 0; i < 3 && !stopping; i++) { const r = await k.video.processNext(workerId); if (!r) break; }
    if (apns.isConfigured()) await deliverPendingPushes(k.db, apns);
    await k.calls.expireRinging();
    if (Date.now() - lastPurge > 24 * 3600_000) { lastPurge = Date.now(); await recorded('purge_expired_data', async () => (await k.db.query(`select app.purge_expired_data() as r`)).rows[0].r); }
  } catch (e) { console.error('worker tick failed', (e as Error).message); }
  await sleep(2000);
}
await k.db.close();
