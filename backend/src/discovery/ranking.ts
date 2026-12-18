import { sha256Hex } from '../util.js';

/**
 * Fair ranking. The ONLY inputs are behavioural/consented signals. There is intentionally no gender, age,
 * ethnicity, nationality, religion, orientation, disability or appearance field here, and a test pins the
 * exact key set so adding one is a deliberate, reviewed change.
 */
export interface RankInput {
  candidateId: string;
  distanceM: number | null;
  sharedInterests: number;
  verified: boolean;
  lastActive: Date | null;
  boosted: boolean;
  compat: number | null;         // 0..100 when the viewer has enough data + consent
}
export const RANK_INPUT_KEYS = ['boosted', 'candidateId', 'compat', 'distanceM', 'lastActive', 'sharedInterests', 'verified'] as const;

export type DiscoveryMode = 'nearby' | 'global' | 'compatibility' | 'serious' | 'shared_interests';

export interface RankContext { viewerId: string; mode: DiscoveryMode; now: Date; maxDistanceKm: number }
export interface Ranked extends RankInput { score: number }

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

export function scoreOne(i: RankInput, ctx: RankContext): number {
  const hoursIdle = i.lastActive ? (ctx.now.getTime() - i.lastActive.getTime()) / 3_600_000 : 24 * 30;
  const recency = clamp01(1 - hoursIdle / (24 * 14));                                 // active in the last 2 weeks
  const interests = clamp01(i.sharedInterests / 5);
  const prox = i.distanceM == null ? 0.3 : clamp01(1 - i.distanceM / (ctx.maxDistanceKm * 1000));
  const compat = i.compat == null ? 0.4 : i.compat / 100;                              // unknown is neutral-low, not punished to zero
  let w = { compat: 0.25, interests: 0.2, recency: 0.2, prox: 0.15, verified: 0.05 };
  if (ctx.mode === 'compatibility') w = { compat: 0.55, interests: 0.15, recency: 0.15, prox: 0.05, verified: 0.05 };
  if (ctx.mode === 'shared_interests') w = { compat: 0.1, interests: 0.55, recency: 0.2, prox: 0.1, verified: 0.05 };
  if (ctx.mode === 'global') w = { compat: 0.3, interests: 0.3, recency: 0.3, prox: 0, verified: 0.05 };
  if (ctx.mode === 'serious') w = { compat: 0.4, interests: 0.15, recency: 0.2, prox: 0.1, verified: 0.1 };
  let s = w.compat * compat + w.interests * interests + w.recency * recency + w.prox * prox + w.verified * (i.verified ? 1 : 0);
  if (i.boosted) s += 0.15;                                                            // bounded visibility lift, only while a boost is active
  // deterministic per-day jitter (±0.04) so the same few profiles do not dominate every session
  const day = ctx.now.toISOString().slice(0, 10);
  const jitter = (parseInt(sha256Hex(`${ctx.viewerId}|${i.candidateId}|${day}`).slice(0, 6), 16) / 0xffffff - 0.5) * 0.08;
  return s + jitter;
}

export function rank(inputs: RankInput[], ctx: RankContext): Ranked[] {
  return inputs.map((i) => ({ ...i, score: scoreOne(i, ctx) })).sort((a, b) => b.score - a.score || a.candidateId.localeCompare(b.candidateId));
}
