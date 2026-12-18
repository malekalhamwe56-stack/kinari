/**
 * Compatibility engine — PURE functions (no I/O) so behaviour is fully unit-testable.
 *
 * Principles
 *  - Only user-authorised, mutually visible data is compared. A sensitive optional field is used
 *    only if its owner's visibility lets the OTHER person see it (see `visibleTo`).
 *  - A factor exists only when BOTH sides supplied the data. We never fabricate or impute answers.
 *  - Scores are heuristic and explained; they are not a scientifically validated prediction.
 *  - Protected characteristics (gender, age, ethnicity, nationality, religion, ...) are never inputs.
 */

export const ALGORITHM_VERSION = 'kinari-compat-1.0.0';

export type Category = 'interests' | 'lifestyle' | 'relationship_goals' | 'communication' | 'personality' | 'activities';
export type Direction = 'shared' | 'similar' | 'different';
export type Vis = 'private' | 'matches' | 'everyone';

export interface CompatProfile {
  userId: string;
  interests: string[];                                  // interest slugs
  interestCategories: Record<string, string>;           // slug -> category
  languages: string[];
  lifestyle: Record<string, string>;                    // smoking | drinking | exercise ...
  modes: Array<'casual' | 'serious'>;
  intention?: string | null;
  values: string[];
  marriageTimeline?: string | null;  marriageVisibility: Vis;
  familyPlans?: string | null;       familyPlansVisibility: Vis;
  /** Questionnaire answers 1..5, present only if the user consented to personality-based matching. */
  personality?: Record<string, number> | null;
}

export interface QuestionMeta { key: string; dimension: string; weight: number }

export interface Factor {
  key: string;
  category: Category;
  score: number;            // 0..100
  weight: number;           // base weight before personalisation
  direction: Direction;
  evidence: Record<string, unknown>;   // only mutually-visible facts / dimension-level similarity
}

export interface PairResult {
  score: number;            // 0..100 (default weights)
  confidence: 'low' | 'medium' | 'high';
  factors: Factor[];
  inputHash?: string;
}

export const BASE_WEIGHTS: Record<string, number> = {
  'interests.overall': 3.0,
  'interests.travel': 1.0, 'interests.food': 0.8, 'interests.sport': 1.0, 'interests.culture': 1.0,
  'interests.intellectual': 1.0, 'interests.entertainment': 0.8,
  'activities.shared': 1.5,
  'relationship_goals.modes': 2.5,
  'relationship_goals.intention': 3.5,
  'relationship_goals.marriage_timeline': 2.0,
  'relationship_goals.family_plans': 2.0,
  'relationship_goals.values': 1.5,
  'communication.language': 1.5,
  'lifestyle.smoking': 1.0, 'lifestyle.drinking': 0.8, 'lifestyle.exercise': 0.8,
};

const DIM_CATEGORY: Record<string, Category> = {
  communication: 'communication', social: 'personality', lifestyle: 'lifestyle', emotional: 'personality',
  habits: 'lifestyle', relationship: 'relationship_goals', aspirations: 'relationship_goals', activities: 'activities',
};
const DIM_BASE_WEIGHT = 1.2;

const INTENT_ORDER: Record<string, number> = { casual: 0, dating: 1, long_term: 2, marriage: 3 };
const TIMELINE_ORDER: Record<string, number> = { within_1y: 0, '1_to_3y': 1, someday: 2 };
const ORDINAL: Record<string, string[]> = {
  smoking: ['never', 'rarely', 'sometimes', 'often'],
  drinking: ['never', 'rarely', 'sometimes', 'often'],
  exercise: ['never', 'rarely', 'sometimes', 'often'],
};

const clamp = (n: number, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, n));
const round = (n: number) => Math.round(n);
const intersect = <T>(a: T[], b: T[]) => a.filter((x) => b.includes(x));
const isWild = (v?: string | null) => v === 'open' || v === 'unsure' || v === 'prefer_not_to_say';

/** May `other` see this owner's field? (`matched` = the pair is already a match). */
export function visibleTo(vis: Vis, matched: boolean): boolean {
  return vis === 'everyone' || (vis === 'matches' && matched);
}

