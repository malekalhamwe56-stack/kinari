import type { Db } from '../db.js';
import type { CompatService } from '../compat/service.js';
import { rank, type DiscoveryMode, type RankInput } from './ranking.js';
import type { MediaSigner } from '../media/storage.js';

export interface DiscoveryCard { card: any; compat?: { score: number; confidence: string; headline: string } | null; rank: number }

export class DiscoveryService {
  constructor(private db: Db, private compat: CompatService, private signer: MediaSigner, private now: () => Date = () => new Date()) {}

  /** Turns stored photo paths in a card into short-lived signed URLs (the DB never holds public URLs). */
  signCard(card: any) {
    const sign = (p: string) => this.signer.sign('GET', p, 600);
    return {
      ...card,
      photos: (card.photos ?? []).map((p: any) => ({ id: p.id, caption: p.caption, position: p.position, url: sign(p.path) })),
    };
  }

  async page(viewerId: string, opts: { limit?: number; withCompat?: boolean } = {}): Promise<{ cards: DiscoveryCard[]; mode: DiscoveryMode }> {
    const limit = Math.min(opts.limit ?? 20, 40);
    const pref = await this.db.query(`select mode, max_distance_km from discovery_preferences where user_id = $1`, [viewerId]);
    const mode: DiscoveryMode = pref.rows[0]?.mode ?? 'nearby';
    const pool = await this.db.query(`select * from app.discover_candidates($1, 200)`, [viewerId]);
    const inputs: RankInput[] = pool.rows.map((r) => ({
      candidateId: r.candidate_id, distanceM: r.distance_m, sharedInterests: r.shared_interests, verified: r.verified,
      lastActive: r.last_active, boosted: r.boosted, compat: null,
    }));
    // compatibility is expensive: score the top slice of a cheap first-pass ranking, then re-rank
    const first = rank(inputs, { viewerId, mode, now: this.now(), maxDistanceKm: pref.rows[0]?.max_distance_km ?? 50 });
    const head = first.slice(0, mode === 'compatibility' ? 40 : limit + 10);
    const compatById = new Map<string, { score: number; confidence: string; headline: string }>();
    if (opts.withCompat !== false) {
      await Promise.all(head.map(async (h) => {
        try {
          const v = await this.compat.getCompatibility(viewerId, h.candidateId);
          if (v.confidence !== 'low') compatById.set(h.candidateId, { score: v.score, confidence: v.confidence, headline: v.explanation.headline.text });
        } catch { /* a candidate that disappears mid-request is skipped */ }
      }));
    }
    const second = rank(head.map((h) => ({ ...h, compat: compatById.get(h.candidateId)?.score ?? null })),
      { viewerId, mode, now: this.now(), maxDistanceKm: pref.rows[0]?.max_distance_km ?? 50 }).slice(0, limit);
    const cards: DiscoveryCard[] = [];
    for (const [i, r] of second.entries()) {
      const card = (await this.db.query(`select app.get_profile_card($1,$2) as c`, [viewerId, r.candidateId])).rows[0].c;
      if (!card) continue;
      cards.push({ card: this.signCard(card), compat: compatById.get(r.candidateId) ?? null, rank: i });
    }
    // audit trail for the recommendation feedback loop (no content, just ids)
    if (cards.length) {
      await this.db.query(
        `insert into recommendation_history (user_id, candidate_id, source, rank, score) select $1, x.cid, $2, x.rk, x.sc
           from unnest($3::uuid[], $4::int[], $5::int[]) as x(cid, rk, sc)`,
        [viewerId, mode === 'nearby' ? 'nearby' : mode, cards.map((c) => c.card.user_id), cards.map((c) => c.rank), cards.map((c) => c.compat?.score ?? null)]);
    }
    return { cards, mode };
  }

  /** Finite, curated daily list (not an infinite scroll). Idempotent per day. */
  async dailyConnections(viewerId: string) {
    const day = this.now().toISOString().slice(0, 10);
    const existing = await this.db.query(`select candidate_id, rank, reasons from daily_connections where user_id = $1 and day = $2 order by rank`, [viewerId, day]);
    let rows = existing.rows;
    if (!rows.length) {
      const n = (await this.db.query(`select app.config_int('daily_connections_count', 8) as n`)).rows[0].n as number;
      const { cards } = await this.page(viewerId, { limit: n, withCompat: true });
      for (const [i, c] of cards.entries()) {
        await this.db.query(`insert into daily_connections (user_id, day, candidate_id, rank, reasons) values ($1,$2,$3,$4,$5) on conflict do nothing`,
          [viewerId, day, c.card.user_id, i, JSON.stringify({ compat: c.compat ?? null })]);
      }
      rows = (await this.db.query(`select candidate_id, rank, reasons from daily_connections where user_id = $1 and day = $2 order by rank`, [viewerId, day])).rows;
    }
    const cards = [];
    for (const r of rows) {
      const card = (await this.db.query(`select app.get_profile_card($1,$2) as c`, [viewerId, r.candidate_id])).rows[0].c;
      if (card) cards.push({ card: this.signCard(card), reasons: r.reasons, rank: r.rank });
    }
    return { day, cards, exhausted: true };    // explicitly finite
  }

  /** Premium: who liked me. Free users only learn the count (the paywall is enforced here, not in the client). */
  async incomingLikes(viewerId: string, limit = 50) {
    const tier = (await this.db.query(`select app.current_tier($1) as t`, [viewerId])).rows[0].t as string;
    const r = await this.db.query(
      `select l.from_user, l.created_at, 'like' as kind from likes l
        where l.to_user = $1 and not exists (select 1 from passes p where p.from_user = $1 and p.to_user = l.from_user)
          and not exists (select 1 from matches m where m.user_a = least($1::uuid, l.from_user) and m.user_b = greatest($1::uuid, l.from_user))
          and not exists (select 1 from blocks b where (b.blocker_id = $1 and b.blocked_id = l.from_user) or (b.blocker_id = l.from_user and b.blocked_id = $1))
        order by l.created_at desc limit $2`, [viewerId, limit]);
    if (tier === 'free') return { locked: true, count: r.rowCount, likes: [] as any[] };
    const likes = [];
    for (const row of r.rows) {
      const card = (await this.db.query(`select app.get_profile_card($1,$2) as c`, [viewerId, row.from_user])).rows[0].c;
      if (card) likes.push({ card: this.signCard(card), at: row.created_at });
    }
    return { locked: false, count: likes.length, likes };
  }
}
