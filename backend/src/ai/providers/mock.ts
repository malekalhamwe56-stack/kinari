import type { AiProvider, AiRequest, AiResponse } from '../types.js';

/** Scriptable provider for tests / local development. Never selectable in production config. */
export class MockProvider implements AiProvider {
  readonly name: string;
  calls: AiRequest[] = [];
  failTimes = 0;
  delayMs = 0;
  handler: (req: AiRequest) => string = () => '[]';
  constructor(name = 'mock') { this.name = name; }
  isConfigured() { return true; }

  async complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    this.calls.push(req);
    if (this.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
      });
    }
    if (this.failTimes > 0) { this.failTimes--; throw new Error(`${this.name} simulated outage`); }
    const text = this.handler(req);
    return { text, provider: this.name, model: `${this.name}-model`, latencyMs: this.delayMs,
             usage: { inputTokens: Math.ceil(JSON.stringify(req.messages).length / 4), outputTokens: Math.ceil(text.length / 4) } };
  }
}
