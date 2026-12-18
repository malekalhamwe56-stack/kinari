import pg from 'pg';

/** What a client receives. IDs only: the client fetches content through authorized endpoints. */
export interface RealtimeEvent { type: 'message' | 'match'; data: Record<string, string> }
type Sink = { write: (chunk: string) => void; close: () => void };

const MAX_STREAMS_PER_USER = 5;

/**
 * Fans Postgres NOTIFY events out to per-user Server-Sent-Event streams.
 * - One dedicated LISTEN connection (must be a DIRECT connection: poolers in transaction mode do not support LISTEN).
 * - Delivery is best effort and at-most-once: clients must still fetch on (re)connect and keep a slow poll as a safety net.
 * - Reconnects with backoff if the LISTEN connection drops.
 */
export class RealtimeHub {
  private sinks = new Map<string, Set<Sink>>();
  private client: pg.Client | null = null;
  private stopped = false;
  private retry = 0;
  private timer: NodeJS.Timeout | null = null;
  connected = false;

  constructor(private connectionString: string, private role: string | null = 'service_role', private log: (msg: string) => void = () => {}) {}

  async start() { this.stopped = false; await this.connect(); }

  private async connect() {
    if (this.stopped) return;
    const c = new pg.Client({ connectionString: this.connectionString, options: this.role ? `-c role=${this.role}` : undefined });
    c.on('notification', (n) => { if (n.channel === 'kinari_events' && n.payload) this.dispatch(n.payload); });
    const lost = () => { if (this.client !== c) return; this.connected = false; this.client = null; this.scheduleReconnect(); };
    c.on('error', lost); c.on('end', lost);
    try {
      await c.connect(); await c.query('listen kinari_events');
      this.client = c; this.connected = true; this.retry = 0;
    } catch (e) {
      try { await c.end(); } catch { /* ignore */ }
      this.log(`realtime listen failed: ${(e as Error).message}`); this.scheduleReconnect();
    }
  }
  private scheduleReconnect() {
    if (this.stopped || this.timer) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.retry++, 6));
    this.timer = setTimeout(() => { this.timer = null; void this.connect(); }, delay); this.timer.unref?.();
  }

  private dispatch(payload: string) {
    let ev: any; try { ev = JSON.parse(payload); } catch { return; }
    if (!ev || (ev.type !== 'message' && ev.type !== 'match') || !Array.isArray(ev.to)) return;
    const { to, type, ...rest } = ev;
    const chunk = `event: ${type}\ndata: ${JSON.stringify(rest)}\n\n`;
    for (const uid of to) for (const s of this.sinks.get(String(uid)) ?? []) { try { s.write(chunk); } catch { /* the stream's own close handler cleans up */ } }
  }

  /** Registers a stream. The oldest stream of a user is closed when they exceed the per-user cap. Returns an unsubscribe function. */
  subscribe(userId: string, sink: Sink) {
    let set = this.sinks.get(userId); if (!set) this.sinks.set(userId, (set = new Set()));
    set.add(sink);
    while (set.size > MAX_STREAMS_PER_USER) { const oldest = set.values().next().value as Sink; set.delete(oldest); try { oldest.close(); } catch { /* ignore */ } }
    return () => { const s = this.sinks.get(userId); if (!s) return; s.delete(sink); if (!s.size) this.sinks.delete(userId); };
  }
  streamCount(userId?: string) { return userId ? this.sinks.get(userId)?.size ?? 0 : [...this.sinks.values()].reduce((a, s) => a + s.size, 0); }

  async stop() {
    this.stopped = true; if (this.timer) clearTimeout(this.timer);
    for (const set of this.sinks.values()) for (const s of set) { try { s.close(); } catch { /* ignore */ } }
    this.sinks.clear();
    const c = this.client; this.client = null; this.connected = false;
    if (c) { try { await c.end(); } catch { /* ignore */ } }
  }
}