export function computePair(a: CompatProfile, b: CompatProfile, opts: {
  matched: boolean; questions?: QuestionMeta[]; minPersonalityOverlap?: number;
}): PairResult {
  const factors: Factor[] = [];
  const add = (f: Factor) => factors.push({ ...f, score: clamp(round(f.score)) });

  // ---- interests
  if (a.interests.length && b.interests.length) {
    const shared = intersect(a.interests, b.interests);
    const denom = Math.min(5, Math.max(1, Math.min(a.interests.length, b.interests.length)));
    add({ key: 'interests.overall', category: 'interests', score: 100 * Math.min(1, shared.length / denom),
          weight: BASE_WEIGHTS['interests.overall']!, direction: shared.length ? 'shared' : 'different',
          evidence: { shared } });
    for (const cat of ['travel', 'food', 'sport', 'culture', 'intellectual', 'entertainment'] as const) {
      const ac = a.interests.filter((i) => a.interestCategories[i] === cat);
      const bc = b.interests.filter((i) => b.interestCategories[i] === cat);
      if (!ac.length || !bc.length) continue;
      const sh = intersect(ac, bc);
      const union = new Set([...ac, ...bc]).size;
      add({ key: `interests.${cat}`, category: 'interests', score: 100 * (sh.length / union),
            weight: BASE_WEIGHTS[`interests.${cat}`]!, direction: sh.length ? 'shared' : 'different', evidence: { shared: sh } });
    }
    const act = (x: CompatProfile) => x.interests.filter((i) => ['hobby', 'activity'].includes(x.interestCategories[i] ?? ''));
    const aa = act(a), ba = act(b);
    if (aa.length && ba.length) {
      const sh = intersect(aa, ba);
      add({ key: 'activities.shared', category: 'activities', score: 100 * (sh.length / new Set([...aa, ...ba]).size),
            weight: BASE_WEIGHTS['activities.shared']!, direction: sh.length ? 'shared' : 'different', evidence: { shared: sh } });
    }
  }

  // ---- relationship goals
  if (a.modes.length && b.modes.length) {
    const sh = intersect(a.modes, b.modes);
    add({ key: 'relationship_goals.modes', category: 'relationship_goals', score: sh.length ? 100 : 20,
          weight: BASE_WEIGHTS['relationship_goals.modes']!, direction: sh.length ? 'shared' : 'different', evidence: { shared: sh } });
  }
  if (a.intention && b.intention) {
    let score: number;
    if (isWild(a.intention) || isWild(b.intention)) score = 80;
    else {
      const d = Math.abs((INTENT_ORDER[a.intention] ?? 1) - (INTENT_ORDER[b.intention] ?? 1));
      score = 100 - 35 * d;
    }
    add({ key: 'relationship_goals.intention', category: 'relationship_goals', score,
          weight: BASE_WEIGHTS['relationship_goals.intention']!,
          direction: a.intention === b.intention ? 'shared' : score >= 65 ? 'similar' : 'different',
          evidence: { a: a.intention, b: b.intention } });
  }
  // sensitive optional fields: need BOTH sides to be visible to the other party
  if (a.marriageTimeline && b.marriageTimeline && visibleTo(a.marriageVisibility, opts.matched) && visibleTo(b.marriageVisibility, opts.matched)) {
    const score = isWild(a.marriageTimeline) || isWild(b.marriageTimeline) ? 70
      : 100 - 30 * Math.abs((TIMELINE_ORDER[a.marriageTimeline] ?? 1) - (TIMELINE_ORDER[b.marriageTimeline] ?? 1));
    add({ key: 'relationship_goals.marriage_timeline', category: 'relationship_goals', score,
          weight: BASE_WEIGHTS['relationship_goals.marriage_timeline']!,
          direction: a.marriageTimeline === b.marriageTimeline ? 'shared' : score >= 65 ? 'similar' : 'different',
          evidence: { a: a.marriageTimeline, b: b.marriageTimeline } });
  }
  if (a.familyPlans && b.familyPlans && visibleTo(a.familyPlansVisibility, opts.matched) && visibleTo(b.familyPlansVisibility, opts.matched)
      && a.familyPlans !== 'prefer_not_to_say' && b.familyPlans !== 'prefer_not_to_say') {
    const x = a.familyPlans, y = b.familyPlans;
    let score: number;
    if (x === y) score = 100;
    else if (x === 'open' || y === 'open') score = 75;
    else if ((x === 'wants' && y === 'does_not_want') || (x === 'does_not_want' && y === 'wants')) score = 10;
    else if (x === 'has_children' || y === 'has_children') score = 80;
    else score = 50;
    add({ key: 'relationship_goals.family_plans', category: 'relationship_goals', score, weight: BASE_WEIGHTS['relationship_goals.family_plans']!,
          direction: x === y ? 'shared' : score >= 65 ? 'similar' : 'different', evidence: { a: x, b: y } });
  }
  if (a.values.length && b.values.length) {
    const sh = intersect(a.values, b.values);
    add({ key: 'relationship_goals.values', category: 'relationship_goals',
          score: 100 * Math.min(1, sh.length / Math.min(3, Math.min(a.values.length, b.values.length))),
          weight: BASE_WEIGHTS['relationship_goals.values']!, direction: sh.length ? 'shared' : 'different', evidence: { shared: sh } });
  }

  // ---- communication: a shared language
  if (a.languages.length && b.languages.length) {
    const sh = intersect(a.languages, b.languages);
    add({ key: 'communication.language', category: 'communication', score: sh.length ? 100 : 30,
          weight: BASE_WEIGHTS['communication.language']!, direction: sh.length ? 'shared' : 'different', evidence: { shared: sh } });
  }

  // ---- lifestyle (ordinal distance)
  for (const key of Object.keys(ORDINAL)) {
    const x = a.lifestyle[key], y = b.lifestyle[key];
    if (!x || !y) continue;
    const scale = ORDINAL[key]!;
    const i = scale.indexOf(x), j = scale.indexOf(y);
    if (i < 0 || j < 0) continue;
    const d = Math.abs(i - j);
    add({ key: `lifestyle.${key}`, category: 'lifestyle', score: 100 - (100 / (scale.length - 1)) * d,
          weight: BASE_WEIGHTS[`lifestyle.${key}`]!, direction: d === 0 ? 'shared' : d === 1 ? 'similar' : 'different',
          evidence: { a: x, b: y } });
  }

  // ---- questionnaire (consented): similarity per dimension; raw answers are never exposed
  if (a.personality && b.personality && opts.questions) {
        const byDim = new Map<string, { num: number; den: number; n: number }>();
    for (const q of opts.questions) {
      const x = a.personality[q.key], y = b.personality[q.key];
      if (x == null || y == null) continue;
      const sim = 1 - Math.abs(x - y) / 4;                     // 1..5 scale
      const cur = byDim.get(q.dimension) ?? { num: 0, den: 0, n: 0 };
      cur.num += sim * q.weight; cur.den += q.weight; cur.n += 1;
      byDim.set(q.dimension, cur);
    }
    for (const [dim, v] of byDim) {
      if (v.n < 1) continue;
      const score = (100 * v.num) / v.den;
      add({ key: `personality.${dim}`, category: DIM_CATEGORY[dim] ?? 'personality', score, weight: DIM_BASE_WEIGHT,
            direction: score >= 85 ? 'shared' : score >= 60 ? 'similar' : 'different', evidence: { dimension: dim, questions: v.n } });
    }
  }

  return finalize(factors);
}

