import type { Db } from '../db.js';
import { AppError, badRequest, forbidden } from '../errors.js';
import { AppleJwsError, PRODUCTS, verifyAppleJws, type NotificationPayload, type TransactionInfo } from './apple.js';

export interface BillingConfig { bundleId: string; rootCertsPem: string[]; allowSandbox: boolean; now?: () => number }

type SubStatus = 'active' | 'in_grace' | 'billing_retry' | 'expired' | 'revoked' | 'refunded';

export class BillingService {
  constructor(private db: Db, private cfg: BillingConfig) {}
  private now() { return this.cfg.now?.() ?? Date.now(); }

  private decode<T>(jws: string): T {
    try { return verifyAppleJws<T>(jws, { rootCertsPem: this.cfg.rootCertsPem, now: this.cfg.now }); }
    catch (e) {
      if (e instanceof AppleJwsError) throw new AppError(e.reason === 'no_pinned_root_ca' ? 503 : 400, 'INVALID_SIGNED_PAYLOAD', 'Purchase could not be verified', { reason: e.reason });
      throw badRequest('Purchase could not be verified');
    }
  }
  private checkTx(t: TransactionInfo) {
    if (t.bundleId !== this.cfg.bundleId) throw forbidden('WRONG_BUNDLE');
    if (t.environment !== 'Production' && !this.cfg.allowSandbox) throw forbidden('SANDBOX_NOT_ALLOWED');
  }

  /** Client sends the StoreKit 2 signed transaction after purchase / on restore. Server decides entitlements. */
  async verifyTransaction(userId: string, signedTransaction: string): Promise<{ tier: string; productId: string; consumableCredited?: boolean }> {
    const t = this.decode<TransactionInfo>(signedTransaction);
    this.checkTx(t);
    // bind to the buying account: clients set appAccountToken = user id when purchasing
    if (t.appAccountToken && t.appAccountToken.toLowerCase() !== userId.toLowerCase()) throw forbidden('PURCHASE_BELONGS_TO_ANOTHER_ACCOUNT');
    const product = PRODUCTS[t.productId];
    if (!product) throw badRequest('Unknown product');
    if (product.consumable) {
      if (t.revocationDate) return { tier: await this.tier(userId), productId: t.productId, consumableCredited: false };
      const credited = (await this.db.query(`select app.apply_consumable_purchase($1,$2,$3,$4,$5,$6,$7) as ok`,
        [userId, product.consumable.kind, t.productId, t.transactionId, product.consumable.qty, t.price ? t.price * 1000 : null, t.currency ?? null])).rows[0].ok;
      return { tier: await this.tier(userId), productId: t.productId, consumableCredited: credited };
    }
    const status = this.statusOf(t);
    const tier = await this.applySubscription(userId, t, status);
    return { tier, productId: t.productId };
  }

  private statusOf(t: TransactionInfo): SubStatus {
    if (t.revocationDate) return t.revocationReason === 1 ? 'refunded' : 'revoked';
    if (t.expiresDate && t.expiresDate <= this.now()) return 'expired';
    return 'active';
  }

  private async applySubscription(userId: string, t: TransactionInfo, status: SubStatus, extra: { autoRenew?: boolean } = {}) {
    const p = PRODUCTS[t.productId]!;
    const r = await this.db.query(
      `select app.apply_subscription_state($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) as tier`,
      [userId, p.tier, t.productId, p.period, t.originalTransactionId, t.transactionId, t.environment, status,
       (t as any).offerDiscountType === 'FREE_TRIAL', extra.autoRenew ?? true, new Date(t.purchaseDate), new Date(t.expiresDate ?? t.purchaseDate),
       t.price ? t.price * 1000 : null, t.currency ?? null]);
    return r.rows[0].tier as string;
  }

  private async tier(userId: string) { return (await this.db.query(`select app.current_tier($1) as t`, [userId])).rows[0].t as string; }

  async entitlements(userId: string) {
    const r = await this.db.query(
      `select app.current_tier($1) as tier,
              (select max(ends_at) from subscription_entitlements where user_id = $1 and revoked_at is null and now() < ends_at) as renews_or_ends_at,
              app.credit_balance($1,'super_like') as super_likes, app.credit_balance($1,'boost') as boosts`, [userId]);
    return r.rows[0];
  }

