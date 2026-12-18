import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ctx, giveTier, makeMatch, mkUser, type Ctx } from './helpers.js';

let c: Ctx;
beforeAll(() => { c = ctx(); });
afterAll(async () => { await c.close(); });

const swipe = (from: string, to: string, action: 'like' | 'pass' | 'super_like') =>
  c.db.query(`select * from app.record_swipe($1,$2,$3)`, [from, to, action]);

describe('swiping and transactional match creation', () => {
  it('creates exactly one match + conversation when likes are mutual', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    const first = await swipe(a, b, 'like');
    expect(first.rows[0].matched).toBe(false);
    const second = await swipe(b, a, 'like');
    expect(second.rows[0].matched).toBe(true);
    const again = await swipe(b, a, 'like');                  // idempotent
    expect(again.rows[0].match_id).toBe(second.rows[0].match_id);
    const ms = await c.admin.query('select * from matches where $1 in (user_a,user_b)', [a]);
    expect(ms.rowCount).toBe(1);
    const mem = await c.admin.query('select user_id from conversation_members where conversation_id = $1', [second.rows[0].conversation_id]);
    expect(mem.rows.map((r) => r.user_id).sort()).toEqual([a, b].sort());
  });

  it('concurrent mutual likes still yield a single match (no duplicates, no deadlock)', async () => {
    const pairs = await Promise.all(Array.from({ length: 8 }, async () => [await mkUser(c), await mkUser(c)] as const));
    await Promise.all(pairs.flatMap(([a, b]) => [swipe(a, b, 'like'), swipe(b, a, 'like')]));
    for (const [a, b] of pairs) {
      const m = await c.admin.query('select count(*)::int n from matches where user_a = least($1::uuid,$2::uuid) and user_b = greatest($1::uuid,$2::uuid)', [a, b]);
      expect(m.rows[0].n).toBe(1);
    }
  });

  it('a pass never matches, and cannot be re-swiped; rewind needs Premium', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    await swipe(a, b, 'pass');
    await expect(swipe(a, b, 'like')).rejects.toMatchObject({ detail: 'ALREADY_SWIPED' });
    await expect(c.db.query('select app.rewind_last_pass($1)', [a])).rejects.toMatchObject({ detail: 'ENTITLEMENT_REQUIRED' });
    await giveTier(c, a, 'premium');
    const r = await c.db.query('select app.rewind_last_pass($1) as t', [a]);
    expect(r.rows[0].t).toBe(b);
    expect((await swipe(a, b, 'like')).rows[0].matched).toBe(false);   // can swipe again after rewind
  });

  it('daily like limit applies to free users only', async () => {
    await c.admin.query(`insert into system_config(key,value) values ('likes_per_day_free','3') on conflict (key) do update set value = '3'`);
    const free = await mkUser(c); const prem = await mkUser(c); await giveTier(c, prem, 'premium');
    const targets = await Promise.all(Array.from({ length: 5 }, () => mkUser(c)));
    for (const t of targets.slice(0, 3)) await swipe(free, t, 'like');
    await expect(swipe(free, targets[3]!, 'like')).rejects.toMatchObject({ detail: 'LIKE_LIMIT_REACHED' });
    for (const t of targets) await swipe(prem, t, 'like');   // premium: no free-tier cap
    await c.admin.query(`update system_config set value = '25' where key = 'likes_per_day_free'`);
  });

  it('super likes consume ledger credits and cannot overdraw (even concurrently)', async () => {
    const a = await mkUser(c); const targets = await Promise.all([mkUser(c), mkUser(c), mkUser(c)]);
    await expect(swipe(a, targets[0]!, 'super_like')).rejects.toMatchObject({ detail: 'SUPER_LIKE_BALANCE' });
    await c.admin.query(`insert into credit_ledger (user_id, kind, delta, reason) values ($1,'super_like',1,'admin')`, [a]);
    const results = await Promise.allSettled(targets.map((t) => swipe(a, t, 'super_like')));
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    const bal = await c.db.query(`select app.credit_balance($1,'super_like') as b`, [a]);
    expect(bal.rows[0].b).toBe(0);
  });

  it('blocked, suspended and missing targets are indistinguishable (no block-state leak)', async () => {
    const a = await mkUser(c); const blocker = await mkUser(c); const susp = await mkUser(c, { status: 'suspended' });
    await c.admin.query('insert into blocks (blocker_id, blocked_id) values ($1,$2)', [blocker, a]);
    const msgs: string[] = [];
    for (const t of [blocker, susp, '00000000-0000-0000-0000-000000000000']) {
      try { await swipe(a, t, 'like'); } catch (e: any) { msgs.push(`${e.code}:${e.message}`); }
    }
    expect(new Set(msgs).size).toBe(1);
  });

  it('unmatching is final: later mutual likes do not recreate the match', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    const m = await makeMatch(c, a, b);
    await c.db.query('select app.unmatch($1,$2)', [a, m.match_id]);
    const r = await swipe(a, b, 'like');
    expect(r.rows[0].matched).toBe(false);
    const active = await c.admin.query('select 1 from matches where id = $1 and unmatched_at is null', [m.match_id]);
    expect(active.rowCount).toBe(0);
  });
});