export function finalize(factors: Factor[], categoryWeights: Record<string, number> = {}): PairResult {
  const totalW = factors.reduce((s, f) => s + f.weight * (categoryWeights[f.category] ?? 1), 0);
  const score = totalW === 0 ? 0 : round(factors.reduce((s, f) => s + f.score * f.weight * (categoryWeights[f.category] ?? 1), 0) / totalW);
  const cats = new Set(factors.map((f) => f.category)).size;
  const confidence: PairResult['confidence'] =
    factors.length < 4 || cats < 2 ? 'low' : factors.length >= 8 && cats >= 4 ? 'high' : 'medium';
  return { score, confidence, factors };
}

/** Viewer-specific score: same factors, viewer's learned category weights. */
export function scoreForViewer(result: PairResult, categoryWeights: Record<string, number>): number {
  return finalize(result.factors, categoryWeights).score;
}

/** Category sub-scores for the compatibility screen (weighted mean per category). */
export function categoryBreakdown(factors: Factor[]): Record<string, { score: number; count: number }> {
  const out: Record<string, { num: number; den: number; count: number }> = {};
  for (const f of factors) {
    const c = (out[f.category] ??= { num: 0, den: 0, count: 0 });
    c.num += f.score * f.weight; c.den += f.weight; c.count += 1;
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { score: round(v.num / v.den), count: v.count }]));
}

/**
 * Feedback recalibration. rating +1 = "accurate / great match", -1 = "inaccurate / not my type".
 * Positive feedback strengthens categories where this pair scored high and weakens ones where it scored
 * low; negative feedback does the opposite. Bounded so no single signal can dominate.
 */
export function recalibrate(weights: Record<string, number>, factors: Factor[], rating: 1 | -1, lr = 0.05): Record<string, number> {
  const next = { ...weights };
  const byCat = categoryBreakdown(factors);
  for (const [cat, { score }] of Object.entries(byCat)) {
    const cur = next[cat] ?? 1;
    const delta = rating * lr * ((score - 50) / 50);
    next[cat] = clamp(cur * (1 + delta), 0.5, 1.5);
  }
  return next;
}

