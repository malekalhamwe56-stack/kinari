import type { Db } from '../db.js';
import { AppError, notFound } from '../errors.js';
import type { SafetyService } from '../safety/service.js';

export interface MessageDto { id: string; conversationId: string; senderId: string; kind: string; body: string | null; replyToId: string | null; createdAt: string; editedAt: string | null; deleted: boolean }
const dto = (r: any): MessageDto => ({
  id: r.id, conversationId: r.conversation_id, senderId: r.sender_id, kind: r.kind, body: r.deleted_at ? null : r.body,
  replyToId: r.reply_to_id, createdAt: new Date(r.created_at).toISOString(), editedAt: r.edited_at ? new Date(r.edited_at).toISOString() : null, deleted: !!r.deleted_at,
});

/**
 * All reads/writes of conversations run AS THE USER (role `authenticated`), so Row Level Security is the
 * authority on who may read or post: the API cannot accidentally widen access.
 */
export class MessagingService {
  constructor(private db: Db, private safety: SafetyService) {}

  async list(userId: string, limit = 50) {
    const rows = await this.db.asUser(userId, async (c) => (await c.query(
      `select c.id, c.last_message_at, cm.last_read_at, cm.muted,
              (select case when m.user_a = $1 then m.user_b else m.user_a end from matches m where m.id = c.match_id) as other_id,
              (select count(*)::int from messages x where x.conversation_id = c.id and x.sender_id <> $1 and x.deleted_at is null
                  and (cm.last_read_at is null or x.created_at > cm.last_read_at)) as unread
         from conversations c join conversation_members cm on cm.conversation_id = c.id and cm.user_id = $1
        where exists (select 1 from matches m where m.id = c.match_id and m.unmatched_at is null)
        order by c.last_message_at desc nulls last limit $2`, [userId, limit])).rows);
    const out = [];
    for (const r of rows) {
      const card = (await this.db.query(`select app.get_profile_card($1,$2) as c`, [userId, r.other_id])).rows[0].c;
      if (!card) continue;                                 // counterpart is hidden / blocked / deleted: not listed
      out.push({ id: r.id, lastMessageAt: r.last_message_at, unread: r.unread, muted: r.muted,
                 with: { userId: r.other_id, firstName: card.first_name, verified: !!card.verified } });
    }
    return out;
  }

  async messages(userId: string, conversationId: string, opts: { before?: string; limit?: number } = {}) {
    const limit = Math.min(opts.limit ?? 50, 100);
    const rows = await this.db.asUser(userId, async (c) => (await c.query(
      `select * from messages where conversation_id = $1 and ($2::timestamptz is null or created_at < $2) order by created_at desc limit $3`,
      [conversationId, opts.before ?? null, limit])).rows);
    if (!rows.length) {
      const ok = await this.db.asUser(userId, async (c) => (await c.query(`select 1 from conversations where id = $1`, [conversationId])).rowCount);
      if (!ok) throw notFound('conversation');             // RLS hides conversations the caller is not in
    }
    return { messages: rows.reverse().map(dto), nextBefore: rows.length === limit ? new Date(rows[rows.length - 1]?.created_at ?? Date.now()).toISOString() : null };
  }

  async send(userId: string, conversationId: string, input: { body: string; clientMsgId: string; replyToId?: string; language?: string }) {
    const body = input.body.trim();
    if (!body) throw new AppError(400, 'BAD_REQUEST', 'Empty message');
    const row = await this.db.asUser(userId, async (c) => {
      const ins = await c.query(
        `insert into messages (conversation_id, sender_id, kind, body, reply_to_id, client_msg_id, language)
         values ($1,$2,'text',$3,$4,$5,$6) on conflict (conversation_id, sender_id, client_msg_id) do nothing returning *`,
        [conversationId, userId, body, input.replyToId ?? null, input.clientMsgId, input.language ?? null]);
      if (ins.rowCount) return { row: ins.rows[0], duplicate: false };
      return { row: (await c.query(`select * from messages where conversation_id = $1 and sender_id = $2 and client_msg_id = $3`, [conversationId, userId, input.clientMsgId])).rows[0], duplicate: true };
    });
    if (!row.duplicate) {
      // assistive safety scan, never blocks delivery and never throws into the send path
      void this.safety.scanMessage(userId, row.row.id, body);
    }
    return { message: dto(row.row), duplicate: row.duplicate };
  }

  async markRead(userId: string, conversationId: string) {
    await this.db.asUser(userId, async (c) => {
      await c.query(`update conversation_members set last_read_at = now() where conversation_id = $1 and user_id = $2`, [conversationId, userId]);
    });
  }

  async edit(userId: string, messageId: string, body: string) {
    const r = await this.db.asUser(userId, async (c) => (await c.query(`update messages set body = $2 where id = $1 and sender_id = $3 returning *`, [messageId, body.trim(), userId])).rows[0]);
    if (!r) throw notFound('message');
    return dto(r);
  }

  async remove(userId: string, messageId: string) {
    const r = await this.db.asUser(userId, async (c) => (await c.query(`update messages set deleted_at = now() where id = $1 and sender_id = $2 returning *`, [messageId, userId])).rows[0]);
    if (!r) throw notFound('message');
  }
}
