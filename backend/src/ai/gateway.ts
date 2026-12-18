import type { Db } from '../db.js';
import { sha256Hex, withTimeout } from '../util.js';
import { moderateText } from './moderation.js';
import {
  AiBlockedError, AiQuotaError, AiUnavailableError,
  type AiProvider, type AiRequest, type AiResponse,
} from './types.js';

interface Breaker { failures: number; openUntil: number }

export interface GatewayOptions {
  timeoutMs: number;
  breakerThreshold: number;
  breakerCooldownMs: number;
  now?: () => number;
}

/**
 * Central AI gateway: the ONLY place model calls originate. Provides provider ordering + fallback,
 * per-provider circuit breakers, timeouts, per-user daily quotas by plan, cost/usage recording,
 * monthly budget cut-off and output moderation. Providers are replaceable without touching callers.
 */
export class AiGateway {
  private breakers = new Map<string, Breaker>();
  private opts: GatewayOptions;

  constructor(private db: Db, private providers: AiProvider[], opts: Partial<GatewayOptions> = {}) {
    this.opts = { timeoutMs: 8000, breakerThreshold: 3, breakerCooldownMs: 30_000, ...opts };
  }

  private now() { return this.opts.now?.() ?? Date.now(); }

  async checkQuota(userId: string): Promise<void> {
    const r = await this.db.query(
      `select app.current_tier($1) as tier,
              (select count(*)::int from ai_usage_records where user_id = $1 and created_at > now() - interval '24 hours') as used`, [userId]);
    const tier: string = r.rows[0].tier;
    const key = tier === 'elite' ? 'ai_requests_per_day_elite' : tier === 'premium' ? 'ai_requests_per_day_premium' : 'ai_requests_per_day_free';
    const lim = await this.db.query(`select app.config_int($1, 10) as v`, [key]);
    if (r.rows[0].used >= lim.rows[0].v) throw new AiQuotaError(lim.rows[0].v, tier);
  }

  private async providerAllowed(p: AiProvider): Promise<boolean> {
    if (!p.isConfigured()) return false;
    const b = this.breakers.get(p.name);
    if (b && b.openUntil > this.now()) return false;
    const s = await this.db.query(`select enabled, monthly_budget_micros from ai_provider_settings where provider = $1`, [p.name]);
    if (s.rowCount && !s.rows[0].enabled) return false;
    const budget = s.rows[0]?.monthly_budget_micros as string | null | undefined;
    if (budget) {
      const spent = await this.db.query(
        `select coalesce(sum(cost_micros),0)::bigint as c from ai_usage_records where provider = $1 and created_at >= date_trunc('month', now())`, [p.name]);
      if (BigInt(spent.rows[0].c) >= BigInt(budget)) return false;
    }
    return true;
  }

  private async costMicros(provider: string, u: { inputTokens: number; outputTokens: number }): Promise<number> {
    const r = await this.db.query(`select value from system_config where key = 'ai_pricing'`);
    const price = r.rows[0]?.value?.[provider];   // {inPerMTokMicros, outPerMTokMicros}; unset => cost 0 (tracked as unknown)
    if (!price) return 0;
    return Math.round((u.inputTokens * price.inPerMTokMicros + u.outputTokens * price.outPerMTokMicros) / 1_000_000);
  }

  /** Throws AiQuotaError | AiUnavailableError | AiBlockedError. */
  async complete(req: AiRequest, opts: { moderate?: boolean; skipQuota?: boolean } = {}): Promise<AiResponse> {
    if (req.userId && !opts.skipQuota) await this.checkQuota(req.userId);
    const errors: Array<{ provider: string; error: string }> = [];
    const requestHash = sha256Hex(JSON.stringify([req.feature, req.system, req.messages])).slice(0, 32);

    for (const p of this.providers) {
      if (!(await this.providerAllowed(p))) continue;
      const ac = new AbortController();
      try {
        const res = await withTimeout(p.complete(req, ac.signal), this.opts.timeoutMs, `ai:${p.name}`).catch((e) => { ac.abort(); throw e; });
        this.breakers.delete(p.name);
        const verdict = opts.moderate === false ? { ok: true, reasons: [] } : moderateText(res.text);
        await this.record(req, res, errors.length ? 'fallback_used' : verdict.ok ? 'ok' : 'blocked_by_moderation', requestHash);
        if (!verdict.ok) throw new AiBlockedError(verdict.reasons);
        return res;
      } catch (e: any) {
        if (e instanceof AiBlockedError) throw e;
        const b = this.breakers.get(p.name) ?? { failures: 0, openUntil: 0 };
        b.failures += 1;
        if (b.failures >= this.opts.breakerThreshold) b.openUntil = this.now() + this.opts.breakerCooldownMs;
        this.breakers.set(p.name, b);
        errors.push({ provider: p.name, error: String(e?.message ?? e).slice(0, 120) });
        await this.db.query(
          `insert into ai_interactions (user_id, service, provider, status, request_hash) values ($1,$2,$3,$4,$5)`,
          [req.userId ?? null, this.service(req.feature), p.name, /timed out/.test(String(e?.message)) ? 'timeout' : 'error', requestHash]).catch(() => {});
      }
    }
    throw new AiUnavailableError('no AI provider available', errors);
  }

  private service(f: AiRequest['feature']) {
    return f === 'translate' || f === 'explain_expression' ? 'translation'
      : f === 'profile_improve' ? 'profile_assistant' : f === 'compat_narrative' ? 'compatibility' : 'conversation_assistant';
  }

  private async record(req: AiRequest, res: AiResponse, status: string, requestHash: string) {
    const cost = await this.costMicros(res.provider, res.usage);
    await this.db.query(
      `insert into ai_usage_records (user_id, feature, provider, model, input_tokens, output_tokens, cost_micros) values ($1,$2,$3,$4,$5,$6,$7)`,
      [req.userId ?? null, req.feature, res.provider, res.model, res.usage.inputTokens, res.usage.outputTokens, cost]);
    await this.db.query(
      `insert into ai_interactions (user_id, service, provider, model, status, request_hash, latency_ms) values ($1,$2,$3,$4,$5,$6,$7)`,
      [req.userId ?? null, this.service(req.feature), res.provider, res.model, status, requestHash, res.latencyMs]);
  }
}
