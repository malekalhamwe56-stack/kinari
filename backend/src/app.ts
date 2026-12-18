import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { z, ZodError, type ZodTypeAny } from 'zod';
import { AppError, mapPgError } from './errors.js';
import { uid } from './auth.js';
import { STYLES } from './assistant/prompts.js';
import { REPORT_CATEGORIES } from './safety/service.js';
import { AiQuotaError, AiUnavailableError } from './ai/types.js';
import type { Container } from './container.js';

const parse = <S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> => {
  const r = schema.safeParse(data);
  if (!r.success) throw new AppError(400, 'VALIDATION_FAILED', 'Invalid request', { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  return r.data;
};
const uuid = z.string().uuid();
const LANGS = z.enum(['en', 'ar', 'nl', 'fr', 'es', 'de', 'it', 'pt', 'tr']);

// rendition objects are stored without extensions; AVPlayer needs a correct Content-Type to play them
const MIME_BY_NAME: Record<string, string> = { mp4_720: 'video/mp4', mp4_480: 'video/mp4', poster: 'image/jpeg', thumb: 'image/jpeg' };
const MIME_BY_EXT: Record<string, string> = { mp4: 'video/mp4', mov: 'video/quicktime', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic' };

export async function buildApp(k: Container): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: k.cfg.LOG_LEVEL, redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-kinari-signature"]'] },
    trustProxy: true, bodyLimit: 256 * 1024,
    // request bodies are never logged (they contain messages, statements and identity data)
  });
  const messaging = k.messaging;

  await app.register(rateLimit, {
    global: true, max: k.cfg.RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute',
    keyGenerator: (req) => (req.headers.authorization ? `a:${req.headers.authorization.slice(-24)}` : `ip:${req.ip}`),
  });

  // --------------------------------------------------------------------------- CORS (admin dashboard only)
  // One exact origin, only for /v1/staff/*, no credentials/cookies (bearer tokens only). Nothing else is ever cross-origin.
  const adminOrigin = k.cfg.ADMIN_ORIGIN?.replace(/\/$/, '');
  app.addHook('onRequest', async (req, reply) => {
    if (!adminOrigin || !req.url.startsWith('/v1/staff/')) return;
    if (req.headers.origin !== adminOrigin) return;
    reply.header('Access-Control-Allow-Origin', adminOrigin).header('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      return reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS').header('Access-Control-Allow-Headers', 'Authorization,Content-Type')
        .header('Access-Control-Max-Age', '600').status(204).send();
    }
  });

  // --------------------------------------------------------------------------- errors
  app.setErrorHandler((err: any, req, reply) => {
    let e: AppError | null = null;
    if (err instanceof AppError) e = err;
    else if (err instanceof ZodError) e = new AppError(400, 'VALIDATION_FAILED', 'Invalid request');
    else if (err instanceof AiQuotaError) e = new AppError(429, 'AI_QUOTA_REACHED', 'Daily AI limit reached', { limit: err.limit, tier: err.tier });
    else if (err instanceof AiUnavailableError) e = new AppError(503, 'AI_UNAVAILABLE', 'AI is temporarily unavailable', { retryable: true, retryAfterSec: 30 });
    else if (err?.statusCode === 429) e = new AppError(429, 'RATE_LIMITED', 'Too many requests');
    else if (err?.statusCode && err.statusCode >= 400 && err.statusCode < 500) e = new AppError(err.statusCode, 'BAD_REQUEST', err.message);
    else e = mapPgError(err);
    if (!e) {
      req.log.error({ err: { message: err?.message, code: err?.code, stack: err?.stack } }, 'unhandled error');   // body never logged
      return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
    }
    if (e.details && typeof e.details.retryAfterSec === 'number') reply.header('retry-after', String(e.details.retryAfterSec));
    return reply.status(e.status).send({ error: { code: e.code, message: e.message, details: e.details } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));

  // --------------------------------------------------------------------------- health
  app.get('/healthz', { config: { rateLimit: false } }, async () => ({ ok: true }));
  app.get('/readyz', { config: { rateLimit: false } }, async (_req, reply) => {
    try { await k.db.ping(); return { ok: true }; } catch { return reply.status(503).send({ ok: false }); }
  });

  // --------------------------------------------------------------------------- webhooks (unauthenticated, signature-verified)
  await app.register(async (s) => {
    s.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      (req as any).rawBody = body;
      try { done(null, body ? JSON.parse(body as string) : {}); } catch (e) { done(e as Error); }
    });
    s.post('/v1/webhooks/verification', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req, reply) => {
      const out = await k.verification.handleWebhook((req as any).rawBody ?? '', req.headers as Record<string, string | undefined>);
      return reply.status(out.status).send({ result: out.result });
    });
    s.post('/v1/webhooks/apple', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { signedPayload } = parse(z.object({ signedPayload: z.string().min(20) }), req.body);
      const out = await k.billing.handleNotification(signedPayload);
      return reply.status(out.status).send({ result: out.result });
    });
  });

  // --------------------------------------------------------------------------- signed media (private object storage)
  await app.register(async (s) => {
    s.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 80 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    s.put('/media/*', { bodyLimit: 80 * 1024 * 1024, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const key = (req.params as any)['*'] as string;
      const v = k.signer.verify('PUT', key, req.query as Record<string, string>);
      if (!v.ok) return reply.status(v.reason === 'expired' ? 410 : 403).send({ error: { code: 'BAD_SIGNATURE', message: 'Upload link is invalid or expired' } });
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new AppError(400, 'EMPTY_UPLOAD', 'Empty upload');
      if (v.maxBytes && body.length > v.maxBytes) throw new AppError(413, 'TOO_LARGE', 'Upload exceeds the allowed size');
      if (v.contentType && (req.headers['content-type'] ?? '').split(';')[0]!.trim() !== v.contentType) throw new AppError(415, 'WRONG_CONTENT_TYPE', 'Content type does not match the upload link');
      await k.store.put(key, body);
      return reply.status(201).send({ ok: true });
    });
    s.get('/media/*', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req, reply) => {
      const key = (req.params as any)['*'] as string;
      const v = k.signer.verify('GET', key, req.query as Record<string, string>);
      if (!v.ok) return reply.status(v.reason === 'expired' ? 410 : 403).send({ error: { code: 'BAD_SIGNATURE', message: 'Link is invalid or expired' } });
      const st = await k.store.stat(key);
      if (!st) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      const data = await k.store.get(key);
      const base = key.split('/').pop()!.toLowerCase();
      const mime = MIME_BY_NAME[base] ?? MIME_BY_EXT[base.includes('.') ? base.split('.').pop()! : ''] ?? 'application/octet-stream';
      reply.header('content-type', mime)
           .header('cache-control', 'private, no-store').header('accept-ranges', 'bytes')
           .header('x-content-type-options', 'nosniff').header('content-disposition', 'inline');
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));   // AVPlayer requires byte ranges
      if (range && (range[1] || range[2])) {
        let start = range[1] ? Number(range[1]) : data.length - Number(range[2]);
        let end = range[1] && range[2] ? Number(range[2]) : data.length - 1;
        start = Math.max(0, start); end = Math.min(end, data.length - 1);
        if (start > end || start >= data.length) return reply.status(416).header('content-range', `bytes */${data.length}`).send();
        return reply.status(206).header('content-range', `bytes ${start}-${end}/${data.length}`).send(data.subarray(start, end + 1));
      }
      return reply.send(data);
    });
  });

  // --------------------------------------------------------------------------- authenticated API
  const authed = async (req: FastifyRequest) => k.auth.authenticate(req);
  const authedAllowRestricted = async (req: FastifyRequest) => k.auth.authenticate(req, { allowRestricted: true });
  const staff = (...roles: Array<'administrator' | 'moderator' | 'support_agent' | 'analyst'>) =>
    async (req: FastifyRequest) => { await k.auth.authenticate(req); await k.auth.requireStaff(req, roles); };

  // Routes a restricted (suspended/banned/deleting) user may still use: see own data, export it, appeal.
  await app.register(async (s) => {
    s.addHook('preHandler', authedAllowRestricted);
    s.get('/v1/me', async (req) => {
      const id = uid(req);
      const u = await k.db.query(`select id, status::text as status, status_reason, preferred_language, country_code, onboarding_state, deletion_requested_at from users where id = $1`, [id]);
      const ent = await k.billing.entitlements(id);
      const ver = await k.verification.status(id);
      // Current consent state (latest decision wins) so the app can show real toggles instead of guessing.
      const cs = (await k.db.query(`select app.has_consent($1,'ai_processing') as ai, app.has_consent($1,'ai_conversation_analysis') as conv`, [id])).rows[0];
      return { user: u.rows[0], entitlements: ent, verification: ver, consents: { aiProcessing: cs.ai, aiConversationAnalysis: cs.conv } };
    });
    s.post('/v1/privacy/export', { config: { rateLimit: { max: 3, timeWindow: '1 hour' } } }, async (req) => {
      const id = uid(req);
      const data = (await k.db.query(`select app.export_user_data($1) as d`, [id])).rows[0].d;
      await k.db.query(`select app.write_audit($1::uuid,'user','data_export','user',$2)`, [id, id]);
      return data;
    });
    s.post('/v1/privacy/delete-account', { config: { rateLimit: { max: 3, timeWindow: '1 hour' } } }, async (req) => {
      const body = parse(z.object({ confirm: z.literal('DELETE') }), req.body);
      void body;
      await k.db.query(`select app.request_account_deletion($1)`, [uid(req)]);
      return { status: 'deletion_requested', graceDays: 30, note: 'Your profile is hidden now. Data is erased after the grace period; contact support within it to cancel.' };
    });
    s.post('/v1/appeals', async (req) => {
      const b = parse(z.object({ statement: z.string().min(10).max(4000), caseId: uuid.optional() }), req.body);
      return k.safety.appeal(uid(req), b.statement, b.caseId);
    });
  });

  await app.register(async (s) => {
    s.addHook('preHandler', authed);

    // ----- consent (append-only; the latest row wins)
    s.post('/v1/consents', async (req) => {
      const b = parse(z.object({
        type: z.enum(['terms', 'privacy', 'biometric_verification', 'identity_document_processing', 'ai_processing', 'ai_conversation_analysis',
          'personality_assessment', 'analytics', 'marketing', 'precise_location', 'video_processing']),
        granted: z.boolean(), policyVersion: z.string().min(1).max(40),
      }), req.body);
      await k.db.query(`insert into user_consents (user_id, consent_type, granted, policy_version, source) values ($1,$2,$3,$4,'app')`, [uid(req), b.type, b.granted, b.policyVersion]);
      if (!b.granted && b.type === 'ai_processing') await k.compat.deleteDerivedData(uid(req), false);
      return { ok: true };
    });

    // ----- own profile, onboarding, photos (written as the user: RLS + column grants stay authoritative)
    s.get('/v1/me/profile', async (req) => k.profile.getOwn(uid(req)));
    s.put('/v1/me/profile', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
      const b = parse(z.object({
        firstName: z.string().trim().min(1).max(50).optional(), birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        gender: z.enum(['man', 'woman', 'non_binary', 'other']).optional(), bio: z.string().max(1000).nullable().optional(),
        city: z.string().max(80).nullable().optional(), countryCode: z.string().length(2).toUpperCase().optional(),
        languages: z.array(LANGS).max(9).optional(), education: z.string().max(80).nullable().optional(), profession: z.string().max(80).nullable().optional(),
        lifestyle: z.record(z.string().max(40), z.string().max(60)).optional(), preferredLanguage: LANGS.optional(),
        interests: z.array(z.string().regex(/^[a-z0-9_]{2,40}$/)).max(20).optional(),
        prompts: z.array(z.object({ key: z.string().max(60), answer: z.string().min(1).max(300) })).max(3).optional(),
        relationship: z.object({ modes: z.array(z.enum(['casual', 'serious'])).min(1), intention: z.enum(['casual', 'dating', 'long_term', 'marriage', 'open']).optional() }).optional(),
        discovery: z.object({ interestedIn: z.array(z.enum(['man', 'woman', 'non_binary', 'other'])).min(1), minAge: z.number().int().min(18).max(99), maxAge: z.number().int().min(18).max(99),
          maxDistanceKm: z.number().int().min(1).max(20000), mode: z.enum(['nearby', 'global', 'compatibility', 'serious', 'shared_interests']).optional() }).optional(),
        onboardingStep: z.number().int().min(1).max(14).optional(),
      }), req.body);
      await k.profile.save(uid(req), b);
      return { ok: true };
    });
    s.put('/v1/me/location', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
      const b = parse(z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }), req.body);
      await k.profile.setLocation(uid(req), b.lat, b.lon);
      return { ok: true, precision: 'approximate' };
    });
    s.put('/v1/me/privacy', async (req) => {
      const b = parse(z.object({ showAge: z.boolean(), showDistance: z.boolean(), showOnlineStatus: z.boolean(), discoverable: z.boolean(), incognito: z.boolean(),
        sendReadReceipts: z.boolean(), showTypingIndicator: z.boolean(), recordProfileVisits: z.boolean() }).partial(), req.body);
      await k.profile.setPrivacy(uid(req), b);
      return { ok: true };
    });
    s.post('/v1/me/onboarding/complete', async (req) => k.profile.completeOnboarding(uid(req)));
    s.post('/v1/photos', { config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req, reply) => {
      const b = parse(z.object({ position: z.number().int().min(0).max(8), contentType: z.string() }), req.body);
      return reply.status(201).send(await k.photos.createUpload(uid(req), b));
    });
    s.post('/v1/photos/:id/complete', { config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      return k.photos.complete(uid(req), id);
    });
    s.delete('/v1/photos/:id', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      await k.photos.remove(uid(req), id); return { ok: true };
    });

    // ----- discovery & swipes
    s.get('/v1/discovery', async (req) => {
      const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(40).optional() }), req.query);
      return k.discovery.page(uid(req), { limit: q.limit });
    });
    s.get('/v1/discovery/daily', async (req) => k.discovery.dailyConnections(uid(req)));
    s.get('/v1/likes/incoming', async (req) => k.discovery.incomingLikes(uid(req)));
    s.post('/v1/swipes', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
      const b = parse(z.object({ targetId: uuid, action: z.enum(['like', 'pass', 'super_like']) }), req.body);
      const r = await k.db.query(`select * from app.record_swipe($1,$2,$3)`, [uid(req), b.targetId, b.action]);
      const x = r.rows[0];
      return { matched: !!x.matched, matchId: x.match_id ?? null, conversationId: x.conversation_id ?? null };
    });
    s.post('/v1/swipes/rewind', async (req) => {
      const r = await k.db.query(`select app.rewind_last_pass($1) as target`, [uid(req)]);
      return { restoredId: r.rows[0].target };
    });
    s.delete('/v1/matches/:id', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const r = await k.db.query(`select app.unmatch($1,$2) as ok`, [uid(req), id]);
      return { unmatched: !!r.rows[0].ok };
    });
    s.post('/v1/boosts', async (req) => {
      const r = await k.db.query(`select app.activate_boost($1) as ends`, [uid(req)]);
      return { endsAt: r.rows[0].ends };
    });

    // ----- profiles & compatibility
    s.get('/v1/profiles/:id', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const me = uid(req);
      const card = (await k.db.query(`select app.get_profile_card($1,$2) as c`, [me, id])).rows[0].c;
      if (!card) throw new AppError(404, 'NOT_FOUND', 'profile not found');
      if (id !== me) {
        const incognito = (await k.db.query(`select incognito from privacy_settings where user_id = $1`, [me])).rows[0]?.incognito;
        if (!incognito) await k.db.query(`insert into profile_visits (visitor_id, visited_id) values ($1,$2) on conflict (visitor_id, visited_id) do update set visited_at = now()`, [me, id]);
      }
      return k.discovery.signCard(card);
    });
    s.get('/v1/profiles/:id/compatibility', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      return k.compat.getCompatibility(uid(req), id);
    });
    s.post('/v1/compatibility/:resultId/feedback', async (req) => {
      const { resultId } = parse(z.object({ resultId: uuid }), req.params);
      const b = parse(z.object({ rating: z.union([z.literal(1), z.literal(-1)]), reason: z.string().max(300).optional() }), req.body);
      return k.compat.submitFeedback(uid(req), resultId, b.rating, b.reason);
    });
    s.post('/v1/privacy/ai-data/delete', async (req) => {
      const b = parse(z.object({ includeAssessments: z.boolean().default(false) }), req.body ?? {});
      return k.compat.deleteDerivedData(uid(req), b.includeAssessments);
    });

    // ----- messaging
    s.get('/v1/conversations', async (req) => ({ conversations: await messaging.list(uid(req)) }));
    s.get('/v1/conversations/:id/messages', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const q = parse(z.object({ before: z.string().datetime().optional(), limit: z.coerce.number().int().min(1).max(100).optional() }), req.query);
      return messaging.messages(uid(req), id, q);
    });
    // Interest catalogue, localized on the server so the app never derives UI text from slugs. Unknown language falls back to English.
    s.get('/v1/catalog/interests', async (req) => {
      const q = parse(z.object({ lang: z.string().regex(/^[a-z]{2}$/).default('en') }), req.query);
      const r = await k.db.query(`select slug, category, coalesce(labels->>$1, labels->>'en', slug) as label from interests order by category, slug`, [q.lang]);
      return { interests: r.rows };
    });
    // Realtime: Server-Sent Events. IDs only; the client fetches content through the normal authorized endpoints.
    // Streams are capped at 15 minutes so an expired/revoked token cannot keep one open; clients reconnect with a fresh token.
    s.get('/v1/events', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
      const userId = uid(req);
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 3000\n\n: connected\n\n');
      let done = false;
      const finish = () => { if (done) return; done = true; clearInterval(keepAlive); clearTimeout(lifetime); unsubscribe(); try { res.end(); } catch { /* already closed */ } };
      const unsubscribe = k.realtime.subscribe(userId, { write: (chunk) => { if (!done) res.write(chunk); }, close: finish });
      const keepAlive = setInterval(() => { if (!done) res.write(': ka\n\n'); }, 25_000);
      const lifetime = setTimeout(finish, 15 * 60_000);
      req.raw.on('close', finish);
    });
    s.post('/v1/conversations/:id/messages', { config: { rateLimit: { max: 90, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ body: z.string().min(1).max(4000), clientMsgId: uuid, replyToId: uuid.optional(), language: LANGS.optional() }), req.body);
      const r = await messaging.send(uid(req), id, b);
      return reply.status(r.duplicate ? 200 : 201).send(r);
    });
    s.post('/v1/conversations/:id/read', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      await messaging.markRead(uid(req), id); return { ok: true };
    });
    s.patch('/v1/messages/:id', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ body: z.string().min(1).max(4000) }), req.body);
      return messaging.edit(uid(req), id, b.body);
    });
    s.delete('/v1/messages/:id', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      await messaging.remove(uid(req), id); return { ok: true };
    });

    // ----- AI conversation assistant (server side only; suggestions are never sent automatically)
    const aiLimit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
    const styleLang = z.object({ style: z.enum(STYLES).default('friendly'), language: LANGS.default('en') });
    s.post('/v1/conversations/:id/assistant/icebreakers', aiLimit, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(styleLang, req.body ?? {});
      return k.assistant.icebreakers(uid(req), id, b);
    });
    s.post('/v1/conversations/:id/assistant/replies', aiLimit, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(styleLang, req.body ?? {});
      return k.assistant.replies(uid(req), id, b);
    });
    s.post('/v1/assistant/translate', aiLimit, async (req) => {
      const b = parse(z.object({ messageId: uuid.optional(), text: z.string().min(1).max(2000).optional(), target: LANGS }).refine((x) => x.messageId || x.text, 'messageId or text is required'), req.body);
      return k.assistant.translate(uid(req), b);
    });
    s.post('/v1/assistant/explain', aiLimit, async (req) => {
      const b = parse(z.object({ text: z.string().min(1).max(1000), language: LANGS.default('en') }), req.body);
      return k.assistant.explainExpression(uid(req), b.text, b.language);
    });
    s.post('/v1/assistant/improve-bio', aiLimit, async (req) => {
      const b = parse(z.object({ bio: z.string().min(1).max(1000), language: LANGS.default('en') }), req.body);
      return k.assistant.improveBio(uid(req), b.bio, b.language);
    });
    s.post('/v1/assistant/suggestions/:id/used', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ editedBeforeSend: z.boolean(), sentMessageId: uuid.optional() }), req.body);
      return k.assistant.markUsed(uid(req), id, b);
    });
    s.post('/v1/assistant/suggestions/:id/feedback', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ rating: z.union([z.literal(1), z.literal(-1)]), reason: z.string().max(300).optional() }), req.body);
      return k.assistant.feedback(uid(req), id, b.rating, b.reason);
    });

    // ----- safety
    s.post('/v1/blocks', async (req) => {
      const b = parse(z.object({ userId: uuid }), req.body);
      await k.safety.block(uid(req), b.userId); return { ok: true };
    });
    s.delete('/v1/blocks/:id', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      await k.safety.unblock(uid(req), id); return { ok: true };
    });
    s.post('/v1/reports', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
      const b = parse(z.object({ reportedId: uuid, category: z.enum(REPORT_CATEGORIES), details: z.string().max(2000).optional(), conversationId: uuid.optional(), messageId: uuid.optional() }), req.body);
      return reply.status(201).send(await k.safety.report(uid(req), b));
    });

    // ----- identity verification
    s.get('/v1/verification/status', async (req) => k.verification.status(uid(req)));
    s.post('/v1/verification/start', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req) => {
      const b = parse(z.object({ kind: z.enum(['selfie', 'identity']), consentGiven: z.boolean() }), req.body);
      return k.verification.startSession(uid(req), b.kind, { consentGiven: b.consentGiven });
    });
    s.post('/v1/verification/appeal', async (req) => {
      const b = parse(z.object({ statement: z.string().min(10).max(2000), sessionId: uuid.optional() }), req.body);
      return k.verification.appeal(uid(req), b.statement, b.sessionId);
    });

    // ----- video introductions
    s.post('/v1/videos', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
      const b = parse(z.object({ contentType: z.string(), promptKey: z.string().max(60).optional(), caption: z.string().max(140).optional(), visibility: z.enum(['private', 'matches', 'everyone']).optional() }), req.body);
      return reply.status(201).send(await k.video.createUpload(uid(req), b));
    });
    s.post('/v1/videos/:id/complete', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ trim: z.object({ startMs: z.number().int().min(0), endMs: z.number().int().min(1) }).optional() }), req.body ?? {});
      return k.video.completeUpload(uid(req), id, b.trim);
    });
    s.get('/v1/videos/:id/playback', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const q = parse(z.object({ network: z.enum(['wifi', 'cellular', 'low']).optional() }), req.query);
      return k.video.playback(uid(req), id, q);
    });
    s.post('/v1/videos/:id/events', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ event: z.enum(['play', 'pause', 'complete', 'unmute', 'error']), watchMs: z.number().int().min(0).optional(), network: z.string().max(10).optional() }), req.body);
      await k.video.recordView(uid(req), id, b.event, b.watchMs, b.network); return { ok: true };
    });
    s.delete('/v1/videos/:id', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      await k.video.delete(uid(req), id); return { ok: true };
    });

    // ----- subscriptions (StoreKit 2 transactions are verified server-side; the client's word is never enough)
    s.get('/v1/billing/entitlements', async (req) => k.billing.entitlements(uid(req)));
    s.post('/v1/billing/transactions', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
      const b = parse(z.object({ signedTransaction: z.string().min(20).max(20000) }), req.body);
      return k.billing.verifyTransaction(uid(req), b.signedTransaction);
    });

    // ----- calls (LiveKit): the API authorises and mints short-lived room tokens only
    s.post('/v1/conversations/:id/calls', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ kind: z.enum(['audio', 'video']) }), req.body);
      return reply.status(201).send(await k.calls.start(uid(req), id, b.kind));
    });
    s.post('/v1/calls/:id/answer', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ accept: z.boolean() }), req.body);
      return k.calls.answer(uid(req), id, b.accept);
    });
    s.post('/v1/calls/:id/end', async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ reason: z.string().max(40).optional() }), req.body ?? {});
      return k.calls.end(uid(req), id, b.reason);
    });

    // ----- notifications & devices
    s.get('/v1/notifications', async (req) => {
      const r = await k.db.asUser(uid(req), async (c) => (await c.query(`select id, type, payload, read_at, created_at from notifications order by created_at desc limit 50`)).rows);
      return { notifications: r };
    });
    s.put('/v1/devices', async (req) => {
      const b = parse(z.object({ deviceId: z.string().min(8).max(100), apnsToken: z.string().max(200).optional(), appVersion: z.string().max(20).optional() }), req.body);
      await k.db.query(
        `insert into user_sessions (user_id, device_id, platform, apns_token, app_version) values ($1,$2,'ios',$3,$4)
         on conflict (user_id, device_id) do update set apns_token = excluded.apns_token, app_version = excluded.app_version, last_seen_at = now(), revoked_at = null`,
        [uid(req), b.deviceId, b.apnsToken ?? null, b.appVersion ?? null]);
      return { ok: true };
    });
  });

  // --------------------------------------------------------------------------- staff / admin (RBAC enforced on every route, every action audited)
  await app.register(async (s) => {
    const mod = staff('administrator', 'moderator');
    s.get('/v1/staff/me', { preHandler: staff('administrator', 'moderator', 'support_agent', 'analyst') }, async (req) => ({ roles: req.staffRoles }));
    s.get('/v1/staff/cases', { preHandler: mod }, async (req) => {
      const q = parse(z.object({ status: z.enum(['open', 'in_review', 'escalated', 'resolved', 'appealed']).default('open') }), req.query);
      return { cases: await k.safety.caseQueue(uid(req), q.status) };
    });
    s.get('/v1/staff/cases/:id', { preHandler: mod }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      return k.safety.caseDetail(uid(req), id);
    });
    s.post('/v1/staff/cases/:id/decision', { preHandler: mod }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ decision: z.enum(['no_action', 'warning', 'content_removed', 'suspended', 'banned']), reason: z.string().min(5).max(2000) }), req.body);
      await k.safety.decide(uid(req), id, b.decision, b.reason); return { ok: true };
    });
    s.post('/v1/staff/appeals/:id/decision', { preHandler: mod }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ outcome: z.enum(['upheld', 'overturned']), note: z.string().min(5).max(2000) }), req.body);
      await k.safety.decideAppeal(uid(req), id, b.outcome, b.note); return { ok: true };
    });
    s.get('/v1/staff/appeals', { preHandler: mod }, async () => ({
      appeals: (await k.db.query(`select id, user_id, case_id, status, created_at, left(statement, 400) as statement from appeals where status in ('open','in_review') order by created_at limit 100`)).rows }));
    s.get('/v1/staff/photos/pending', { preHandler: mod }, async () => ({ photos: await k.photos.pending() }));
    s.post('/v1/staff/photos/:id/decision', { preHandler: mod }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().max(500).optional() }), req.body);
      await k.photos.decide(uid(req), id, b.decision, b.reason); return { ok: true };
    });
    s.post('/v1/staff/videos/:id/decision', { preHandler: mod }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      const b = parse(z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().max(500).optional() }), req.body);
      await k.video.humanDecision(uid(req), id, b.decision, b.reason); return { ok: true };
    });
    s.get('/v1/staff/videos/:id/review', { preHandler: mod }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      return k.video.reviewPlayback(uid(req), id);
    });
    s.get('/v1/staff/videos/pending', { preHandler: mod }, async () => ({
      videos: (await k.db.query(`select id, user_id, caption, duration_ms, created_at from profile_videos where state = 'moderation' order by created_at limit 100`)).rows }));
    // queue of verifications the provider could not decide automatically: only state + risk level, never document or biometric data
    s.get('/v1/staff/verification/pending', { preHandler: mod }, async () => ({
      pending: (await k.db.query(`select user_id, risk_level, updated_at from verification_status where state = 'review_required' order by updated_at limit 100`)).rows }));
    s.post('/v1/staff/verification/:userId/decision', { preHandler: mod }, async (req) => {
      const { userId } = parse(z.object({ userId: uuid }), req.params);
      const b = parse(z.object({ decision: z.enum(['verified', 'failed']), note: z.string().min(5).max(1000) }), req.body);
      await k.verification.staffDecide(uid(req), userId, b.decision, b.note); return { ok: true };
    });

    // support agents: look up an account's status and subscription — never message content, evidence or identity data
    s.get('/v1/staff/support/users/:id', { preHandler: staff('administrator', 'support_agent') }, async (req) => {
      const { id } = parse(z.object({ id: uuid }), req.params);
      await k.safety.audit(uid(req), 'support_user_viewed', 'user', id);
      const u = await k.db.query(`select id, status::text as status, status_reason, created_at, last_active_at, preferred_language, country_code, deletion_requested_at from users where id = $1`, [id]);
      if (!u.rowCount) throw new AppError(404, 'NOT_FOUND', 'user not found');
      return { user: u.rows[0], entitlements: await k.billing.entitlements(id), verification: await k.verification.status(id) };
    });

    // administrators: audit trail, integrity check, flags, config, AI cost
    const admin = staff('administrator');
    s.get('/v1/staff/audit', { preHandler: staff('administrator') }, async (req) => {
      const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(100), targetType: z.string().max(40).optional() }), req.query);
      const r = await k.db.query(
        `select id, actor_id, actor_role, action, target_type, target_id, metadata, created_at from audit_logs
          where ($2::text is null or target_type = $2) order by id desc limit $1`, [q.limit, q.targetType ?? null]);
      return { entries: r.rows };
    });
    s.get('/v1/staff/audit/verify', { preHandler: admin }, async () => ({ intact: (await k.db.query(`select app.verify_audit_chain() as ok`)).rows[0].ok as boolean }));
    s.get('/v1/staff/flags', { preHandler: staff('administrator', 'analyst') }, async () => ({ flags: (await k.db.query(`select * from feature_flags order by key`)).rows }));
    s.put('/v1/staff/flags/:key', { preHandler: admin }, async (req) => {
      const { key } = parse(z.object({ key: z.string().regex(/^[a-z0-9_]{2,60}$/) }), req.params);
      const b = parse(z.object({ enabled: z.boolean(), rolloutPct: z.number().int().min(0).max(100).default(100) }), req.body);
      await k.db.query(`update feature_flags set enabled = $2, rollout_pct = $3, updated_by = $4, updated_at = now() where key = $1`, [key, b.enabled, b.rolloutPct, uid(req)]);
      await k.safety.audit(uid(req), 'feature_flag_changed', 'feature_flag', key, b);
      return { ok: true };
    });
    s.get('/v1/staff/ai/usage', { preHandler: staff('administrator', 'analyst') }, async () => {
      const r = await k.db.query(
        `select date_trunc('day', created_at)::date as day, provider, feature, count(*)::int as calls,
                sum(input_tokens)::bigint as input_tokens, sum(output_tokens)::bigint as output_tokens, sum(cost_micros)::bigint as cost_micros
           from ai_usage_records where created_at > now() - interval '30 days' group by 1,2,3 order by 1 desc, 6 desc`);
      return { usage: r.rows };
    });
    s.get('/v1/staff/metrics', { preHandler: staff('administrator', 'analyst') }, async () => {
      // aggregate counts only: analysts never see individual users' content
      const r = await k.db.query(
        `select (select count(*)::int from users where status = 'active') as active_users,
                (select count(*)::int from users where created_at > now() - interval '7 days') as signups_7d,
                (select count(*)::int from matches where created_at > now() - interval '7 days') as matches_7d,
                (select count(*)::int from moderation_cases where status = 'open') as open_cases,
                (select count(*)::int from subscriptions where status in ('active','in_grace')) as paying`);
      return r.rows[0];
    });
  });

  return app;
}
