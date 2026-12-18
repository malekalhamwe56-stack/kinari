export type AiFeature =
  | 'icebreaker' | 'reply' | 'translate' | 'explain_expression' | 'profile_improve' | 'compat_narrative';

export interface AiRequest {
  feature: AiFeature;
  system: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  maxTokens: number;
  temperature?: number;
  userId?: string;
}

export interface AiResponse {
  text: string;
  provider: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
}

/** Provider-independent contract. Credentials live in the provider instance (server env), never in the app. */
export interface AiProvider {
  readonly name: string;
  isConfigured(): boolean;
  complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse>;
}

export class AiUnavailableError extends Error {
  constructor(message: string, public readonly causes: Array<{ provider: string; error: string }> = []) { super(message); }
}
export class AiQuotaError extends Error {
  constructor(public readonly limit: number, public readonly tier: string) { super('AI usage limit reached'); }
}
export class AiBlockedError extends Error {
  constructor(public readonly reasons: string[]) { super('AI output blocked by moderation'); }
}
