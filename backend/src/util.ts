import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256Hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest();
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

export function hmacHex(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

/** Constant-time string comparison (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Hash of the /24 (IPv4) or /48 (IPv6) prefix: lets us rate-limit/abuse-detect without storing raw IPs. */
export function ipPrefixHash(ip: string | undefined, salt: string): Buffer | null {
  if (!ip) return null;
  let prefix = ip;
  if (ip.includes('.')) prefix = ip.split('.').slice(0, 3).join('.');
  else if (ip.includes(':')) prefix = ip.split(':').slice(0, 3).join(':');
  return createHash('sha256').update(`${salt}|${prefix}`).digest();
}

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
export const uniq = <T>(xs: T[]) => [...new Set(xs)];
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function withTimeout<T>(p: Promise<T>, ms: number, label = 'operation'): Promise<T> {
  let t: NodeJS.Timeout;
  const timeout = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}
