import { z } from 'zod';

const bool = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  LOG_LEVEL: z.string().default('info'),

  // --- database / auth (Supabase compatible)
  DATABASE_URL: z.string().min(1),
  DB_SET_ROLE: z.string().default('service_role'),
  REALTIME_DATABASE_URL: z.string().optional(), // DIRECT Postgres URL for LISTEN/NOTIFY (poolers in transaction mode cannot LISTEN); defaults to DATABASE_URL
  SUPABASE_JWT_SECRET: z.string().min(32),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(), // server only; never shipped to clients

  // --- admin dashboard: exact origin allowed to call /v1/staff/* from a browser (empty = CORS disabled)
  ADMIN_ORIGIN: z.string().url().optional().or(z.literal('').transform(() => undefined)),

  // --- media
  MEDIA_SIGNING_SECRET: z.string().min(32),
  MEDIA_BASE_URL: z.string().url().default('http://localhost:8080/media'),
  MEDIA_LOCAL_DIR: z.string().default('./.media'),
  MEDIA_BACKEND: z.enum(['local', 'supabase']).default('local'),
  MEDIA_BUCKET: z.string().default('kinari-private'),

  // --- identity verification
  VERIFICATION_PROVIDER: z.string().default('mock'),
  VERIFICATION_WEBHOOK_SECRET: z.string().min(16),
  VERIFICATION_WEBHOOK_TOLERANCE_SEC: z.coerce.number().default(300),

  // --- AI (server side only)
  AI_PROVIDERS: z.string().default('rules'), // ordered, comma separated: anthropic,openai,rules
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().optional(),
  AI_TIMEOUT_MS: z.coerce.number().default(8000),

  // --- Apple in-app purchase
  APPLE_BUNDLE_ID: z.string().default('app.kinari.ios'),
  APPLE_ROOT_CA_PEM: z.string().optional(), // PEM text of Apple Root CA G3 (supply from Apple PKI page)
  APPLE_APP_STORE_ENV: z.enum(['Sandbox', 'Production']).default('Sandbox'),

  // --- calls / push
  LIVEKIT_URL: z.string().optional(),
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  APNS_KEY_P8: z.string().optional(),
  APNS_KEY_ID: z.string().optional(),
  APNS_TEAM_ID: z.string().optional(),
  APNS_TOPIC: z.string().optional(),
  APNS_PRODUCTION: bool,

  // --- rate limiting (error tracking such as Sentry is NOT integrated yet: see docs/ROADMAP.md)
  RATE_LIMIT_PER_MINUTE: z.coerce.number().default(240),
});

export type Config = z.infer<typeof schema>;

/** Fails fast listing the *names* of invalid variables (never their values). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // `FOO=` in a .env file means "unset", not "an empty value that fails URL/length checks"
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const names = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid or missing environment variables: ${names}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production') {
    if (c.VERIFICATION_PROVIDER === 'mock') throw new Error('VERIFICATION_PROVIDER=mock is not allowed in production');
    if (c.MEDIA_BACKEND === 'local') throw new Error('MEDIA_BACKEND=local is not allowed in production');
  }
  if (c.MEDIA_BACKEND === 'supabase' && (!c.SUPABASE_URL || !c.SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error('Invalid or missing environment variables: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (required when MEDIA_BACKEND=supabase)');
  }
  return c;
}
