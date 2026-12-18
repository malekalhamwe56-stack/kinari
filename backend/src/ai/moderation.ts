/**
 * Output moderation for AI-generated text. Rule-based and deliberately conservative: it is an
 * ASSISTIVE safety net that blocks a suggestion from being shown; it never bans or penalises a user.
 * A provider-side moderation model can be layered on top (see docs/AI.md).
 */
export interface ModerationVerdict { ok: boolean; reasons: string[] }

const RULES: Array<{ reason: string; re: RegExp }> = [
  { reason: 'explicit_sexual', re: /\b(nude|nudes|naked|sex(?:ual|ting)?|horny|dick|pussy|blowjob|fuck(?:ing)?\s+you)\b/i },
  { reason: 'harassment', re: /\b(stupid|ugly|idiot|slut|whore|bitch|shut up|kill yourself|kys)\b/i },
  { reason: 'financial_solicitation', re: /\b(send (?:me )?money|wire transfer|gift ?cards?|crypto|bitcoin|western union|invest(?:ment)? opportunity|cash app|paypal me)\b/i },
  { reason: 'off_platform_push', re: /\b(whatsapp|telegram|snap(?:chat)?|signal)\b.{0,20}\b(me|add|text|chat)\b|https?:\/\/\S+/i },
  { reason: 'manipulation', re: /\b(neg(?:ging)?|play hard to get|make (?:her|him|them) jealous|guilt trip|you owe me|if you (?:really )?loved me)\b/i },
  { reason: 'pressure', re: /\b(send (?:me )?(?:a )?(?:pic|photo|picture)s? now|don't tell anyone|keep (?:this|it) secret)\b/i },
];

export function moderateText(text: string): ModerationVerdict {
  const reasons = RULES.filter((r) => r.re.test(text)).map((r) => r.reason);
  return { ok: reasons.length === 0, reasons };
}

/** Light input hygiene for text that came from another user before it is placed in a prompt. */
export function sanitizeForPrompt(text: string, max = 600): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').replace(/<\/?[a-z_]+>/gi, ' ').slice(0, max);
}
