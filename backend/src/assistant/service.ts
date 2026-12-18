import { z } from 'zod';
import type { Db } from '../db.js';
import { AppError, forbidden, notFound, unavailable } from '../errors.js';
import { AiBlockedError, AiQuotaError, AiUnavailableError } from '../ai/types.js';
import type { AiGateway } from '../ai/gateway.js';
import { moderateText, sanitizeForPrompt } from '../ai/moderation.js';
import { fallbackIcebreakers, type Fact, type Suggestion } from './fallback.js';
import { dataBlock, explainSystem, icebreakerSystem, improveBioSystem, replySystem, translateSystem, STYLES, type Style } from './prompts.js';

export interface SuggestionDto {
  id: string; kind: string; text: string; factIds: string[]; generic: boolean;
  /** Always true: the client must label these as AI suggestions and never send them automatically. */
  aiGenerated: true; source: 'ai' | 'rules';
}
export interface SuggestionBatch { sessionId: string; suggestions: SuggestionDto[]; degraded: boolean; notice?: string }

const JsonArray = z.array(z.object({ text: z.string().min(1).max(400), facts: z.array(z.string()).optional(), kind: z.string().optional() }));

function extractJson(text: string): unknown {
  const m = text.match(/[\[{][\s\S]*[\]}]/);
  if (!m) throw new Error('no json');
  return JSON.parse(m[0]);
}

export class AssistantService {
  constructor(private db: Db, private gateway: AiGateway) {}

  // ------------------------------------------------------------------ guards
  private async assertFlag() {
    const r = await this.db.query(`select enabled from feature_flags where key = 'ai_conversation_assistant'`);
    if (!r.rows[0]?.enabled) throw new AppError(503, 'FEATURE_DISABLED', 'The AI assistant is currently disabled');
  }
  private async assertConsent(userId: string, type: 'ai_processing' | 'ai_conversation_analysis') {
    const r = await this.db.query(`select app.has_consent($1, $2) as ok`, [userId, type]);
    if (!r.rows[0].ok) throw new AppError(403, 'CONSENT_REQUIRED', `Consent required: ${type}`, { consent: type });
  }
  /** Returns the other participant if (and only if) the user may use this conversation. */
  private async otherParty(userId: string, conversationId: string): Promise<string> {
    const r = await this.db.query(
      `select case when m.user_a = $1 then m.user_b else m.user_a end as other
         from conversation_members cm
         join conversations c on c.id = cm.conversation_id
         join matches m on m.id = c.match_id
        where cm.conversation_id = $2 and cm.user_id = $1 and m.unmatched_at is null
          and not app.is_blocked_between(m.user_a, m.user_b)`, [userId, conversationId]);
    if (!r.rowCount) throw notFound('conversation');
    return r.rows[0].other;
  }

  private async openSession(userId: string, conversationId: string, style: Style, language: string, ctx: boolean): Promise<string> {
    const r = await this.db.query(
      `insert into ai_conversation_sessions (user_id, conversation_id, style, language, context_consent)
       values ($1,$2,$3,$4,$5) returning id`, [userId, conversationId, style, language, ctx]);
    return r.rows[0].id;
  }

