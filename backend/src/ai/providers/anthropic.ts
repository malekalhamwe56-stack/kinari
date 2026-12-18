import type { AiProvider, AiRequest, AiResponse } from '../types.js';

/** Anthropic Messages API over plain fetch (no SDK dependency). Unverified without a real API key. */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';
  constructor(private apiKey?: string, private model?: string, private baseUrl = 'https://api.anthropic.com') {}
  isConfigured() { return !!this.apiKey && !!this.model; }

  async complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    const t0 = Date.now();
    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey!, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: this.model, max_tokens: req.maxTokens, temperature: req.temperature ?? 0.7,
        system: req.system, messages: req.messages,
      }),
    });
    if (!res.ok) throw new Error(`anthropic http ${res.status}`);        // body deliberately not logged (may echo user content)
    const j: any = await res.json();
    const text = (j.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    return {
      text, provider: this.name, model: j.model ?? this.model!, latencyMs: Date.now() - t0,
      usage: { inputTokens: j.usage?.input_tokens ?? 0, outputTokens: j.usage?.output_tokens ?? 0 },
    };
  }
}
