import type { AiProvider, AiRequest, AiResponse } from '../types.js';

/** OpenAI-compatible chat completions over fetch. Unverified without a real API key. */
export class OpenAiProvider implements AiProvider {
  readonly name = 'openai';
  constructor(private apiKey?: string, private model?: string, private baseUrl = 'https://api.openai.com') {}
  isConfigured() { return !!this.apiKey && !!this.model; }

  async complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    const t0 = Date.now();
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model: this.model, max_tokens: req.maxTokens, temperature: req.temperature ?? 0.7,
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      }),
    });
    if (!res.ok) throw new Error(`openai http ${res.status}`);
    const j: any = await res.json();
    return {
      text: j.choices?.[0]?.message?.content ?? '', provider: this.name, model: j.model ?? this.model!, latencyMs: Date.now() - t0,
      usage: { inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0 },
    };
  }
}
