import type { Db } from '../db.js';
import { pushText } from './messages.js';
import type { PushSender } from './apns.js';

/** Sends pending notifications to the user's active devices. At-least-once; stale tokens are revoked. */
export async function deliverPendingPushes(db: Db, sender: PushSender, batch = 100): Promise<{ sent: number; failed: number; skipped: number }> {
  const rows = (await db.query(
    `with picked as (
       select n.id from notifications n where n.push_sent_at is null and n.created_at > now() - interval '1 day'
        order by n.created_at limit $1 for update skip locked)
     update notifications n set push_sent_at = now() from picked where n.id = picked.id
     returning n.id, n.user_id, n.type, n.payload, n.locale`, [batch])).rows;
  let sent = 0; let failed = 0; let skipped = 0;
  for (const n of rows) {
    const text = pushText(n.type, n.locale);
    const devices = (await db.query(
      `select s.id, s.apns_token from user_sessions s join users u on u.id = s.user_id
        where s.user_id = $1 and s.revoked_at is null and s.apns_token is not null and u.status = 'active'`, [n.user_id])).rows;
    if (!text || !devices.length) { skipped++; continue; }
    for (const d of devices) {
      const data: Record<string, string> = { type: n.type };
      for (const key of ['conversation_id', 'match_id']) if (n.payload?.[key]) data[key] = String(n.payload[key]);
      const r = await sender.send(d.apns_token, { ...text, data }).catch(() => ({ ok: false, status: 0, invalidToken: false }));
      if (r.ok) sent++; else failed++;
      if ((r as any).invalidToken) await db.query(`update user_sessions set apns_token = null where id = $1`, [d.id]);
    }
  }
  return { sent, failed, skipped };
}
