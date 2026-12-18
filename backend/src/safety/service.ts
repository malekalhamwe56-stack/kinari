import type { Db } from '../db.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { CASE_THRESHOLD, scanText, totalScore } from './scam.js';

export const REPORT_CATEGORIES = ['fake_profile', 'impersonation', 'harassment', 'explicit_content', 'scam', 'romance_scam',
  'sextortion', 'underage', 'stalking', 'spam', 'hate', 'violence', 'other'] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];
export type StaffRole = 'administrator' | 'moderator' | 'support_agent' | 'analyst';

export class SafetyService {
  constructor(private db: Db) {}

  async block(userId: string, targetId: string) {
    if (userId === targetId) throw new AppError(400, 'BAD_REQUEST', 'cannot block yourself');
    await this.db.tx(async (c) => {
      await c.query(`insert into blocks (blocker_id, blocked_id) values ($1,$2) on conflict do nothing`, [userId, targetId]);
      // blocking ends any match: the other person simply stops seeing the conversation
      await c.query(`update matches set unmatched_at = now(), unmatched_by = $1
                      where unmatched_at is null and user_a = least($1::uuid,$2::uuid) and user_b = greatest($1::uuid,$2::uuid)`, [userId, targetId]);
    });
  }
  async unblock(userId: string, targetId: string) {
    await this.db.query(`delete from blocks where blocker_id = $1 and blocked_id = $2`, [userId, targetId]);
  }

  async report(userId: string, input: { reportedId: string; category: ReportCategory; details?: string; conversationId?: string; messageId?: string }) {
    const r = await this.db.query(`select app.create_report($1,$2,$3,$4,$5,$6) as id`,
      [userId, input.reportedId, input.category, input.details ?? null, input.conversationId ?? null, input.messageId ?? null]);
    return { reportId: r.rows[0].id as string };
  }

  /** Called after a message is stored. Never throws into the send path. */
  async scanMessage(senderId: string, messageId: string, text: string | null): Promise<{ score: number; signals: string[] }> {
    try {
      if (!text) return { score: 0, signals: [] };
      const signals = scanText(text);
      if (!signals.length) return { score: 0, signals: [] };
      for (const s of signals) {
        await this.db.query(`insert into account_risk_signals (user_id, signal, score, detail) values ($1,$2,$3,$4)`,
          [senderId, s.signal, s.score, JSON.stringify({ message_id: messageId })]);
      }
      // accumulate over the last 24h so a single link does not open a case but a pattern does
      const sum = (await this.db.query(
        `select coalesce(sum(score),0)::int as s from account_risk_signals where user_id = $1 and created_at > now() - interval '24 hours'`, [senderId])).rows[0].s as number;
      const score = Math.max(totalScore(signals), Math.min(100, sum));
      if (score >= CASE_THRESHOLD) {
        await this.db.query(
          `insert into moderation_cases (subject_user_id, source, priority, ai_signals)
           select $1, 'ai_flag', 2, $2 where not exists (
             select 1 from moderation_cases where subject_user_id = $1 and source = 'ai_flag' and status in ('open','in_review','escalated'))`,
          [senderId, JSON.stringify({ rule_signals: signals.map((s) => s.signal), score, assistive_only: true })]);
      }
      return { score, signals: signals.map((s) => s.signal) };
    } catch { return { score: 0, signals: [] }; }
  }

  async appeal(userId: string, statement: string, caseId?: string) {
    if (caseId) {
      const own = await this.db.query(`select 1 from moderation_cases where id = $1 and subject_user_id = $2`, [caseId, userId]);
      if (!own.rowCount) throw forbidden('NOT_YOUR_CASE');
    }
    const open = await this.db.query(`select 1 from appeals where user_id = $1 and status in ('open','in_review') and case_id is not distinct from $2`, [userId, caseId ?? null]);
    if (open.rowCount) throw new AppError(409, 'APPEAL_ALREADY_OPEN', 'You already have an open appeal for this');
    const r = await this.db.query(`insert into appeals (user_id, case_id, statement) values ($1,$2,$3) returning id`, [userId, caseId ?? null, statement]);
    return { appealId: r.rows[0].id as string };
  }

  // ---------------------------------------------------------------- staff
  async staffRoles(userId: string): Promise<StaffRole[]> {
    const r = await this.db.query(`select role::text from staff_roles where user_id = $1`, [userId]);
    return r.rows.map((x) => x.role as StaffRole);
  }

  async caseQueue(staffId: string, status = 'open', limit = 50) {
    await this.audit(staffId, 'queue_viewed', 'moderation_case', status);
    const r = await this.db.query(
      `select c.id, c.subject_user_id, c.source, c.priority, c.status, c.created_at, c.ai_signals,
              rp.category, rp.details, jsonb_array_length(rp.evidence) as evidence_items
         from moderation_cases c left join reports rp on rp.id = c.report_id
        where c.status = $1 order by c.priority, c.created_at limit $2`, [status, limit]);
    return r.rows;
  }

  async caseDetail(staffId: string, caseId: string) {
    const c = await this.db.query(
      `select c.*, rp.category, rp.details, rp.evidence, rp.reporter_id from moderation_cases c left join reports rp on rp.id = c.report_id where c.id = $1`, [caseId]);
    if (!c.rowCount) throw notFound('case');
    await this.audit(staffId, 'case_viewed', 'moderation_case', caseId);     // viewing sensitive evidence is itself audited
    const prior = await this.db.query(
      `select id, decision, decided_at from moderation_cases where subject_user_id = $1 and id <> $2 and decision is not null order by decided_at desc limit 10`,
      [c.rows[0].subject_user_id, caseId]);
    return { case: c.rows[0], priorDecisions: prior.rows };
  }

  async decide(staffId: string, caseId: string, decision: string, reason: string) {
    await this.db.query(`select app.staff_decide_case($1,$2,$3,$4)`, [staffId, caseId, decision, reason]);
  }
  async decideAppeal(staffId: string, appealId: string, outcome: 'upheld' | 'overturned', note: string) {
    await this.db.query(`select app.decide_appeal($1,$2,$3,$4)`, [staffId, appealId, outcome, note]);
  }
  async audit(actor: string, action: string, targetType: string, targetId: string, meta: object = {}) {
    const role = (await this.staffRoles(actor))[0] ?? 'staff';
    await this.db.query(`select app.write_audit($1,$2,$3,$4,$5,$6)`, [actor, role, action, targetType, targetId, JSON.stringify(meta)]);
  }
}