describe('discovery candidate pool', () => {
  it('applies mutual gender + age filters and excludes seen / blocked / matched / hidden profiles', async () => {
    const viewer = await mkUser(c, { gender: 'man', age: 30, interestedIn: ['woman'], minAge: 25, maxAge: 35, maxKm: 50 });
    const ok = await mkUser(c, { gender: 'woman', age: 28, interestedIn: ['man'] });
    const wrongGender = await mkUser(c, { gender: 'man', age: 28, interestedIn: ['man'] });
    const tooOld = await mkUser(c, { gender: 'woman', age: 50, interestedIn: ['man'] });
    const notInterested = await mkUser(c, { gender: 'woman', age: 28, interestedIn: ['woman'] });
    const farAway = await mkUser(c, { gender: 'woman', age: 28, interestedIn: ['man'], lat: 40.4, lon: -3.7 });
    const hidden = await mkUser(c, { gender: 'woman', age: 28, interestedIn: ['man'] });
    await c.admin.query('update privacy_settings set discoverable = false where user_id = $1', [hidden]);
    const passed = await mkUser(c, { gender: 'woman', age: 28, interestedIn: ['man'] });
    await swipe(viewer, passed, 'pass');
    const blocked = await mkUser(c, { gender: 'woman', age: 28, interestedIn: ['man'] });
    await c.admin.query('insert into blocks (blocker_id, blocked_id) values ($1,$2)', [blocked, viewer]);
    const r = await c.db.query('select * from app.discover_candidates($1, 100)', [viewer]);
    const ids = r.rows.map((x) => x.candidate_id);
    expect(ids).toContain(ok);
    for (const bad of [wrongGender, tooOld, notInterested, farAway, hidden, passed, blocked, viewer]) expect(ids).not.toContain(bad);
  });

  it('global mode ignores distance; serious mode requires the serious relationship mode; verified filter works', async () => {
    const viewer = await mkUser(c, { mode: 'global', gender: 'woman', interestedIn: ['man'] });
    const far = await mkUser(c, { gender: 'man', interestedIn: ['woman'], lat: -33.87, lon: 151.2, modes: ['serious'] });
    const nearCasual = await mkUser(c, { gender: 'man', interestedIn: ['woman'], modes: ['casual'] });
    let ids = (await c.db.query('select candidate_id from app.discover_candidates($1,200)', [viewer])).rows.map((r) => r.candidate_id);
    expect(ids).toContain(far); expect(ids).toContain(nearCasual);
    await c.admin.query(`update discovery_preferences set mode = 'serious' where user_id = $1`, [viewer]);
    ids = (await c.db.query('select candidate_id from app.discover_candidates($1,200)', [viewer])).rows.map((r) => r.candidate_id);
    expect(ids).not.toContain(nearCasual);
    await c.admin.query(`update discovery_preferences set mode = 'global', verified_only = true where user_id = $1`, [viewer]);
    expect((await c.db.query('select candidate_id from app.discover_candidates($1,200)', [viewer])).rows.map((r) => r.candidate_id)).not.toContain(far);
    await c.admin.query(`update verification_status set state='verified', verified_at=now() where user_id = $1`, [far]);
    expect((await c.db.query('select candidate_id from app.discover_candidates($1,200)', [viewer])).rows.map((r) => r.candidate_id)).toContain(far);
  });

  it('incognito (Elite) users are only visible to people they liked', async () => {
    const viewer = await mkUser(c, { gender: 'man', interestedIn: ['woman'] });
    const ghost = await mkUser(c, { gender: 'woman', interestedIn: ['man'] });
    await giveTier(c, ghost, 'elite');
    await c.admin.query('update privacy_settings set incognito = true where user_id = $1', [ghost]);
    const ids = async () => (await c.db.query('select candidate_id from app.discover_candidates($1,200)', [viewer])).rows.map((r) => r.candidate_id);
    expect(await ids()).not.toContain(ghost);
    await swipe(ghost, viewer, 'like');
    expect(await ids()).toContain(ghost);
  });

  it('uses the spatial index for radius queries at scale (explain)', async () => {
    // 3k synthetic profiles scattered across the Netherlands
    await c.admin.query(`
      insert into auth.users (id, email) select gen_random_uuid(), 'bulk' || g || '@x.test' from generate_series(1,3000) g`);
    await c.admin.query(`
      insert into profiles (user_id, first_name, gender, approx_location)
      select u.id, 'B', 'woman', app.snap_point(51 + random()*2.5, 3.5 + random()*3.5) from auth.users u where u.email like 'bulk%'`);
    await c.admin.query('analyze profiles');
    const plan = await c.admin.query(`explain select user_id from profiles where st_dwithin(approx_location, app.snap_point(52.37, 4.89), 10000)`);
    expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/profiles_location_gix/);
  });
});
