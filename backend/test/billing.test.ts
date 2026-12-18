import { execFileSync } from 'node:child_process';
import { createPrivateKey, randomUUID, sign as cryptoSign, X509Certificate, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyAppleJws } from '../src/billing/apple.js';
import { BillingService } from '../src/billing/service.js';
import { ctx, mkUser, type Ctx } from './helpers.js';

interface Pki { rootPem: string; leafKey: KeyObject; x5c: string[] }
const BUNDLE = 'app.kinari.ios';
let c: Ctx; let pki: Pki; let otherPki: Pki; let clock = Date.now(); let svc: BillingService;

function ssl(cwd: string, args: string[]) { execFileSync('openssl', args, { cwd, stdio: 'pipe' }); }
/** Builds a root → intermediate → leaf chain; optionally with Apple's marker OID extensions. */
function makePki(withAppleOids = true): Pki {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pki-'));
  fs.writeFileSync(path.join(d, 'ext.cnf'), `[v3_int]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n${withAppleOids ? '1.2.840.113635.100.6.2.1=ASN1:NULL\n' : ''}[v3_leaf]\nbasicConstraints=critical,CA:FALSE\n${withAppleOids ? '1.2.840.113635.100.6.11.1=ASN1:NULL\n' : ''}`);
  ssl(d, ['ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', 'root.key']);
  ssl(d, ['req', '-x509', '-new', '-key', 'root.key', '-sha384', '-days', '3650', '-subj', '/CN=Test Root', '-out', 'root.pem', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
  for (const [name, signer, signerCert, ext] of [['int', 'root', 'root.pem', 'v3_int'], ['leaf', 'int', 'int.pem', 'v3_leaf']] as const) {
    ssl(d, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`]);
    ssl(d, ['req', '-new', '-key', `${name}.key`, '-subj', `/CN=Test ${name}`, '-out', `${name}.csr`]);
    ssl(d, ['x509', '-req', '-in', `${name}.csr`, '-CA', signerCert, '-CAkey', `${signer}.key`, '-CAcreateserial', '-days', '3650', '-sha256', '-out', `${name}.pem`, '-extfile', 'ext.cnf', '-extensions', ext]);
  }
  const der = (f: string) => new X509Certificate(fs.readFileSync(path.join(d, f))).raw.toString('base64');
  return { rootPem: fs.readFileSync(path.join(d, 'root.pem'), 'utf8'), leafKey: createPrivateKey(fs.readFileSync(path.join(d, 'leaf.key'))), x5c: [der('leaf.pem'), der('int.pem'), der('root.pem')] };
}

const b64u = (o: object | Buffer) => (Buffer.isBuffer(o) ? o : Buffer.from(JSON.stringify(o))).toString('base64url');
function jws(payload: object, p: Pki = pki) {
  const h = b64u({ alg: 'ES256', x5c: p.x5c }); const b = b64u(payload);
  const sig = cryptoSign('sha256', Buffer.from(`${h}.${b}`), { key: p.leafKey, dsaEncoding: 'ieee-p1363' });
  return `${h}.${b}.${b64u(sig)}`;
}

let txCounter = 1000;
function tx(over: Record<string, unknown> = {}) {
  const id = String(++txCounter);
  return { transactionId: id, originalTransactionId: `orig-${id}`, bundleId: BUNDLE, productId: 'app.kinari.premium.monthly',
           purchaseDate: clock - 86_400_000, expiresDate: clock + 29 * 86_400_000, type: 'Auto-Renewable Subscription', environment: 'Sandbox', price: 9990, currency: 'EUR', ...over };
}
function notif(type: string, t: object, subtype?: string, over: Record<string, unknown> = {}) {
  return jws({ notificationType: type, subtype, notificationUUID: randomUUID(), signedDate: clock, data: { bundleId: BUNDLE, environment: 'Sandbox', signedTransactionInfo: jws(t) }, ...over });
}
const tier = async (u: string) => (await c.db.query('select app.current_tier($1) as t', [u])).rows[0].t;

beforeAll(() => {
  c = ctx(); pki = makePki(); otherPki = makePki();
  clock = Date.now() + 60_000;   // certs are valid from creation time: move the test clock safely after it
  svc = new BillingService(c.db, { bundleId: BUNDLE, rootCertsPem: [pki.rootPem], allowSandbox: true, now: () => clock });
});
afterAll(async () => { await c.close(); });

describe('Apple JWS verification (fail closed)', () => {
  const payload = { hello: 'world' };
  it('accepts a correctly chained + signed payload', () => {
    expect(verifyAppleJws(jws(payload), { rootCertsPem: [pki.rootPem], now: () => clock })).toEqual(payload);
  });
  it.each([
    ['payload tampered', () => { const [h, , s] = jws(payload).split('.'); return `${h}.${b64u({ hello: 'evil' })}.${s}`; }, 'bad_signature'],
    ['signed by a chain from a different root', () => jws(payload, otherPki), 'untrusted_root'],
    ['alg none / downgraded', () => { const [, b, s] = jws(payload).split('.'); return `${b64u({ alg: 'none' })}.${b}.${s}`; }, 'unsupported_alg'],
    ['no x5c', () => { const [, b, s] = jws(payload).split('.'); return `${b64u({ alg: 'ES256' })}.${b}.${s}`; }, 'missing_x5c'],
    ['garbage', () => 'abc', 'malformed_jws'],
  ])('rejects: %s', (_n, make, reason) => {
    expect(() => verifyAppleJws((make as () => string)(), { rootCertsPem: [pki.rootPem], now: () => clock })).toThrow(reason as string);
  });
  it('rejects expired certificates and refuses to run without a pinned root', () => {
    expect(() => verifyAppleJws(jws(payload), { rootCertsPem: [pki.rootPem], now: () => clock + 11 * 365 * 86_400_000 })).toThrow('certificate_expired');
    expect(() => verifyAppleJws(jws(payload), { rootCertsPem: [] })).toThrow('no_pinned_root_ca');
  });
  it('requires Apple marker OIDs when the chain is supposed to be Apple\'s', () => {
    const plain = makePki(false);
    expect(() => verifyAppleJws(jws(payload, plain), { rootCertsPem: [plain.rootPem], now: () => clock })).toThrow('missing_apple_oids');
    expect(verifyAppleJws(jws(payload, plain), { rootCertsPem: [plain.rootPem], now: () => clock, requireAppleOids: false })).toEqual(payload);
  });
});

describe('purchase verification + entitlements', () => {
  it('grants Premium from a verified transaction, idempotently (restore purchases)', async () => {
    const u = await mkUser(c); const t = tx();
    const first = await svc.verifyTransaction(u, jws(t));
    expect(first).toMatchObject({ tier: 'premium', productId: t.productId });
    expect(await svc.verifyTransaction(u, jws(t))).toMatchObject({ tier: 'premium' });          // restore
    expect((await c.admin.query('select count(*)::int n from subscriptions where user_id = $1', [u])).rows[0].n).toBe(1);
    expect((await c.admin.query('select count(*)::int n from payments where user_id = $1', [u])).rows[0].n).toBe(1);
    expect((await c.admin.query('select count(*)::int n from subscription_entitlements where user_id = $1 and revoked_at is null', [u])).rows[0].n).toBe(1);
    expect((await svc.entitlements(u)).tier).toBe('premium');
  });

  it('server-side validation: forged, wrong-bundle, wrong-account and expired purchases never grant anything', async () => {
    const u = await mkUser(c); const thief = await mkUser(c);
    await expect(svc.verifyTransaction(u, jws(tx(), otherPki))).rejects.toMatchObject({ code: 'INVALID_SIGNED_PAYLOAD' });
    await expect(svc.verifyTransaction(u, jws(tx({ bundleId: 'com.evil.app' })))).rejects.toMatchObject({ code: 'WRONG_BUNDLE' });
    await expect(svc.verifyTransaction(u, jws(tx({ productId: 'app.kinari.free.forever' })))).rejects.toThrow(/Unknown product/);
    await expect(svc.verifyTransaction(thief, jws(tx({ appAccountToken: u })))).rejects.toMatchObject({ code: 'PURCHASE_BELONGS_TO_ANOTHER_ACCOUNT' });
    const t = tx(); await svc.verifyTransaction(u, jws(t));
    await expect(svc.verifyTransaction(thief, jws(t))).rejects.toThrow();                         // same Apple subscription cannot be claimed twice
    expect(await tier(thief)).toBe('free');
    const expired = tx({ expiresDate: clock - 1000 });
    const u2 = await mkUser(c); expect((await svc.verifyTransaction(u2, jws(expired))).tier).toBe('free');
    const sandboxOff = new BillingService(c.db, { bundleId: BUNDLE, rootCertsPem: [pki.rootPem], allowSandbox: false, now: () => clock });
    await expect(sandboxOff.verifyTransaction(u2, jws(tx()))).rejects.toMatchObject({ code: 'SANDBOX_NOT_ALLOWED' });
    const noRoot = new BillingService(c.db, { bundleId: BUNDLE, rootCertsPem: [], allowSandbox: true });
    await expect(noRoot.verifyTransaction(u2, jws(tx()))).rejects.toMatchObject({ status: 503 });
  });

  it('upgrade to Elite replaces the tier; annual products map correctly', async () => {
    const u = await mkUser(c); const orig = 'orig-upgrade';
    await svc.verifyTransaction(u, jws(tx({ originalTransactionId: orig, productId: 'app.kinari.premium.monthly' })));
    expect(await tier(u)).toBe('premium');
    await svc.verifyTransaction(u, jws(tx({ originalTransactionId: orig, productId: 'app.kinari.elite.annual', expiresDate: clock + 360 * 86_400_000 })));
    expect(await tier(u)).toBe('elite');
    expect((await c.admin.query('select billing_period, tier from subscriptions where user_id = $1', [u])).rows[0]).toEqual({ billing_period: 'annual', tier: 'elite' });
  });

  it('consumables: credited once, usable for Super Likes/boosts, refunded via notification', async () => {
    const u = await mkUser(c); const t = tx({ productId: 'app.kinari.superlikes.5', type: 'Consumable' });
    expect((await svc.verifyTransaction(u, jws(t))).consumableCredited).toBe(true);
    expect((await svc.verifyTransaction(u, jws(t))).consumableCredited).toBe(false);              // replay does not double-credit
    expect((await svc.entitlements(u)).super_likes).toBe(5);
    const target = await mkUser(c);
    await c.db.query(`select * from app.record_swipe($1,$2,'super_like')`, [u, target]);
    expect((await svc.entitlements(u)).super_likes).toBe(4);
    const bt = tx({ productId: 'app.kinari.boost.1', type: 'Consumable' }); await svc.verifyTransaction(u, jws(bt));
    const ends = await c.db.query('select app.activate_boost($1) as e', [u]);
    expect(ends.rows[0].e).toBeInstanceOf(Date);
    await expect(c.db.query('select app.activate_boost($1)', [u])).rejects.toMatchObject({ detail: 'BOOST_ACTIVE' });
    expect((await svc.handleNotification(notif('REFUND', t))).result).toBe('refund');
    expect((await svc.entitlements(u)).super_likes).toBe(-1 + 0 === -1 ? -1 + 0 : 0);              // 4 - 5 = -1 (cannot spend until topped up)
  });
});

describe('App Store Server Notifications V2 (billing state)', () => {
  it('renew extends, grace period keeps access, billing retry / expiry / refund remove it', async () => {
    const u = await mkUser(c); const t = tx({ productId: 'app.kinari.elite.monthly' });
    await svc.verifyTransaction(u, jws(t));
    expect(await tier(u)).toBe('elite');

    const renewed = { ...t, transactionId: `${t.transactionId}r`, expiresDate: clock + 59 * 86_400_000 };
    expect((await svc.handleNotification(notif('DID_RENEW', renewed))).result).toBe('active');
    expect((await c.admin.query('select expires_at from subscriptions where user_id = $1', [u])).rows[0].expires_at.getTime()).toBe(renewed.expiresDate);

    const lapsed = { ...t, expiresDate: clock - 1000 };
    expect((await svc.handleNotification(notif('DID_FAIL_TO_RENEW', lapsed, 'GRACE_PERIOD'))).result).toBe('in_grace');
    expect(await tier(u)).toBe('elite');                                                          // grace: access continues
    expect((await svc.handleNotification(notif('DID_FAIL_TO_RENEW', lapsed))).result).toBe('billing_retry');
    expect(await tier(u)).toBe('free');                                                           // retry without grace: access ends
    expect((await svc.handleNotification(notif('DID_RENEW', renewed))).result).toBe('active');    // recovery
    expect(await tier(u)).toBe('elite');
    expect((await svc.handleNotification(notif('EXPIRED', lapsed, 'VOLUNTARY'))).result).toBe('expired');
    expect(await tier(u)).toBe('free');

    const u2 = await mkUser(c); const t2 = tx();
    await svc.verifyTransaction(u2, jws(t2));
    expect((await svc.handleNotification(notif('REFUND', { ...t2, revocationDate: clock, revocationReason: 1 }))).result).toBe('refunded');
    expect(await tier(u2)).toBe('free');
    expect((await c.admin.query(`select state from payments where apple_transaction_id = $1`, [t2.transactionId])).rows[0].state).toBe('refunded');
  });

  it('is idempotent per notificationUUID and rejects forged notifications', async () => {
    const u = await mkUser(c); const t = tx(); await svc.verifyTransaction(u, jws(t));
    const n = notif('EXPIRED', { ...t, expiresDate: clock - 1 });
    expect((await svc.handleNotification(n)).result).toBe('expired');
    expect((await svc.handleNotification(n)).result).toBe('duplicate');
    const forged = jws({ notificationType: 'DID_RENEW', notificationUUID: randomUUID(), signedDate: clock, data: { bundleId: BUNDLE, environment: 'Sandbox', signedTransactionInfo: jws(t) } }, otherPki);
    expect((await svc.handleNotification(forged)).status).toBe(400);
    const wrongBundle = jws({ notificationType: 'DID_RENEW', notificationUUID: randomUUID(), signedDate: clock, data: { bundleId: 'x.y', environment: 'Sandbox', signedTransactionInfo: jws(t) } });
    expect((await svc.handleNotification(wrongBundle)).result).toBe('wrong_bundle');
  });

  it('notification for a purchase we have not seen yet resolves via appAccountToken, else asks Apple to retry', async () => {
    const u = await mkUser(c);
    const t = tx({ appAccountToken: u });
    expect((await svc.handleNotification(notif('SUBSCRIBED', t, 'INITIAL_BUY'))).result).toBe('active');
    expect(await tier(u)).toBe('premium');
    const orphan = notif('DID_RENEW', tx());
    expect(await svc.handleNotification(orphan)).toEqual({ status: 202, result: 'user_not_found_retry' });
    expect((await svc.handleNotification(orphan)).result).not.toBe('duplicate');                   // was not marked processed: Apple retry gets processed
  });

  it('TEST 6: when the database fails mid-notification the event is not lost (released for Apple to retry)', async () => {
    const u = await mkUser(c); const t = tx(); await svc.verifyTransaction(u, jws(t));
    await c.admin.query(`alter table subscription_entitlements add constraint boom check (revoked_at is null or user_id <> '${u}')`);
    const n = notif('EXPIRED', { ...t, expiresDate: clock - 1 });
    await expect(svc.handleNotification(n)).rejects.toThrow();
    expect((await c.admin.query(`select count(*)::int n from apple_notification_events where notification_type = 'EXPIRED' and processed_at is null`)).rows[0].n).toBe(0);
    await c.admin.query('alter table subscription_entitlements drop constraint boom');
    expect((await svc.handleNotification(n)).result).toBe('expired');                              // retry succeeds
  });
});
