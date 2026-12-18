import type pg from 'pg';
import type { Db, Queryable } from '../db.js';
import { notFound } from '../errors.js';
import { sha256Hex } from '../util.js';
import {
  ALGORITHM_VERSION, categoryBreakdown, computePair, explain, finalize, recalibrate, scoreForViewer,
  type CompatProfile, type Explanation, type Factor, type PairResult, type QuestionMeta,
} from './engine.js';

export interface CompatView {
  resultId: string;
  algorithmVersion: string;
  score: number;
  confidence: PairResult['confidence'];
  categories: Record<string, { score: number; count: number }>;
  factors: Array<Pick<Factor, 'key' | 'category' | 'score' | 'direction' | 'evidence'> & { weight: number }>;
  explanation: Explanation;
  computedAt: string;
  cached: boolean;
}

export class CompatService {
  constructor(private db: Db) {}

  async questions(): Promise<QuestionMeta[]> {
    const r = await this.db.query(`select key, dimension, weight::float8 as weight from personality_questions where active and version = 1`);
    return r.rows;
  }

  /** Loads only what the pair is entitled to compare. Personality answers require consent. */
  async loadProfile(c: Queryable, userId: string): Promise<CompatProfile | null> {
    const p = await c.query(
      `select p.languages, p.lifestyle, p.family_plans, p.family_plans_visibility::text as family_plans_visibility,
              rp.modes::text[] as modes, rp.intention, rp.values, rp.marriage_timeline, rp.marriage_visibility::text as marriage_visibility
         from profiles p left join relationship_preferences rp on rp.user_id = p.user_id
        where p.user_id = $1`, [userId]);
    if (!p.rowCount) return null;
    const row = p.rows[0];
    const ints = await c.query(`select i.slug, i.category from user_interests ui join interests i on i.id = ui.interest_id where ui.user_id = $1 order by i.slug`, [userId]);
    let personality: Record<string, number> | null = null;
    const consent = await c.query(`select app.has_consent($1, 'personality_assessment') as ok`, [userId]);
    if (consent.rows[0].ok) {
      const ans = await c.query(
        `select pa.question_key, (pa.value #>> '{}')::int as v
           from personality_answers pa
          where pa.assessment_id = (select id from personality_assessments
                                     where user_id = $1 and status = 'completed' order by completed_at desc limit 1)`, [userId]);
      if (ans.rowCount) personality = Object.fromEntries(ans.rows.map((r) => [r.question_key, r.v]));
    }
    return {
      userId,
      interests: ints.rows.map((r) => r.slug),
      interestCategories: Object.fromEntries(ints.rows.map((r) => [r.slug, r.category])),
      languages: [...(row.languages ?? [])].sort(),
      lifestyle: row.lifestyle ?? {},
      modes: row.modes ?? [],
      intention: row.intention, values: [...(row.values ?? [])].sort(),
      marriageTimeline: row.marriage_timeline, marriageVisibility: row.marriage_visibility ?? 'private',
      familyPlans: row.family_plans, familyPlansVisibility: row.family_plans_visibility ?? 'private',
      personality,
    };
  }