// -------------------------------------------------------------------- explanations
export interface Explanation {
  headline: { code: string; params: Record<string, unknown>; text: string };
  reasons: Array<{ code: string; params: Record<string, unknown>; text: string }>;
  differences: Array<{ code: string; params: Record<string, unknown>; text: string }>;
  topics: Array<{ code: string; params: Record<string, unknown>; text: string }>;
  disclaimer: { code: 'compat.disclaimer'; text: string };
}

const list = (xs: string[], max = 3) => xs.slice(0, max).join(', ');
const label = (slug: string) => slug.replace(/_/g, ' ');

/**
 * Deterministic explanation built ONLY from computed factors. Clients localise using `code` + `params`;
 * `text` is the English rendering. Nothing here can mention information that was not compared.
 */
export function explain(result: PairResult, score = result.score): Explanation {
  const reasons: Explanation['reasons'] = [];
  const differences: Explanation['differences'] = [];
  const topics: Explanation['topics'] = [];
  const f = (k: string) => result.factors.find((x) => x.key === k);

  const io = f('interests.overall');
  if (io && Array.isArray(io.evidence.shared) && (io.evidence.shared as string[]).length) {
    const shared = io.evidence.shared as string[];
    reasons.push({ code: 'compat.reason.shared_interests', params: { interests: shared }, text: `You both enjoy ${list(shared.map(label))}.` });
    topics.push({ code: 'compat.topic.shared_interest', params: { interest: shared[0] }, text: `Ask about their favourite thing about ${label(shared[0]!)}.` });
  }
  const act = f('activities.shared');
  if (act && (act.evidence.shared as string[]).length) {
    const shared = act.evidence.shared as string[];
    topics.push({ code: 'compat.topic.activity', params: { activity: shared[0] }, text: `Plan something around ${label(shared[0]!)} together.` });
  }
  const intent = f('relationship_goals.intention');
  if (intent) {
    if (intent.score >= 65) reasons.push({ code: 'compat.reason.similar_goals', params: {}, text: 'You are looking for similar things in a relationship.' });
    else differences.push({ code: 'compat.diff.goals', params: {}, text: 'You may be looking for different things in a relationship — worth talking about early.' });
  }
  const lang = f('communication.language');
  if (lang) {
    if (lang.score >= 65) reasons.push({ code: 'compat.reason.shared_language', params: { languages: lang.evidence.shared }, text: `You share a language (${list(lang.evidence.shared as string[])}).` });
    else differences.push({ code: 'compat.diff.language', params: {}, text: 'You may not share a first language; translation tools can help.' });
  }
  for (const k of ['smoking', 'drinking', 'exercise']) {
    const lf = f(`lifestyle.${k}`);
    if (!lf) continue;
    if (lf.score >= 65) reasons.push({ code: `compat.reason.lifestyle_${k}`, params: {}, text: `Your ${k} habits are similar.` });
    else differences.push({ code: `compat.diff.lifestyle_${k}`, params: {}, text: `Your ${k} habits differ.` });
  }
  for (const key of ['marriage_timeline', 'family_plans'] as const) {
    const g = f(`relationship_goals.${key}`);
    if (!g) continue;
    if (g.score >= 65) reasons.push({ code: `compat.reason.${key}`, params: {}, text: `You are aligned on ${label(key)}.` });
    else differences.push({ code: `compat.diff.${key}`, params: {}, text: `Your views on ${label(key)} differ — a respectful conversation can clarify expectations.` });
  }
  for (const pf of result.factors.filter((x) => x.key.startsWith('personality.'))) {
    const dim = String(pf.evidence.dimension);
    if (pf.score >= 75) reasons.push({ code: 'compat.reason.personality', params: { dimension: dim }, text: `Your ${dim} preferences are closely aligned.` });
    else if (pf.score < 50) differences.push({ code: 'compat.diff.personality', params: { dimension: dim }, text: `Your ${dim} preferences differ.` });
  }

  const n = reasons.length;
  const headline = n
    ? { code: 'compat.headline.reasons', params: { score, count: n },
        text: `Your compatibility is ${score}% based on ${n} thing${n === 1 ? '' : 's'} you have in common.` }
    : { code: 'compat.headline.limited', params: { score },
        text: `Your compatibility is ${score}%, based on limited shared information so far.` };
  return { headline, reasons, differences, topics,
           disclaimer: { code: 'compat.disclaimer', text: 'This is an estimate based on information you both chose to share. It is not a scientific prediction of relationship success.' } };
}
