/**
 * Rule-based scam / abuse signals for messages. ASSISTIVE ONLY: a hit records a risk signal and, past a threshold,
 * queues a case for a human. It never blocks a message silently, never suspends or bans anyone.
 * Patterns are intentionally conservative and are a starting point, not a complete anti-fraud system.
 */
export interface ScamSignal { signal: string; score: number }

const RULES: Array<{ signal: string; score: number; re: RegExp }> = [
  { signal: 'payment_request', score: 35, re: /\b(gift ?cards?|itunes card|google play card|wire transfer|western union|moneygram|send (me )?money|bitcoin|usdt|crypto wallet)\b/i },
  { signal: 'investment_pitch', score: 40, re: /\b(guaranteed (returns?|profit)|trading (platform|signals?)|forex|double your (money|investment)|investment opportunity)\b/i },
  { signal: 'move_off_platform', score: 20, re: /\b(whats ?app|telegram|signal app|snap ?chat|kik|wechat|text me at|my number is)\b|\+?\d[\d\s().-]{8,}\d/i },
  { signal: 'urgent_emergency', score: 25, re: /\b(emergency|hospital bills?|stranded|passport (was )?stolen|need (it )?urgently|customs fee)\b/i },
  { signal: 'external_link', score: 15, re: /https?:\/\/[^\s]+/i },
  { signal: 'sextortion_threat', score: 60, re: /\b(i will (leak|post|share) (your|the) (photos?|pics?|nudes?|videos?)|pay or (i|we) (will )?(leak|expose))\b/i },
];

export function scanText(text: string): ScamSignal[] {
  return RULES.filter((r) => r.re.test(text)).map((r) => ({ signal: r.signal, score: r.score }));
}
export const CASE_THRESHOLD = 60;
export function totalScore(signals: ScamSignal[]): number { return Math.min(100, signals.reduce((s, x) => s + x.score, 0)); }