  private async persist(sessionId: string, userId: string, kind: string, items: Suggestion[], provider: string, model: string | null): Promise<SuggestionDto[]> {
    const out: SuggestionDto[] = [];
    for (const s of items) {
      const r = await this.db.query(
        `insert into ai_suggestions (session_id, user_id, kind, content, grounding, provider, model) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [sessionId, userId, kind, s.text, JSON.stringify(s.facts), provider, model]);
      out.push({ id: r.rows[0].id, kind, text: s.text, factIds: s.facts, generic: !!s.generic, aiGenerated: true, source: provider === 'rules' ? 'rules' : 'ai' });
    }
    return out;
  }

  // ------------------------------------------------------------------ icebreakers (grounded)
  /** Facts the viewer is entitled to see about the other person (via the privacy-masked card). */
  async buildFacts(userId: string, otherId: string, language: string): Promise<{ facts: Fact[]; labels: Record<string, string> }> {
    const cardR = await this.db.query(`select app.get_profile_card($1,$2) as c`, [userId, otherId]);
    const card = cardR.rows[0].c;
    if (!card) throw notFound('profile');
    const mine = await this.db.query(
      `select i.slug, i.labels from user_interests ui join interests i on i.id = ui.interest_id where ui.user_id = $1`, [userId]);
    const myLang = await this.db.query(`select languages from profiles where user_id = $1`, [userId]);
    const labelRows = await this.db.query(`select slug, labels from interests`);
    const labels: Record<string, string> = {};
    for (const r of labelRows.rows) labels[r.slug] = r.labels[language] ?? r.labels.en ?? r.slug;

    const mySlugs = new Set<string>(mine.rows.map((r) => r.slug));
    const theirs: string[] = card.interests ?? [];
    const facts: Fact[] = [];
    let n = 1;
    for (const s of theirs.filter((x) => mySlugs.has(x))) facts.push({ id: `f${n++}`, type: 'shared_interest', value: s });
    // user-written text is untrusted: anything that fails moderation is never sent to a model nor echoed back as a suggestion
    for (const p of (card.prompts ?? []).filter((x: { answer: string }) => moderateText(x.answer).ok).slice(0, 2)) {
      facts.push({ id: `f${n++}`, type: 'their_prompt', value: p.key, extra: sanitizeForPrompt(p.answer, 140) });
    }
    const sharedLang: string[] = (card.languages ?? []).filter((l: string) => (myLang.rows[0]?.languages ?? []).includes(l));
    if (sharedLang[0]) facts.push({ id: `f${n++}`, type: 'shared_language', value: sharedLang[0] });
    for (const s of theirs.filter((x) => !mySlugs.has(x)).slice(0, 3)) facts.push({ id: `f${n++}`, type: 'their_interest', value: s });
    if (card.profession && moderateText(card.profession).ok) facts.push({ id: `f${n++}`, type: 'their_profession', value: sanitizeForPrompt(card.profession, 60) });
    return { facts, labels };
  }

  async icebreakers(userId: string, conversationId: string, opts: { style: Style; language: string }): Promise<SuggestionBatch> {
    if (!STYLES.includes(opts.style)) throw new AppError(400, 'BAD_REQUEST', 'unknown style');
    await this.assertFlag();
    await this.assertConsent(userId, 'ai_processing');
    const other = await this.otherParty(userId, conversationId);
    const { facts, labels } = await this.buildFacts(userId, other, opts.language);
    const sessionId = await this.openSession(userId, conversationId, opts.style, opts.language, false);
    const label = (s: string) => labels[s] ?? s;
    const ids = new Set(facts.map((f) => f.id));

    const degrade = async (notice: string): Promise<SuggestionBatch> => {
      const items = fallbackIcebreakers(facts, opts.style, opts.language, label);
      return { sessionId, suggestions: await this.persist(sessionId, userId, 'icebreaker', items, 'rules', null), degraded: true, notice };
    };
    if (!facts.length) return degrade('limited_profile_info');   // nothing to ground on: only generic, claim-free questions

    try {
      const res = await this.gateway.complete({
        feature: 'icebreaker', userId, maxTokens: 500, temperature: 0.8,
        system: icebreakerSystem(opts.style, opts.language),
        messages: [{ role: 'user', content: dataBlock({ facts: facts.map((f) => ({ id: f.id, type: f.type, value: f.type === 'shared_interest' || f.type === 'their_interest' ? label(f.value) : (f.extra ?? f.value) })) }) }],
      });
      const parsed = JsonArray.parse(extractJson(res.text));
      // enforce grounding: every suggestion must cite known fact ids; drop anything else (never invent shared interests)
      const grounded: Suggestion[] = parsed
        .filter((p) => (p.facts?.length ?? 0) > 0 && p.facts!.every((f) => ids.has(f)) && moderateText(p.text).ok)
        .slice(0, 3).map((p) => ({ text: p.text, facts: p.facts! }));
      if (!grounded.length) return degrade('ai_output_rejected');
      return { sessionId, suggestions: await this.persist(sessionId, userId, 'icebreaker', grounded, res.provider, res.model), degraded: false };
    } catch (e) {
      if (e instanceof AiQuotaError) return degrade('ai_quota_reached');
      if (e instanceof AiUnavailableError || e instanceof AiBlockedError || e instanceof SyntaxError || e instanceof z.ZodError || (e as Error).message === 'no json') {
        return degrade('ai_unavailable');
      }
      throw e;
    }
  }

  // ------------------------------------------------------------------ reply suggestions (needs chat-context consent)
  async replies(userId: string, conversationId: string, opts: { style: Style; language: string }): Promise<SuggestionBatch> {
    await this.assertFlag();
    await this.assertConsent(userId, 'ai_processing');
    await this.assertConsent(userId, 'ai_conversation_analysis');
    await this.otherParty(userId, conversationId);
    const msgs = await this.db.query(
      `select sender_id, body from messages where conversation_id = $1 and deleted_at is null and body is not null and kind = 'text'
        order by created_at desc limit 10`, [conversationId]);
    const convo = msgs.rows.reverse().map((m) => ({ from: m.sender_id === userId ? 'me' : 'them', text: sanitizeForPrompt(m.body, 400) }));
    if (!convo.length) throw new AppError(409, 'NO_CONTEXT', 'There are no messages to reply to yet — try icebreakers instead');
    const sessionId = await this.openSession(userId, conversationId, opts.style, opts.language, true);
    try {
      const res = await this.gateway.complete({
        feature: 'reply', userId, maxTokens: 500, temperature: 0.8,
        system: replySystem(opts.style, opts.language), messages: [{ role: 'user', content: dataBlock({ conversation: convo }) }],
      });
      const parsed = JsonArray.parse(extractJson(res.text)).filter((p) => moderateText(p.text).ok).slice(0, 3);
      if (!parsed.length) return { sessionId, suggestions: [], degraded: true, notice: 'ai_output_rejected' };
      return { sessionId, suggestions: await this.persist(sessionId, userId, 'reply', parsed.map((p) => ({ text: p.text, facts: [] })), res.provider, res.model), degraded: false };
    } catch (e) { throw this.toApiError(e); }
  }

  // ------------------------------------------------------------------ translation (original always preserved)
  async translate(userId: string, input: { messageId?: string; text?: string; target: string }) {
    await this.assertFlag();
    await this.assertConsent(userId, 'ai_processing');
    let original = input.text ?? '';
    let conversationId: string | null = null;
    if (input.messageId) {
      const m = await this.db.query(
        `select m.body, m.conversation_id from messages m
           join conversation_members cm on cm.conversation_id = m.conversation_id and cm.user_id = $2
          where m.id = $1 and m.deleted_at is null`, [input.messageId, userId]);
      if (!m.rowCount || !m.rows[0].body) throw notFound('message');
      original = m.rows[0].body; conversationId = m.rows[0].conversation_id;
      await this.otherParty(userId, conversationId!);
    }
    if (!original.trim()) throw new AppError(400, 'BAD_REQUEST', 'nothing to translate');
    try {
      const res = await this.gateway.complete({
        feature: 'translate', userId, maxTokens: 700, temperature: 0.2,
        system: translateSystem(input.target), messages: [{ role: 'user', content: dataBlock({ text: sanitizeForPrompt(original, 1500) }) }],
      });
      const j = z.object({ translation: z.string(), detected: z.string().optional(), note: z.string().nullable().optional() }).parse(extractJson(res.text));
      return { original, translation: j.translation, detectedLanguage: j.detected ?? null, note: j.note ?? null, target: input.target, provider: res.provider, aiGenerated: true as const };
    } catch (e) { throw this.toApiError(e); }
  }

  async explainExpression(userId: string, text: string, language: string) {
    await this.assertFlag();
    await this.assertConsent(userId, 'ai_processing');
    try {
      const res = await this.gateway.complete({
        feature: 'explain_expression', userId, maxTokens: 250, temperature: 0.3,
        system: explainSystem(language), messages: [{ role: 'user', content: dataBlock({ text: sanitizeForPrompt(text, 300) }) }],
      });
      const j = z.object({ explanation: z.string() }).parse(extractJson(res.text));
      return { explanation: j.explanation, aiGenerated: true as const };
    } catch (e) { throw this.toApiError(e); }
  }

  async improveBio(userId: string, bio: string, language: string) {
    await this.assertFlag();
    await this.assertConsent(userId, 'ai_processing');
    try {
      const res = await this.gateway.complete({
        feature: 'profile_improve', userId, maxTokens: 500, temperature: 0.7,
        system: improveBioSystem(language), messages: [{ role: 'user', content: dataBlock({ text: sanitizeForPrompt(bio, 1000) }) }],
      });
      const alts = JsonArray.parse(extractJson(res.text)).filter((p) => moderateText(p.text).ok).slice(0, 2);
      return { alternatives: alts.map((a) => a.text), aiGenerated: true as const, note: 'Review before saving: nothing is applied automatically.' };
    } catch (e) { throw this.toApiError(e); }
  }

  // ------------------------------------------------------------------ usage tracking (there is NO auto-send path)
  async markUsed(userId: string, suggestionId: string, opts: { editedBeforeSend: boolean; sentMessageId?: string }) {
    if (opts.sentMessageId) {
      const m = await this.db.query(`select sender_id from messages where id = $1`, [opts.sentMessageId]);
      if (!m.rowCount || m.rows[0].sender_id !== userId) throw forbidden('NOT_YOUR_MESSAGE');
    }
    const r = await this.db.query(
      `update ai_suggestions set used_at = now(), edited_before_send = $3, sent_message_id = $4
        where id = $1 and user_id = $2 returning id`, [suggestionId, userId, opts.editedBeforeSend, opts.sentMessageId ?? null]);
    if (!r.rowCount) throw notFound('suggestion');
  }

  async feedback(userId: string, suggestionId: string, rating: 1 | -1, reason?: string) {
    const s = await this.db.query(`select 1 from ai_suggestions where id = $1 and user_id = $2`, [suggestionId, userId]);
    if (!s.rowCount) throw notFound('suggestion');
    await this.db.query(
      `insert into ai_feedback (suggestion_id, user_id, rating, reason) values ($1,$2,$3,$4) on conflict (suggestion_id, user_id) do update set rating = $3, reason = $4`,
      [suggestionId, userId, rating, reason ?? null]);
  }

  private toApiError(e: unknown): Error {
    if (e instanceof AiQuotaError) return new AppError(429, 'AI_QUOTA_EXCEEDED', 'Daily AI limit reached', { limit: e.limit, tier: e.tier });
    if (e instanceof AiUnavailableError) return unavailable('AI_UNAVAILABLE', 'The AI assistant is temporarily unavailable. Please try again shortly.', 20);
    if (e instanceof AiBlockedError) return new AppError(422, 'AI_OUTPUT_BLOCKED', 'The suggestion was blocked by safety checks. Try a different style.');
    if (e instanceof SyntaxError || e instanceof z.ZodError || (e as Error).message === 'no json') return unavailable('AI_BAD_OUTPUT', 'The assistant returned an unusable response. Please retry.', 5);
    return e as Error;
  }
}