  /** App Store Server Notifications V2. Idempotent (notificationUUID) and order-tolerant. */
  async handleNotification(signedPayload: string): Promise<{ status: number; result: string }> {
    let n: NotificationPayload;
    try { n = this.decode<NotificationPayload>(signedPayload); } catch (e: any) { return { status: e.status === 503 ? 503 : 400, result: e.details?.reason ?? 'invalid' }; }
    if (!n.data || n.data.bundleId !== this.cfg.bundleId) return { status: 400, result: 'wrong_bundle' };
    const first = await this.db.query(
      `insert into apple_notification_events (notification_uuid, notification_type, subtype, signed_date) values ($1,$2,$3,$4) on conflict do nothing returning notification_uuid`,
      [n.notificationUUID, n.notificationType, n.subtype ?? null, new Date(n.signedDate)]);
    if (!first.rowCount) return { status: 200, result: 'duplicate' };
    try {
      if (!n.data.signedTransactionInfo) { await this.markProcessed(n); return { status: 200, result: 'ignored_no_transaction' }; }
      const t = this.decode<TransactionInfo>(n.data.signedTransactionInfo);
      this.checkTx(t);
      const product = PRODUCTS[t.productId];
      if (!product) { await this.markProcessed(n); return { status: 200, result: 'ignored_unknown_product' }; }
      const userId = await this.resolveUser(t);
      if (!userId) { await this.db.query(`delete from apple_notification_events where notification_uuid = $1`, [n.notificationUUID]); return { status: 202, result: 'user_not_found_retry' }; }   // release so Apple's retry is processed once the purchase is linked

      if (product.consumable) {
        if (n.notificationType === 'REFUND') await this.refundConsumable(userId, t, product.consumable.kind, product.consumable.qty);
        await this.markProcessed(n); return { status: 200, result: n.notificationType.toLowerCase() };
      }
      const status = this.statusFor(n, t);
      if (status) await this.applySubscription(userId, t, status, { autoRenew: n.notificationType === 'DID_CHANGE_RENEWAL_STATUS' ? n.subtype === 'AUTO_RENEW_ENABLED' : undefined });
      await this.markProcessed(n);
      return { status: 200, result: status ?? 'no_state_change' };
    } catch (e: any) {
      await this.db.query(`delete from apple_notification_events where notification_uuid = $1`, [n.notificationUUID]);   // let Apple retry
      throw e;
    }
  }

  private statusFor(n: NotificationPayload, t: TransactionInfo): SubStatus | null {
    switch (n.notificationType) {
      case 'SUBSCRIBED': case 'DID_RENEW': case 'OFFER_REDEEMED': return t.expiresDate && t.expiresDate > this.now() ? 'active' : 'expired';
      case 'DID_FAIL_TO_RENEW': return n.subtype === 'GRACE_PERIOD' ? 'in_grace' : 'billing_retry';
      case 'EXPIRED': case 'GRACE_PERIOD_EXPIRED': return 'expired';
      case 'REFUND': return 'refunded';
      case 'REVOKE': return 'revoked';
      case 'DID_CHANGE_RENEWAL_STATUS': return t.expiresDate && t.expiresDate > this.now() ? 'active' : null;
      default: return null;
    }
  }
  private async resolveUser(t: TransactionInfo): Promise<string | null> {
    const r = await this.db.query(`select user_id from subscriptions where apple_original_transaction_id = $1`, [t.originalTransactionId]);
    if (r.rowCount) return r.rows[0].user_id;
    if (t.appAccountToken) { const u = await this.db.query(`select id from users where id = $1`, [t.appAccountToken]); if (u.rowCount) return u.rows[0].id; }
    const p = await this.db.query(`select user_id from payments where apple_transaction_id = $1`, [t.transactionId]);
    return p.rows[0]?.user_id ?? null;
  }
  private async refundConsumable(userId: string, t: TransactionInfo, kind: 'super_like' | 'boost', qty: number) {
    await this.db.tx(async (c) => {
      const p = await c.query(`update payments set state = 'refunded' where apple_transaction_id = $1 and state = 'paid' returning id`, [t.transactionId]);
      if (p.rowCount) await c.query(`insert into credit_ledger (user_id, kind, delta, reason, payment_id) values ($1,$2,$3,'refund',$4)`, [userId, kind, -qty, p.rows[0].id]);
    });
  }
  private async markProcessed(n: NotificationPayload) { await this.db.query(`update apple_notification_events set processed_at = now() where notification_uuid = $1`, [n.notificationUUID]); }
}
