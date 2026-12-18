import type { Db } from '../db.js';
import { AppError } from '../errors.js';

export interface ProfileInput {
  firstName?: string; birthday?: string; gender?: 'man' | 'woman' | 'non_binary' | 'other'; bio?: string | null; city?: string | null;
  countryCode?: string; languages?: string[]; education?: string | null; profession?: string | null; lifestyle?: Record<string, string>;
  preferredLanguage?: string; interests?: string[]; prompts?: Array<{ key: string; answer: string }>;
  relationship?: { modes: Array<'casual' | 'serious'>; intention?: string };
  discovery?: { interestedIn: string[]; minAge: number; maxAge: number; maxDistanceKm: number; mode?: string };
  onboardingStep?: number;
}

/** Writes the caller's OWN rows as the caller (role `authenticated`), so RLS and column grants stay the authority. */
export class ProfileService {
  constructor(private db: Db) {}

  async save(userId: string, p: ProfileInput) {
    try {
      await this.db.asUser(userId, async (c) => {
        await c.query(
          `update users set date_of_birth = coalesce($2::date, date_of_birth), country_code = coalesce($3, country_code),
                  preferred_language = coalesce($4, preferred_language), onboarding_step = coalesce($5, onboarding_step) where id = $1`,
          [userId, p.birthday ?? null, p.countryCode ?? null, p.preferredLanguage ?? null, p.onboardingStep ?? null]);
        if (p.firstName !== undefined) {
          await c.query(
            `insert into profiles (user_id, first_name, bio, gender, city, country_code, languages, education, profession, lifestyle)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             on conflict (user_id) do update set first_name = excluded.first_name, bio = excluded.bio, gender = excluded.gender, city = excluded.city,
               country_code = excluded.country_code, languages = excluded.languages, education = excluded.education, profession = excluded.profession, lifestyle = excluded.lifestyle`,
            [userId, p.firstName, p.bio ?? null, p.gender ?? null, p.city ?? null, p.countryCode ?? null, p.languages ?? [], p.education ?? null, p.profession ?? null, JSON.stringify(p.lifestyle ?? {})]);
        }
        if (p.relationship) {
          await c.query(
            `insert into relationship_preferences (user_id, modes, intention) values ($1,$2::relationship_mode[],$3)
             on conflict (user_id) do update set modes = excluded.modes, intention = excluded.intention`,
            [userId, p.relationship.modes, p.relationship.intention ?? 'dating']);
        }
        if (p.discovery) {
          await c.query(
            `insert into discovery_preferences (user_id, interested_in, min_age, max_age, max_distance_km, mode) values ($1,$2,$3,$4,$5,$6)
             on conflict (user_id) do update set interested_in = excluded.interested_in, min_age = excluded.min_age, max_age = excluded.max_age,
               max_distance_km = excluded.max_distance_km, mode = excluded.mode`,
            [userId, p.discovery.interestedIn, p.discovery.minAge, p.discovery.maxAge, p.discovery.maxDistanceKm, p.discovery.mode ?? 'nearby']);
        }
        if (p.interests) {
          await c.query(`delete from user_interests where user_id = $1`, [userId]);
          await c.query(`insert into user_interests (user_id, interest_id) select $1, id from interests where slug = any($2::text[])`, [userId, p.interests]);
        }
        if (p.prompts) {
          await c.query(`delete from profile_prompts where user_id = $1`, [userId]);
          for (const [i, pr] of p.prompts.entries()) {
            await c.query(`insert into profile_prompts (user_id, prompt_key, answer, position) values ($1,$2,$3,$4)`, [userId, pr.key, pr.answer, i]);
          }
        }
      });
    } catch (e: any) {
      if (e?.code === '22023' && /at least \d+ years old/.test(String(e.message))) throw new AppError(400, 'UNDERAGE', 'You must meet the minimum age to use this app');
      throw e;
    }
  }

  /** Snap on the server; the exact coordinate is never stored or logged. */
  async setLocation(userId: string, lat: number, lon: number) {
    const r = await this.db.query(`update profiles set approx_location = app.snap_point($2,$3) where user_id = $1 returning user_id`, [userId, lat, lon]);
    if (!r.rowCount) throw new AppError(409, 'PROFILE_REQUIRED', 'Create your profile before setting a location');
    await this.db.query(`update users set last_active_at = now() where id = $1`, [userId]);
  }

