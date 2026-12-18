import pg from 'pg';

export type Queryable = { query: <R extends pg.QueryResultRow = any>(text: string, params?: unknown[]) => Promise<pg.QueryResult<R>> };

export interface Db {
  query: <R extends pg.QueryResultRow = any>(text: string, params?: unknown[]) => Promise<pg.QueryResult<R>>;
  /** Runs fn inside a transaction. */
  tx: <T>(fn: (c: pg.PoolClient) => Promise<T>) => Promise<T>;
  /**
   * Runs fn inside a transaction *as an end user* (role `authenticated` + JWT sub claim), so
   * Row Level Security applies exactly as it does for direct client access. Used by tests and
   * by any code path that must act with the caller's own privileges.
   */
  asUser: <T>(userId: string, fn: (c: pg.PoolClient) => Promise<T>) => Promise<T>;
  ping: () => Promise<void>;
  close: () => Promise<void>;
}

export function createDb(connectionString: string, opts: { setRole?: string | null; max?: number } = {}): Db {
  const role = opts.setRole === undefined ? 'service_role' : opts.setRole;
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    idleTimeoutMillis: 30_000,
    // Never run application queries as a superuser: drop to a role with explicit grants.
    options: role ? `-c role=${role}` : undefined,
  });
  pool.on('error', () => { /* idle client errors are surfaced on next use */ });

  const tx: Db['tx'] = async (fn) => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      try { await c.query('rollback'); } catch { /* ignore */ }
      throw e;
    } finally {
      c.release();
    }
  };

  return {
    query: (text, params) => pool.query(text, params as any[]),
    tx,
    asUser: (userId, fn) =>
      tx(async (c) => {
        await c.query('set local role authenticated');
        await c.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`, [userId]);
        return fn(c);
      }),
    ping: async () => { await pool.query('select 1'); },
    close: () => pool.end(),
  };
}
