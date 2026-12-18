import { SignJWT } from 'jose';
import type { Db } from '../db.js';
import { AppError, forbidden, notFound, unavailable } from '../errors.js';
import type { Config } from '../config.js';

/**
 * 1:1 audio/video calls over LiveKit (WebRTC). The server only authorises and mints short-lived room tokens;
 * media never touches our API. UNVERIFIED against a real LiveKit server (needs LIVEKIT_URL/KEY/SECRET).
 */
export class CallService {
  constructor(private db: Db, private cfg: Pick<Config, 'LIVEKIT_URL' | 'LIVEKIT_API_KEY' | 'LIVEKIT_API_SECRET'>) {}
  isConfigured() { return !!(this.cfg.LIVEKIT_URL && this.cfg.LIVEKIT_API_KEY && this.cfg.LIVEKIT_API_SECRET); }

  private async token(identity: string, room: string, canPublish = true) {
    if (!this.isConfigured()) throw unavailable('CALLS_NOT_CONFIGURED', 'Calls are not available right now', 300);
    const jwt = await new SignJWT({ video: { room, roomJoin: true, canPublish, canSubscribe: true }, name: identity })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer(this.cfg.LIVEKIT_API_KEY!).setSubject(identity)
      .setNotBefore(Math.floor(Date.now() / 1000) - 5).setExpirationTime('10m').sign(new TextEncoder().encode(this.cfg.LIVEKIT_API_SECRET!));
    return { url: this.cfg.LIVEKIT_URL!, token: jwt, expiresInSec: 600 };
  }

  /** Callers must be matched (active match, not blocked). One live call per conversation. */
  async start(callerId: string, conversationId: string, kind: 'audio' | 'video') {
    const r = await this.db.query(
      `select m.user_a, m.user_b from conversations c join matches m on m.id = c.match_id
        where c.id = $1 and m.unmatched_at is null and $2 in (m.user_a, m.user_b) and not app.is_blocked_between(m.user_a, m.user_b)`, [conversationId, callerId]);
    if (!r.rowCount) throw notFound('conversation');
    const callee = r.rows[0].user_a === callerId ? r.rows[0].user_b : r.rows[0].user_a;
    const live = await this.db.query(`select 1 from calls where conversation_id = $1 and state in ('ringing','accepted') and created_at > now() - interval '2 hours'`, [conversationId]);
    if (live.rowCount) throw new AppError(409, 'CALL_IN_PROGRESS', 'A call is already in progress');
    const ins = await this.db.query(`insert into calls (conversation_id, caller_id, callee_id, kind, provider_room) values ($1,$2,$3,$4,'pending') returning id`, [conversationId, callerId, callee, kind]);
    const id = ins.rows[0].id as string; const room = `call_${id}`;
    await this.db.query(`update calls set provider_room = $2 where id = $1`, [id, room]);
    await this.db.query(`insert into notifications (user_id, type, payload, locale) select $1,'call',$2, preferred_language from users where id = $1`, [callee, JSON.stringify({ conversation_id: conversationId, call_id: id })]);
    return { callId: id, ...(await this.token(callerId, room)) };
  }

  async answer(userId: string, callId: string, accept: boolean) {
    const r = await this.db.query(`select * from calls where id = $1 and callee_id = $2`, [callId, userId]);
    if (!r.rowCount) throw notFound('call');
    const call = r.rows[0];
    if (call.state !== 'ringing') throw new AppError(409, 'CALL_NOT_RINGING', 'Call is no longer ringing');
    const ok = await this.db.query(`select 1 from conversations c join matches m on m.id = c.match_id where c.id = $1 and m.unmatched_at is null and not app.is_blocked_between(m.user_a, m.user_b)`, [call.conversation_id]);
    if (!ok.rowCount) throw forbidden('CALL_NOT_ALLOWED');
    if (!accept) { await this.db.query(`update calls set state = 'declined', ended_at = now(), end_reason = 'declined' where id = $1`, [callId]); return { state: 'declined' }; }
    await this.db.query(`update calls set state = 'accepted', answered_at = now() where id = $1`, [callId]);
    return { state: 'accepted', ...(await this.token(userId, call.provider_room)) };
  }

  async end(userId: string, callId: string, reason = 'hangup') {
    const r = await this.db.query(`update calls set state = case when state = 'ringing' and caller_id = $2 then 'cancelled' else 'ended' end, ended_at = now(), end_reason = $3
                                    where id = $1 and $2 in (caller_id, callee_id) and state in ('ringing','accepted') returning state`, [callId, userId, reason.slice(0, 40)]);
    if (!r.rowCount) throw notFound('call');
    return { state: r.rows[0].state };
  }

  /** Calls that rang for more than 60 s are marked missed (run by the worker). */
  async expireRinging(): Promise<number> {
    const r = await this.db.query(`update calls set state = 'missed', ended_at = now(), end_reason = 'timeout' where state = 'ringing' and created_at < now() - interval '60 seconds'`);
    return r.rowCount ?? 0;
  }
}