  async getOwn(userId: string) {
    const card = (await this.db.query(`select app.get_profile_card($1,$1) as c`, [userId])).rows[0].c;
    const prefs = await this.db.asUser(userId, async (c) => ({
      relationship: (await c.query(`select modes::text[] as modes, intention from relationship_preferences where user_id = $1`, [userId])).rows[0] ?? null,
      discovery: (await c.query(`select interested_in, min_age, max_age, max_distance_km, mode from discovery_preferences where user_id = $1`, [userId])).rows[0] ?? null,
      privacy: (await c.query(`select show_age, show_distance, show_online_status, discoverable, incognito, send_read_receipts, show_typing_indicator, record_profile_visits from privacy_settings where user_id = $1`, [userId])).rows[0] ?? null,
    }));
    return { card, ...prefs };
  }

  async setPrivacy(userId: string, s: Partial<Record<'showAge' | 'showDistance' | 'showOnlineStatus' | 'discoverable' | 'incognito' | 'sendReadReceipts' | 'showTypingIndicator' | 'recordProfileVisits', boolean>>) {
    const col: Record<string, string> = { showAge: 'show_age', showDistance: 'show_distance', showOnlineStatus: 'show_online_status', discoverable: 'discoverable',
      incognito: 'incognito', sendReadReceipts: 'send_read_receipts', showTypingIndicator: 'show_typing_indicator', recordProfileVisits: 'record_profile_visits' };
    const entries = Object.entries(s).filter(([k, v]) => k in col && typeof v === 'boolean');
    if (!entries.length) return;
    const sets = entries.map(([k], i) => `${col[k]} = $${i + 2}`).join(', ');      // column names come from the fixed map above, never from input
    await this.db.asUser(userId, (c) => c.query(`update privacy_settings set ${sets} where user_id = $1`, [userId, ...entries.map(([, v]) => v)]));
  }

  /** Activates the account once the minimum a safe profile needs exists. Clients cannot set `status` themselves. */
  async completeOnboarding(userId: string) {
    const u = (await this.db.query(`select status::text as status, date_of_birth from users where id = $1`, [userId])).rows[0];
    if (!u) throw new AppError(404, 'NOT_FOUND', 'user not found');
    if (u.status === 'active') return { status: 'active', missing: [] as string[] };
    if (u.status !== 'pending') throw new AppError(403, 'ACCOUNT_RESTRICTED', 'This account cannot be activated');
    const minPhotos = (await this.db.query(`select app.config_int('profile_min_photos', 2) as n`)).rows[0].n as number;
    const q = await this.db.query(
      `select (select first_name is not null and gender is not null and approx_location is not null from profiles where user_id = $1) as profile_ok,
              exists (select 1 from discovery_preferences where user_id = $1) as prefs_ok,
              exists (select 1 from relationship_preferences where user_id = $1) as rel_ok,
              (select count(*)::int from profile_photos where user_id = $1 and sha256 is not null and moderation_state <> 'rejected') as photos,
              app.has_consent($1,'terms') as terms, app.has_consent($1,'privacy') as privacy`, [userId]);
    const r = q.rows[0]; const missing: string[] = [];
    if (!u.date_of_birth) missing.push('birthday');
    if (!r.profile_ok) missing.push('profile');
    if (!r.prefs_ok) missing.push('discovery_preferences');
    if (!r.rel_ok) missing.push('relationship_preferences');
    if (r.photos < minPhotos) missing.push(`photos(${minPhotos})`);
    if (!r.terms) missing.push('consent_terms');
    if (!r.privacy) missing.push('consent_privacy');
    if (missing.length) throw new AppError(422, 'ONBOARDING_INCOMPLETE', 'Some required steps are missing', { missing });
    await this.db.query(`update users set status = 'active', onboarding_step = 14 where id = $1 and status = 'pending'`, [userId]);
    await this.db.query(`select app.write_audit($1,'user','onboarding_completed','user',$2)`, [userId, userId]);
    return { status: 'active', missing: [] as string[] };
  }
}
