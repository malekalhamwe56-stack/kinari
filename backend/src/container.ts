import path from 'node:path';
import type { Config } from './config.js';
import { createDb, type Db } from './db.js';
import { AiGateway } from './ai/gateway.js';
import { AnthropicProvider } from './ai/providers/anthropic.js';
import { OpenAiProvider } from './ai/providers/openai.js';
import { AssistantService } from './assistant/service.js';
import { CompatService } from './compat/service.js';
import { DiscoveryService } from './discovery/service.js';
import { BillingService } from './billing/service.js';
import { VerificationService, MockVerificationProvider, UnconfiguredVerificationProvider, type VerificationProvider } from './verification/service.js';
import { LocalObjectStore, MediaSigner, type ObjectStore } from './media/storage.js';
import { SupabaseObjectStore } from './media/supabase-store.js';
import { RealtimeHub } from './realtime/hub.js';
import { VideoService } from './video/service.js';
import { HumanOnlyModerator } from './video/moderation.js';
import { FfmpegProcessor } from './video/processor.js';
import { SafetyService } from './safety/service.js';
import { Authenticator } from './auth.js';
import { CallService } from './calls/livekit.js';
import { PhotoService } from './photos/service.js';
import { ProfileService } from './profile/service.js';
import { MessagingService } from './messaging/service.js';
import type { AiProvider } from './ai/types.js';

export interface Container {
  cfg: Config; db: Db; auth: Authenticator; signer: MediaSigner; store: ObjectStore;
  compat: CompatService; discovery: DiscoveryService; assistant: AssistantService; gateway: AiGateway;
  billing: BillingService; verification: VerificationService; video: VideoService; safety: SafetyService; calls: CallService; photos: PhotoService; profile: ProfileService; messaging: MessagingService; realtime: RealtimeHub;
}

export function buildContainer(cfg: Config, overrides: Partial<{ db: Db; providers: AiProvider[]; verification: VerificationProvider; store: ObjectStore }> = {}): Container {
  const db = overrides.db ?? createDb(cfg.DATABASE_URL, { setRole: cfg.DB_SET_ROLE });
  const signer = new MediaSigner(cfg.MEDIA_SIGNING_SECRET, cfg.MEDIA_BASE_URL);
  const store = overrides.store ?? (cfg.MEDIA_BACKEND === 'supabase'
    ? new SupabaseObjectStore(cfg.SUPABASE_URL!, cfg.SUPABASE_SERVICE_ROLE_KEY!, cfg.MEDIA_BUCKET)
    : new LocalObjectStore(path.resolve(cfg.MEDIA_LOCAL_DIR)));
  const providers = overrides.providers ?? [new AnthropicProvider(cfg.ANTHROPIC_API_KEY, cfg.ANTHROPIC_MODEL), new OpenAiProvider(cfg.OPENAI_API_KEY, cfg.OPENAI_MODEL)]
    .filter((p) => cfg.AI_PROVIDERS.split(',').map((s) => s.trim()).includes(p.name) && p.isConfigured());
  const gateway = new AiGateway(db, providers, { timeoutMs: cfg.AI_TIMEOUT_MS });
  const compat = new CompatService(db);
  const verificationProvider = overrides.verification ?? (cfg.VERIFICATION_PROVIDER === 'mock'
    ? new MockVerificationProvider(cfg.VERIFICATION_WEBHOOK_SECRET, cfg.VERIFICATION_WEBHOOK_TOLERANCE_SEC)
    : new UnconfiguredVerificationProvider(cfg.VERIFICATION_PROVIDER));   // no real adapter exists yet: fail closed
  const roots = cfg.APPLE_ROOT_CA_PEM ? [cfg.APPLE_ROOT_CA_PEM.replace(/\\n/g, '\n')] : [];
  const safety = new SafetyService(db);
  return {
    cfg, db, signer, store, compat, gateway,
    auth: new Authenticator(db, cfg.SUPABASE_JWT_SECRET),
    discovery: new DiscoveryService(db, compat, signer),
    assistant: new AssistantService(db, gateway),
    billing: new BillingService(db, { bundleId: cfg.APPLE_BUNDLE_ID, rootCertsPem: roots, allowSandbox: cfg.APPLE_APP_STORE_ENV === 'Sandbox' }),
    verification: new VerificationService(db, verificationProvider),
    video: new VideoService(db, store, signer, new HumanOnlyModerator(), new FfmpegProcessor({ maxDurationMs: 30_000 })),
    safety,
    calls: new CallService(db, cfg),
    photos: new PhotoService(db, store, signer),
    profile: new ProfileService(db),
    messaging: new MessagingService(db, safety),
    realtime: new RealtimeHub(cfg.REALTIME_DATABASE_URL ?? cfg.DATABASE_URL, cfg.DB_SET_ROLE || null),
  };
}
