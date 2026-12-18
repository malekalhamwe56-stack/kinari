import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDb, type Db } from '../src/db.js';

export interface Ctx { db: Db; admin: pg.Pool; close: () => Promise<void> }

/** `db` = service_role (what the API uses). `admin` = superuser, for fixtures only. */
export function ctx(): Ctx {
  const url = process.env.TEST_DATABASE_URL!;
  const db = createDb(url);
  const admin = new pg.Pool({ connectionString: url, max: 3 });
  return { db, admin, close: async () => { await db.close(); await admin.end(); } };
}

export interface UserSpec {
  name?: string; gender?: 'man' | 'woman' | 'non_binary' | 'other'; age?: number;
  lat?: number; lon?: number; interests?: string[]; languages?: string[];
  interestedIn?: string[]; modes?: Array<'casual' | 'serious'>; intention?: string;
  lifestyle?: Record<string, string>; country?: string; status?: string; bio?: string;
  minAge?: number; maxAge?: number; maxKm?: number; mode?: string;
}

export async function mkUser(c: Ctx, s: UserSpec = {}): Promise<string> {
  const id = randomUUID();
  const age = s.age ?? 28;
  const dob = new Date(); dob.setUTCFullYear(dob.getUTCFullYear() - age); dob.setUTCDate(dob.getUTCDate() - 30);
  await c.admin.query(`insert into auth.users (id, email) values ($1, $2)`, [id, `${id}@test.local`]);
  await c.admin.query(`update public.users set status = $2, date_of_birth = $3, country_code = $4, last_active_at = now() where id = $1`,
    [id, s.status ?? 'active', dob.toISOString().slice(0, 10), s.country ?? 'NL']);
  await c.admin.query(
    `insert into profiles (user_id, first_name, bio, gender, city, country_code, approx_location, languages, lifestyle)
     values ($1,$2,$3,$4,'Amsterdam',$5, app.snap_point($6,$7), $8, $9)`,
    [id, s.name ?? 'Test', s.bio ?? null, s.gender ?? 'woman', s.country ?? 'NL', s.lat ?? 52.37, s.lon ?? 4.89, s.languages ?? ['en'], JSON.stringify(s.lifestyle ?? {})]);
  await c.admin.query(
    `insert into discovery_preferences (user_id, interested_in, min_age, max_age, max_distance_km, mode) values ($1,$2,$3,$4,$5,$6)`,
    [id, s.interestedIn ?? ['man', 'woman', 'non_binary', 'other'], s.minAge ?? 18, s.maxAge ?? 99, s.maxKm ?? 100, s.mode ?? 'nearby']);
  await c.admin.query(
    `insert into relationship_preferences (user_id, modes, intention) values ($1,$2::relationship_mode[],$3)`,
    [id, s.modes ?? ['casual'], s.intention ?? 'dating']);
  for (const slug of s.interests ?? []) {
    await c.admin.query(`insert into user_interests (user_id, interest_id) select $1, id from interests where slug = $2`, [id, slug]);
  }
  return id;
}

export async function grantConsent(c: Ctx, userId: string, ...types: string[]) {
  for (const t of types) {
    await c.admin.query(`insert into user_consents (user_id, consent_type, granted, policy_version) values ($1,$2,true,'test-1')`, [userId, t]);
  }
}

export async function makeMatch(c: Ctx, a: string, b: string) {
  await c.db.query(`select * from app.record_swipe($1,$2,'like')`, [a, b]);
  const r = await c.db.query(`select * from app.record_swipe($1,$2,'like')`, [b, a]);
  return r.rows[0] as { matched: boolean; match_id: string; conversation_id: string };
}

export async function giveTier(c: Ctx, userId: string, tier: 'premium' | 'elite') {
  await c.admin.query(
    `insert into subscription_entitlements (user_id, entitlement, source, ends_at) values ($1,$2,'admin', now() + interval '30 days')`, [userId, tier]);
}
