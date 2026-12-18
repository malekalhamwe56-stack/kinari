import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { categoryBreakdown, computePair, explain, recalibrate, scoreForViewer, visibleTo, type CompatProfile } from '../src/compat/engine.js';
import { CompatService } from '../src/compat/service.js';
import { ctx, grantConsent, makeMatch, mkUser, type Ctx } from './helpers.js';

const base = (o: Partial<CompatProfile>): CompatProfile => ({
  userId: 'x', interests: [], interestCategories: {}, languages: [], lifestyle: {}, modes: [], intention: null, values: [],
  marriageTimeline: null, marriageVisibility: 'private', familyPlans: null, familyPlansVisibility: 'private', personality: null, ...o,
});
const cats = { travel: 'travel', photography: 'hobby', hiking: 'activity', coffee: 'food', football: 'sport' };

describe('compat engine (pure)', () => {
  it('scores higher for more shared interests and similar goals; explains from real factors only', () => {
    const a = base({ interests: ['travel', 'photography', 'hiking'], interestCategories: cats, languages: ['en', 'nl'], modes: ['serious'], intention: 'long_term', lifestyle: { smoking: 'never' } });
    const b = base({ interests: ['travel', 'photography', 'coffee'], interestCategories: cats, languages: ['nl'], modes: ['serious'], intention: 'marriage', lifestyle: { smoking: 'never' } });
    const c = base({ interests: ['football'], interestCategories: cats, languages: ['fr'], modes: ['casual'], intention: 'casual', lifestyle: { smoking: 'often' } });
    const ab = computePair(a, b, { matched: false });
    const ac = computePair(a, c, { matched: false });
    expect(ab.score).toBeGreaterThan(ac.score + 25);
    const ex = explain(ab);
    expect(ex.reasons.map((r) => r.code)).toContain('compat.reason.shared_interests');
    expect(JSON.stringify(ex)).toMatch(/travel/); expect(JSON.stringify(ex)).not.toMatch(/football|hiking|coffee/); // nothing outside shared evidence
    expect(ex.disclaimer.text).toMatch(/not a scientific prediction/);
    expect(explain(ac).differences.length).toBeGreaterThan(0);
  });

  it('never fabricates: no data on either side => no factor; thin data => low confidence', () => {
    const r = computePair(base({ interests: ['travel'], interestCategories: cats }), base({}), { matched: false });
    expect(r.factors).toHaveLength(0); expect(r.score).toBe(0); expect(r.confidence).toBe('low');
    expect(explain(r).headline.code).toBe('compat.headline.limited');
  });

  it('private sensitive fields never influence the score; "matches" fields only after matching', () => {
    const mk = (vis: 'private' | 'matches' | 'everyone', tl: string) => base({ marriageTimeline: tl, marriageVisibility: vis, familyPlans: 'wants', familyPlansVisibility: vis, intention: 'marriage', interests: ['travel'], interestCategories: cats });
    const pairPrivate = computePair(mk('private', 'within_1y'), mk('private', 'someday'), { matched: false });
    expect(pairPrivate.factors.find((f) => f.key.includes('marriage_timeline'))).toBeUndefined();
    expect(pairPrivate.factors.find((f) => f.key.includes('family_plans'))).toBeUndefined();
    expect(computePair(mk('matches', 'within_1y'), mk('matches', 'someday'), { matched: false }).factors.some((f) => f.key.includes('marriage_timeline'))).toBe(false);
    expect(computePair(mk('matches', 'within_1y'), mk('matches', 'someday'), { matched: true }).factors.some((f) => f.key.includes('marriage_timeline'))).toBe(true);
    // one side private => not compared even if the other is public (otherwise the score would leak the private value)
    expect(computePair(mk('everyone', 'within_1y'), mk('private', 'someday'), { matched: true }).factors.some((f) => f.key.includes('marriage_timeline'))).toBe(false);
    expect(visibleTo('matches', false)).toBe(false); expect(visibleTo('everyone', false)).toBe(true);
  });

  it('personality dimensions compare similarity without exposing raw answers', () => {
    const qs = [
      { key: 'q1', dimension: 'communication', weight: 1 }, { key: 'q2', dimension: 'communication', weight: 1 },
      { key: 'q3', dimension: 'social', weight: 1 },
    ];
    const a = base({ personality: { q1: 5, q2: 5, q3: 1 } }); const b = base({ personality: { q1: 5, q2: 4, q3: 5 } });
    const r = computePair(a, b, { matched: false, questions: qs });
    const comm = r.factors.find((f) => f.key === 'personality.communication')!;
    const soc = r.factors.find((f) => f.key === 'personality.social')!;
    expect(comm.score).toBeGreaterThan(soc.score);
    expect(JSON.stringify(r.factors)).not.toMatch(/"q1"|"q3"/);
  });

  it('scores stay within 0..100 and are symmetric in the default weighting', () => {
    const a = base({ interests: ['travel', 'hiking'], interestCategories: cats, languages: ['en'], modes: ['serious'], intention: 'dating' });
    const b = base({ interests: ['travel'], interestCategories: cats, languages: ['en', 'de'], modes: ['serious', 'casual'], intention: 'long_term' });
    const ab = computePair(a, b, { matched: false }); const ba = computePair(b, a, { matched: false });
    expect(ab.score).toBe(ba.score);
    for (const f of ab.factors) { expect(f.score).toBeGreaterThanOrEqual(0); expect(f.score).toBeLessThanOrEqual(100); }
  });

  it('recalibration is monotonic, bounded and idempotent-safe', () => {
    const a = base({ interests: ['travel', 'photography'], interestCategories: cats, languages: ['en'], modes: ['casual'], intention: 'long_term' });
    const b = base({ interests: ['travel', 'photography'], interestCategories: cats, languages: ['fr'], modes: ['casual'], intention: 'long_term' });
    const r = computePair(a, b, { matched: false });
    let w: Record<string, number> = {};
    for (let i = 0; i < 40; i++) w = recalibrate(w, r.factors, 1);
    for (const v of Object.values(w)) { expect(v).toBeGreaterThanOrEqual(0.5); expect(v).toBeLessThanOrEqual(1.5); }
    const high = categoryBreakdown(r.factors);
    expect(w['interests']!).toBeGreaterThan(1);                       // category where the liked pair scored high is strengthened
    expect(w['communication']!).toBeLessThan(1);                      // category where it scored low is weakened
    let neg: Record<string, number> = {};
    for (let i = 0; i < 10; i++) neg = recalibrate(neg, r.factors, -1);
    expect(neg['interests']!).toBeLessThan(1);
    expect(high['interests']!.score).toBeGreaterThan(80);
    expect(scoreForViewer(r, w)).not.toBe(scoreForViewer(r, neg));
  });
});

