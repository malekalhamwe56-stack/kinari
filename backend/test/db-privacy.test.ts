import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ctx, giveTier, makeMatch, mkUser, type Ctx } from './helpers.js';

let c: Ctx;
beforeAll(() => { c = ctx(); });
afterAll(async () => { await c.close(); });

describe('TEST 5 — privacy / row level security', () => {
  it('a user can read their own profile but not another user\'s row', async () => {
    const a = await mkUser(c, { name: 'Alice' });
    const b = await mkUser(c, { name: 'Bob' });
    const own = await c.db.asUser(a, (q) => q.query('select user_id from profiles'));
    expect(own.rows.map((r) => r.user_id)).toEqual([a]);
    const other = await c.db.asUser(a, (q) => q.query('select * from profiles where user_id = $1', [b]));
    expect(other.rowCount).toBe(0);
  });

  it('clients cannot read other users\' private tables (verification, consents, payments, ai)', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    await c.admin.query(`insert into user_consents (user_id, consent_type, granted, policy_version) values ($1,'terms',true,'1')`, [b]);
    for (const t of ['user_consents', 'verification_status', 'subscriptions', 'payments', 'ai_suggestions', 'ai_conversation_sessions', 'privacy_settings', 'users']) {
      const r = await c.db.asUser(a, (q) => q.query(`select * from ${t}`));
      expect(r.rows.every((row: any) => (row.user_id ?? row.id) === a), t).toBe(true);
    }
  });

  it('tables with no client policy are unreadable (permission denied)', async () => {
    const a = await mkUser(c);
    for (const t of ['verification_provider_events', 'verification_audit_logs', 'account_risk_signals', 'system_config',
                     'apple_notification_events', 'video_processing_jobs', 'video_moderation_results', 'ai_usage_records']) {
      await expect(c.db.asUser(a, (q) => q.query(`select * from ${t}`)), t).rejects.toThrow(/permission denied/);
    }
  });

  it('anonymous (no JWT) sees nothing', async () => {
    await mkUser(c);
    const r = await c.db.tx(async (q) => { await q.query('set local role anon'); return q.query('select 1 from information_schema.tables limit 1'); }).catch((e) => e);
    // anon has no table grants at all
    await expect(c.db.tx(async (q) => { await q.query('set local role anon'); return q.query('select * from profiles'); })).rejects.toThrow(/permission denied/);
    expect(r).toBeDefined();
  });

  it('client cannot grant itself a verified badge, entitlement, or edit server-owned columns', async () => {
    const a = await mkUser(c);
    await expect(c.db.asUser(a, (q) => q.query(`update verification_status set state = 'verified', verified_at = now() where user_id = $1`, [a]))).rejects.toThrow(/permission denied/);
    await expect(c.db.asUser(a, (q) => q.query(`insert into subscription_entitlements (user_id, entitlement, source, ends_at) values ($1,'elite','admin', now() + interval '1 year')`, [a]))).rejects.toThrow(/permission denied/);
    await expect(c.db.asUser(a, (q) => q.query(`update users set status = 'active', age_verified_at = now() where id = $1`, [a]))).rejects.toThrow(/permission denied/);
    await expect(c.db.asUser(a, (q) => q.query(`update profiles set approx_location = st_point(1,1)::geography where user_id = $1`, [a]))).rejects.toThrow(/permission denied/);
  });

  it('incoming likes are not readable by the recipient (Premium feature is API-gated)', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    await c.db.query(`select * from app.record_swipe($1,$2,'like')`, [a, b]);
    const seen = await c.db.asUser(b, (q) => q.query('select * from likes'));
    expect(seen.rowCount).toBe(0);
    const mine = await c.db.asUser(a, (q) => q.query('select * from likes'));
    expect(mine.rowCount).toBe(1);
  });

  it('third parties cannot read a conversation or its messages; members can; block hides it for both', async () => {
    const a = await mkUser(c); const b = await mkUser(c); const eve = await mkUser(c);
    const m = await makeMatch(c, a, b);
    expect(m.matched).toBe(true);
    await c.db.asUser(a, (q) => q.query(`insert into messages (conversation_id, sender_id, body) values ($1,$2,'hello')`, [m.conversation_id, a]));
    const asB = await c.db.asUser(b, (q) => q.query('select body from messages'));
    expect(asB.rows.map((r) => r.body)).toEqual(['hello']);
    const asEve = await c.db.asUser(eve, (q) => q.query('select body from messages'));
    expect(asEve.rowCount).toBe(0);
    // Eve cannot inject a message into someone else's conversation
    await expect(c.db.asUser(eve, (q) => q.query(`insert into messages (conversation_id, sender_id, body) values ($1,$2,'spam')`, [m.conversation_id, eve]))).rejects.toThrow();
    // A cannot impersonate B
    await expect(c.db.asUser(a, (q) => q.query(`insert into messages (conversation_id, sender_id, body) values ($1,$2,'fake')`, [m.conversation_id, b]))).rejects.toThrow();
    // block => neither side can read or write
    await c.db.asUser(a, (q) => q.query(`insert into blocks (blocker_id, blocked_id) values ($1,$2)`, [a, b]));
    expect((await c.db.asUser(b, (q) => q.query('select * from messages'))).rowCount).toBe(0);
    expect((await c.db.asUser(a, (q) => q.query('select * from messages'))).rowCount).toBe(0);
    await expect(c.db.asUser(b, (q) => q.query(`insert into messages (conversation_id, sender_id, body) values ($1,$2,'x')`, [m.conversation_id, b]))).rejects.toThrow();
  });

  it('messages: edit window, immutable fields, deletion redacts content, only the sender can edit', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    const m = await makeMatch(c, a, b);
    const ins = await c.db.asUser(a, (q) => q.query(`insert into messages (conversation_id, sender_id, body) values ($1,$2,'typo') returning id`, [m.conversation_id, a]));
    const id = ins.rows[0].id;
    await c.db.asUser(a, (q) => q.query(`update messages set body = 'fixed' where id = $1`, [id]));
    const after = await c.db.asUser(a, (q) => q.query('select body, edited_at from messages where id = $1', [id]));
    expect(after.rows[0].body).toBe('fixed'); expect(after.rows[0].edited_at).not.toBeNull();
    // recipient cannot edit
    const upd = await c.db.asUser(b, (q) => q.query(`update messages set body = 'hax' where id = $1`, [id]));
    expect(upd.rowCount).toBe(0);
    // cannot reassign sender
    await expect(c.db.asUser(a, (q) => q.query(`update messages set sender_id = $2 where id = $1`, [id, b]))).rejects.toThrow();
    // edit window
    await c.admin.query(`alter table messages disable trigger messages_guard`); // simulate old message by back-dating
    await c.admin.query(`update messages set created_at = now() - interval '1 hour' where id = $1`, [id]);
    await c.admin.query(`alter table messages enable trigger messages_guard`);
    await expect(c.db.asUser(a, (q) => q.query(`update messages set body = 'late' where id = $1`, [id]))).rejects.toThrow(/edit window/);
    // deletion redacts
    await c.db.asUser(a, (q) => q.query(`update messages set deleted_at = now() where id = $1`, [id]));
    const del = await c.admin.query('select body, deleted_at from messages where id = $1', [id]);
    expect(del.rows[0].body).toBeNull(); expect(del.rows[0].deleted_at).not.toBeNull();
  });

  it('consent log is append-only', async () => {
    const a = await mkUser(c);
    await c.db.asUser(a, (q) => q.query(`insert into user_consents (user_id, consent_type, granted, policy_version) values ($1,'privacy',true,'1')`, [a]));
    await expect(c.admin.query(`update user_consents set granted = false where user_id = $1`, [a])).rejects.toThrow(/append-only/);
    await expect(c.admin.query(`delete from user_consents where user_id = $1`, [a])).rejects.toThrow(/append-only/);
  });

  it('audit log is immutable and hash-chain verifiable; tampering is detectable', async () => {
    await c.db.query(`select app.write_audit(null,'system','test.one','user','1','{}')`);
    await c.db.query(`select app.write_audit(null,'system','test.two','user','2','{"x":1}')`);
    expect((await c.db.query('select app.verify_audit_chain() as ok')).rows[0].ok).toBe(true);
    await expect(c.admin.query(`update audit_logs set action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(c.admin.query(`delete from audit_logs`)).rejects.toThrow(/append-only/);
    await expect(c.admin.query(`truncate audit_logs`)).rejects.toThrow(/append-only/);
    // bypass the trigger as superuser to prove the chain detects out-of-band tampering
    await c.admin.query(`alter table audit_logs disable trigger audit_logs_immutable`);
    await c.admin.query(`update audit_logs set metadata = '{"tampered":true}' where action = 'test.one'`);
    await c.admin.query(`alter table audit_logs enable trigger audit_logs_immutable`);
    expect((await c.db.query('select app.verify_audit_chain() as ok')).rows[0].ok).toBe(false);
  });

  it('profile card masks sensitive fields by default and honours explicit visibility', async () => {
    const viewer = await mkUser(c, { interests: ['travel'] });
    const target = await mkUser(c, { name: 'Target', interests: ['travel', 'coffee'] });
    await c.admin.query(`update profiles set nationality = 'NL', height_cm = 180, family_plans = 'wants' where user_id = $1`, [target]);
    let card = (await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, target])).rows[0].c;
    expect(card.first_name).toBe('Target');
    expect(card).not.toHaveProperty('nationality'); expect(card).not.toHaveProperty('height_cm'); expect(card).not.toHaveProperty('family_plans');
    expect(card).not.toHaveProperty('date_of_birth'); expect(JSON.stringify(card)).not.toMatch(/approx_location|latitude|longitude/);
    await c.admin.query(`update profiles set height_visibility = 'everyone', nationality_visibility = 'matches' where user_id = $1`, [target]);
    card = (await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, target])).rows[0].c;
    expect(card.height_cm).toBe(180); expect(card).not.toHaveProperty('nationality');   // 'matches' only: not yet matched
    await makeMatch(c, viewer, target);
    card = (await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, target])).rows[0].c;
    expect(card.nationality).toBe('NL'); expect(card).not.toHaveProperty('family_plans'); // still private
  });

  it('age / distance / online privacy toggles are honoured; distance is bucketed, never exact', async () => {
    const viewer = await mkUser(c, { lat: 52.37, lon: 4.89 });
    const target = await mkUser(c, { lat: 52.09, lon: 5.12 }); // Utrecht ≈ 35 km
    let card = (await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, target])).rows[0].c;
    expect(card.age).toBeTypeOf('number'); expect(card.distance_km % 5).toBe(0); expect(card.distance_km).toBeGreaterThanOrEqual(30);
    await c.admin.query(`update privacy_settings set show_age = false, show_distance = false where user_id = $1`, [target]);
    card = (await c.db.query('select app.get_profile_card($1,$2) as c', [viewer, target])).rows[0].c;
    expect(card).not.toHaveProperty('age'); expect(card).not.toHaveProperty('distance_km'); expect(card).not.toHaveProperty('online');
  });

  it('blocked / suspended / non-discoverable users disappear from cards', async () => {
    const v = await mkUser(c); const t = await mkUser(c);
    expect((await c.db.query('select app.get_profile_card($1,$2) as c', [v, t])).rows[0].c).not.toBeNull();
    await c.admin.query(`update privacy_settings set discoverable = false where user_id = $1`, [t]);
    expect((await c.db.query('select app.get_profile_card($1,$2) as c', [v, t])).rows[0].c).toBeNull();
    await c.admin.query(`update privacy_settings set discoverable = true where user_id = $1`, [t]);
    await c.admin.query(`update users set status = 'suspended' where id = $1`, [t]);
    expect((await c.db.query('select app.get_profile_card($1,$2) as c', [v, t])).rows[0].c).toBeNull();
    await c.admin.query(`update users set status = 'active' where id = $1`, [t]);
    await c.admin.query(`insert into blocks (blocker_id, blocked_id) values ($1,$2)`, [t, v]);
    expect((await c.db.query('select app.get_profile_card($1,$2) as c', [v, t])).rows[0].c).toBeNull();
  });

  it('under-18 accounts cannot exist; DOB is write-once for clients', async () => {
    const a = await mkUser(c);
    const young = new Date(); young.setUTCFullYear(young.getUTCFullYear() - 17);
    await expect(c.admin.query(`update users set date_of_birth = $2 where id = $1`, [a, young.toISOString().slice(0, 10)])).rejects.toThrow(/at least 18/);
    const other = await mkUser(c);
    await expect(c.db.asUser(other, (q) => q.query(`update users set date_of_birth = '1990-01-01' where id = $1`, [other]))).rejects.toThrow(/cannot be changed/);
  });

  it('Incognito requires Elite', async () => {
    const a = await mkUser(c);
    await expect(c.db.asUser(a, (q) => q.query(`update privacy_settings set incognito = true where user_id = $1`, [a]))).rejects.toThrow(/Elite/);
    await giveTier(c, a, 'elite');
    await c.db.asUser(a, (q) => q.query(`update privacy_settings set incognito = true where user_id = $1`, [a]));
  });
});
