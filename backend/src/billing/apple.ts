import { X509Certificate, verify as cryptoVerify } from 'node:crypto';

/**
 * Apple StoreKit 2 / App Store Server Notifications V2 signed payloads are ES256 JWS tokens whose header carries an
 * x5c certificate chain (leaf, intermediate, root). We NEVER trust the payload until:
 *   1. the chain is valid, each cert signed by the next, all within validity dates,
 *   2. the chain terminates in a pinned Apple Root CA (supplied via APPLE_ROOT_CA_PEM — Apple Root CA G3),
 *   3. the leaf carries Apple's receipt-signing OIDs (marker extensions) — checked when the root is Apple's,
 *   4. the JWS signature verifies with the leaf public key.
 * Without a pinned root the verifier refuses to run (fail closed).
 */
export class AppleJwsError extends Error { constructor(public readonly reason: string) { super(reason); } }

const b64u = (s: string) => Buffer.from(s, 'base64url');
const derToPem = (b64: string) => `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;

export interface VerifyOpts { rootCertsPem: string[]; now?: () => number; requireAppleOids?: boolean }

export function verifyAppleJws<T = Record<string, any>>(jws: string, opts: VerifyOpts): T {
  if (!opts.rootCertsPem.length) throw new AppleJwsError('no_pinned_root_ca');
  const parts = jws.split('.');
  if (parts.length !== 3) throw new AppleJwsError('malformed_jws');
  let header: any;
  try { header = JSON.parse(b64u(parts[0]!).toString()); } catch { throw new AppleJwsError('malformed_header'); }
  if (header.alg !== 'ES256') throw new AppleJwsError('unsupported_alg');
  if (!Array.isArray(header.x5c) || header.x5c.length < 2) throw new AppleJwsError('missing_x5c');

  const now = opts.now?.() ?? Date.now();
  const chain = header.x5c.map((c: string) => new X509Certificate(derToPem(c)));
  const roots = opts.rootCertsPem.map((p) => new X509Certificate(p));

  for (const cert of chain) {
    if (now < new Date(cert.validFrom).getTime() || now > new Date(cert.validTo).getTime()) throw new AppleJwsError('certificate_expired');
  }
  for (let i = 0; i < chain.length - 1; i++) {
    if (!chain[i].verify(chain[i + 1].publicKey)) throw new AppleJwsError('broken_chain');
    if (!chain[i + 1].ca) throw new AppleJwsError('issuer_not_ca');
  }
  const top = chain[chain.length - 1];
  const anchored = roots.some((r) => r.fingerprint256 === top.fingerprint256 || top.verify(r.publicKey));
  if (!anchored) throw new AppleJwsError('untrusted_root');
  if (opts.requireAppleOids !== false) {
    // Apple marks App Store signing certs with these proprietary extensions
    const LEAF_OID = Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x06, 0x0b, 0x01]); // 1.2.840.113635.100.6.11.1
    const INT_OID = Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x06, 0x02, 0x01]);  // 1.2.840.113635.100.6.2.1
    const hasLeafOid = chain[0].raw.includes(LEAF_OID);
    const hasIntOid = chain[1].raw.includes(INT_OID);
    if (!hasLeafOid || !hasIntOid) throw new AppleJwsError('missing_apple_oids');
  }
  const ok = cryptoVerify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: chain[0].publicKey, dsaEncoding: 'ieee-p1363' }, b64u(parts[2]!));
  if (!ok) throw new AppleJwsError('bad_signature');
  return JSON.parse(b64u(parts[1]!).toString()) as T;
}

// --------------------------------------------------------------------------- product catalogue
export interface ProductInfo { tier?: 'premium' | 'elite'; period?: 'monthly' | 'annual'; consumable?: { kind: 'super_like' | 'boost'; qty: number } }
export const PRODUCTS: Record<string, ProductInfo> = {
  'app.kinari.premium.monthly': { tier: 'premium', period: 'monthly' },
  'app.kinari.premium.annual':  { tier: 'premium', period: 'annual' },
  'app.kinari.elite.monthly':   { tier: 'elite',   period: 'monthly' },
  'app.kinari.elite.annual':    { tier: 'elite',   period: 'annual' },
  'app.kinari.superlikes.5':    { consumable: { kind: 'super_like', qty: 5 } },
  'app.kinari.superlikes.25':   { consumable: { kind: 'super_like', qty: 25 } },
  'app.kinari.boost.1':         { consumable: { kind: 'boost', qty: 1 } },
  'app.kinari.boost.5':         { consumable: { kind: 'boost', qty: 5 } },
};

export interface TransactionInfo {
  transactionId: string; originalTransactionId: string; bundleId: string; productId: string;
  purchaseDate: number; expiresDate?: number; type: string; environment: 'Sandbox' | 'Production' | 'Xcode';
  appAccountToken?: string; revocationDate?: number; revocationReason?: number; offerType?: number;
  price?: number; currency?: string;
}
export interface NotificationPayload {
  notificationType: string; subtype?: string; notificationUUID: string; signedDate: number;
  data?: { bundleId: string; environment: string; signedTransactionInfo?: string; signedRenewalInfo?: string; status?: number };
}
