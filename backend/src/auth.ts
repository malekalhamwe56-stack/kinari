import { jwtVerify } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db.js';
import { AppError, forbidden } from './errors.js';
import type { StaffRole } from './safety/service.js';

declare module 'fastify' {
  interface FastifyRequest { userId?: string; userStatus?: string; staffRoles?: StaffRole[] }
}

export class Authenticator {
  private secret: Uint8Array;
  constructor(private db: Db, jwtSecret: string) { this.secret = new TextEncoder().encode(jwtSecret); }

  /** Verifies a Supabase-style HS256 access token and loads the account status (revoked/banned accounts are refused). */
  async authenticate(req: FastifyRequest, opts: { allowRestricted?: boolean } = {}): Promise<void> {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) throw new AppError(401, 'UNAUTHENTICATED', 'Missing bearer token');
    let sub: string | undefined;
    try {
      const { payload } = await jwtVerify(h.slice(7), this.secret, { algorithms: ['HS256'], audience: 'authenticated' });
      sub = payload.sub;
      if (payload.role !== 'authenticated') throw new Error('wrong role');   // service_role / anon tokens are never accepted here
    } catch { throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired token'); }
    if (!sub || !/^[0-9a-f-]{36}$/i.test(sub)) throw new AppError(401, 'INVALID_TOKEN', 'Invalid token subject');
    const r = await this.db.query(`select status::text as status from users where id = $1`, [sub]);
    if (!r.rowCount) throw new AppError(401, 'INVALID_TOKEN', 'Unknown account');
    const status = r.rows[0].status as string;
    if (!opts.allowRestricted && (status === 'banned' || status === 'suspended' || status === 'deleted')) {
      throw new AppError(403, 'ACCOUNT_RESTRICTED', 'This account is restricted', { status });
    }
    req.userId = sub; req.userStatus = status;
  }

  async requireStaff(req: FastifyRequest, roles: StaffRole[]): Promise<void> {
    if (!req.userId) throw new AppError(401, 'UNAUTHENTICATED');
    const r = await this.db.query(`select role::text from staff_roles where user_id = $1`, [req.userId]);
    const have = r.rows.map((x) => x.role as StaffRole);
    if (!have.some((x) => roles.includes(x))) throw forbidden('STAFF_ROLE_REQUIRED');
    req.staffRoles = have;
  }
}

export const uid = (req: FastifyRequest): string => { if (!req.userId) throw new AppError(401, 'UNAUTHENTICATED'); return req.userId; };
export type Reply = FastifyReply;