let c: Ctx; let svc: CompatService;
beforeAll(() => { c = ctx(); svc = new CompatService(c.db); });
afterAll(async () => { await c.close(); });

describe('TEST 1 — AI compatibility (database + service)', () => {
  it('two users complete profiles + authorised assessments; backend scores and explains from actual shared info', async () => {
    const a = await mkUser(c, { name: 'Ana', interests: ['travel', 'photography', 'hiking'], languages: ['en', 'es'], modes: ['serious'], intention: 'long_term', lifestyle: { smoking: 'never', exercise: 'often' } });
    const b = await mkUser(c, { name: 'Ben', gender: 'man', interests: ['travel', 'photography', 'coffee'], languages: ['en'], modes: ['serious', 'casual'], intention: 'marriage', lifestyle: { smoking: 'never', exercise: 'sometimes' } });
    await grantConsent(c, a, 'personality_assessment'); await grantConsent(c, b, 'personality_assessment');
    for (const [uid, answers] of [[a, [5, 4, 5, 2, 4, 4]], [b, [5, 4, 4, 2, 5, 4]]] as const) {
      const as = await c.admin.query(`insert into personality_assessments (user_id, version, status, completed_at) values ($1,1,'completed',now()) returning id`, [uid]);
      const keys = ['comm_direct', 'comm_daily_contact', 'comm_deep_talk', 'social_crowds', 'life_routine', 'rel_commitment'];
      for (let i = 0; i < keys.length; i++) await c.admin.query(`insert into personality_answers (assessment_id, question_key, value) values ($1,$2,$3)`, [as.rows[0].id, keys[i], JSON.stringify(answers[i])]);
    }
    const v = await svc.getCompatibility(a, b);
    expect(v.score).toBeGreaterThan(70);
    expect(v.confidence).not.toBe('low');
    expect(v.factors.find((f) => f.key === 'interests.overall')!.evidence).toEqual({ shared: ['photography', 'travel'] });
    expect(v.factors.some((f) => f.key.startsWith('personality.'))).toBe(true);
    expect(v.explanation.reasons.length).toBeGreaterThan(0);
    expect(v.explanation.disclaimer.text).toMatch(/not a scientific/);
    // the same pair seen from the other side is cached, not recomputed
    const again = await svc.getCompatibility(b, a);
    expect(again.cached).toBe(true); expect(again.resultId).toBe(v.resultId);
    // stored with a version and timestamp
    const row = await c.admin.query('select algorithm_version, computed_at from compatibility_results where id = $1', [v.resultId]);
    expect(row.rows[0].algorithm_version).toMatch(/^kinari-compat-/); expect(row.rows[0].computed_at).toBeInstanceOf(Date);
  });

  it('without personality consent the questionnaire is not used', async () => {
    const a = await mkUser(c, { interests: ['travel'] }); const b = await mkUser(c, { interests: ['travel'] });
    for (const uid of [a, b]) {
      const as = await c.admin.query(`insert into personality_assessments (user_id, version, status, completed_at) values ($1,1,'completed',now()) returning id`, [uid]);
      await c.admin.query(`insert into personality_answers (assessment_id, question_key, value) values ($1,'comm_direct','5')`, [as.rows[0].id]);
    }
    const v = await svc.getCompatibility(a, b);
    expect(v.factors.some((f) => f.key.startsWith('personality.'))).toBe(false);
  });

  it('cache invalidates when inputs change; viewer weights personalise the score; feedback recalibrates once', async () => {
    const a = await mkUser(c, { interests: ['travel'], languages: ['en'], intention: 'dating' }); const b = await mkUser(c, { interests: ['travel'], languages: ['fr'], intention: 'dating' });
    const v1 = await svc.getCompatibility(a, b);
    expect((await svc.getCompatibility(a, b)).cached).toBe(true);
    await c.admin.query(`insert into user_interests (user_id, interest_id) select $1, id from interests where slug = 'coffee'`, [a]);
    await c.admin.query(`insert into user_interests (user_id, interest_id) select $1, id from interests where slug = 'coffee'`, [b]);
    const v2 = await svc.getCompatibility(a, b);
    expect(v2.cached).toBe(false); expect(v2.resultId).toBe(v1.resultId); // same row, refreshed
    const w1 = await svc.submitFeedback(a, v2.resultId, 1, 'great_match');
    const w1b = await svc.submitFeedback(a, v2.resultId, 1, 'great_match');   // duplicate feedback is ignored
    expect(w1b.weights).toEqual(w1.weights);
    const n = await c.admin.query('select sample_size from user_weight_profiles where user_id = $1', [a]);
    expect(n.rows[0].sample_size).toBe(1);
    await expect(svc.submitFeedback(await mkUser(c), v2.resultId, 1)).rejects.toThrow(/not found/);   // outsiders cannot rate a pair
  });

  it('refuses compatibility with blocked / hidden users and with yourself', async () => {
    const a = await mkUser(c); const b = await mkUser(c);
    await expect(svc.getCompatibility(a, a)).rejects.toThrow();
    await c.admin.query('insert into blocks (blocker_id, blocked_id) values ($1,$2)', [b, a]);
    await expect(svc.getCompatibility(a, b)).rejects.toThrow(/not found/);
  });

  it('privacy: deleting derived data removes results, factors, feedback and weights', async () => {
    const a = await mkUser(c, { interests: ['travel'] }); const b = await mkUser(c, { interests: ['travel'] });
    const v = await svc.getCompatibility(a, b); await svc.submitFeedback(a, v.resultId, 1);
    const out = await svc.deleteDerivedData(a);
    expect(out.compatibility_results).toBeGreaterThan(0);
    for (const t of ['compatibility_results', 'compatibility_factors', 'compatibility_feedback']) {
      const r = await c.admin.query(`select count(*)::int n from ${t} where ${t === 'compatibility_results' ? 'id' : 'result_id'} = $1`, [v.resultId]);
      expect(r.rows[0].n, t).toBe(0);
    }
    expect((await c.admin.query('select 1 from user_weight_profiles where user_id = $1', [a])).rowCount).toBe(0);
  });

  it('matched pairs may use "matches"-visible fields; the result differs from the unmatched view', async () => {
    const a = await mkUser(c, { interests: ['travel'], intention: 'marriage' }); const b = await mkUser(c, { interests: ['travel'], intention: 'marriage' });
    for (const u of [a, b]) {
      await c.admin.query(`update profiles set family_plans = 'wants', family_plans_visibility = 'matches' where user_id = $1`, [u]);
    }
    const before = await svc.getCompatibility(a, b);
    expect(before.factors.some((f) => f.key === 'relationship_goals.family_plans')).toBe(false);
    await makeMatch(c, a, b);
    const after = await svc.getCompatibility(a, b);
    expect(after.factors.some((f) => f.key === 'relationship_goals.family_plans')).toBe(true);
  });
});