  /** viewer asks about `other`. Gate: viewer must be allowed to see the other profile at all. */
  async getCompatibility(viewerId: string, otherId: string): Promise<CompatView> {
    const visible = await this.db.query(`select app.get_profile_card($1, $2) is not null as ok`, [viewerId, otherId]);
    if (!visible.rows[0].ok || viewerId === otherId) throw notFound('profile');

    const [a, b] = viewerId < otherId ? [viewerId, otherId] : [otherId, viewerId];
    const questions = await this.questions();
    const matched = (await this.db.query(
      `select exists (select 1 from matches where user_a = $1 and user_b = $2 and unmatched_at is null) as m`, [a, b])).rows[0].m as boolean;

    const [pa, pb] = await Promise.all([this.loadProfile(this.db, a), this.loadProfile(this.db, b)]);
    if (!pa || !pb) throw notFound('profile');

    const inputHash = sha256Hex(JSON.stringify({ pa, pb, matched, v: ALGORITHM_VERSION, q: questions.map((q) => q.key) }));
    const cached = await this.db.query(
      `select id, score, confidence, computed_at from compatibility_results
        where user_a = $1 and user_b = $2 and algorithm_version = $3 and input_hash = $4 and expires_at > now()`,
      [a, b, ALGORITHM_VERSION, inputHash]);

    let resultId: string; let computedAt: string; let result: PairResult; let wasCached = false;
    if (cached.rowCount) {
      resultId = cached.rows[0].id; computedAt = cached.rows[0].computed_at.toISOString(); wasCached = true;
      const fr = await this.db.query(
        `select factor_key as key, category, score, weight::float8 as weight, direction, evidence from compatibility_factors where result_id = $1`, [resultId]);
      result = { score: cached.rows[0].score, confidence: cached.rows[0].confidence, factors: fr.rows };
    } else {
      result = computePair(pa, pb, { matched, questions });
      const stored = await this.db.tx(async (c) => {
        const ins = await c.query(
          `insert into compatibility_results (user_a, user_b, algorithm_version, input_hash, score, confidence, summary, expires_at)
           values ($1,$2,$3,$4,$5,$6,$7, now() + interval '30 days')
           on conflict (user_a, user_b, algorithm_version) do update
             set input_hash = excluded.input_hash, score = excluded.score, confidence = excluded.confidence,
                 summary = excluded.summary, computed_at = now(), expires_at = excluded.expires_at
           returning id, computed_at`,
          [a, b, ALGORITHM_VERSION, inputHash, result.score, result.confidence, JSON.stringify(categoryBreakdown(result.factors))]);
        const id = ins.rows[0].id as string;
        await c.query(`delete from compatibility_factors where result_id = $1`, [id]);
        for (const f of result.factors) {
          await c.query(
            `insert into compatibility_factors (result_id, factor_key, category, score, weight, direction, evidence) values ($1,$2,$3,$4,$5,$6,$7)`,
            [id, f.key, f.category, f.score, f.weight, f.direction, JSON.stringify(f.evidence)]);
        }
        return ins.rows[0];
      });
      resultId = stored.id; computedAt = stored.computed_at.toISOString();
    }

    const w = await this.db.query(`select weights from user_weight_profiles where user_id = $1`, [viewerId]);
    const weights: Record<string, number> = w.rows[0]?.weights ?? {};
    const personalised = scoreForViewer(result, weights);
    return {
      resultId, algorithmVersion: ALGORITHM_VERSION, score: personalised, confidence: result.confidence,
      categories: categoryBreakdown(result.factors),
      factors: result.factors.map((f) => ({ key: f.key, category: f.category, score: f.score, weight: f.weight, direction: f.direction, evidence: f.evidence })),
      explanation: explain(result, personalised), computedAt, cached: wasCached,
    };
  }

  async submitFeedback(userId: string, resultId: string, rating: 1 | -1, reason?: string): Promise<{ weights: Record<string, number> }> {
    return this.db.tx(async (c) => {
      const r = await c.query(`select user_a, user_b from compatibility_results where id = $1`, [resultId]);
      if (!r.rowCount || (r.rows[0].user_a !== userId && r.rows[0].user_b !== userId)) throw notFound('result');
      const ins = await c.query(
        `insert into compatibility_feedback (user_id, result_id, rating, reason) values ($1,$2,$3,$4) on conflict (user_id, result_id) do nothing returning id`,
        [userId, resultId, rating, reason ?? null]);
      const fr = await c.query(`select factor_key as key, category, score, weight::float8 as weight, direction, evidence from compatibility_factors where result_id = $1`, [resultId]);
      const cur = await c.query(`select weights from user_weight_profiles where user_id = $1 for update`, [userId]);
      const before: Record<string, number> = cur.rows[0]?.weights ?? {};
      if (!ins.rowCount) return { weights: before };      // feedback already counted: idempotent
      const after = recalibrate(before, fr.rows, rating);
      await c.query(
        `insert into user_weight_profiles (user_id, weights, sample_size) values ($1,$2,1)
         on conflict (user_id) do update set weights = $2, sample_size = user_weight_profiles.sample_size + 1, updated_at = now()`,
        [userId, JSON.stringify(after)]);
      return { weights: after };
    });
  }

  async deleteDerivedData(userId: string, includeAssessments = false) {
    const r = await this.db.query(`select app.delete_derived_data($1, $2) as r`, [userId, includeAssessments]);
    return r.rows[0].r;
  }

  /** exposed for tests / batch jobs */
  rescore(result: PairResult, weights: Record<string, number>) { return finalize(result.factors, weights); }
}
