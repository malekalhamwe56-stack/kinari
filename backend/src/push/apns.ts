import http2 from 'node:http2';
import { SignJWT, importPKCS8 } from 'jose';
import type { Config } from '../config.js';

export interface PushResult { ok: boolean; status: number; reason?: string; invalidToken?: boolean }
export interface PushSender { send(token: string, payload: { title: string; body: string; data?: Record<string, string> }): Promise<PushResult> }

/**
 * APNs provider API (token-based auth, HTTP/2). UNVERIFIED against Apple's servers: needs a real .p8 key, key id,
 * team id and topic (bundle id). The request format follows Apple's documented provider API.
 */
export class ApnsSender implements PushSender {
  private jwt?: { value: string; at: number };
  constructor(private cfg: Pick<Config, 'APNS_KEY_P8' | 'APNS_KEY_ID' | 'APNS_TEAM_ID' | 'APNS_TOPIC' | 'APNS_PRODUCTION'>) {}
  isConfigured() { return !!(this.cfg.APNS_KEY_P8 && this.cfg.APNS_KEY_ID && this.cfg.APNS_TEAM_ID && this.cfg.APNS_TOPIC); }

  private async providerToken(): Promise<string> {
    if (this.jwt && Date.now() - this.jwt.at < 40 * 60_000) return this.jwt.value;   // Apple: refresh between 20 and 60 minutes
    const key = await importPKCS8(this.cfg.APNS_KEY_P8!.replace(/\\n/g, '\n'), 'ES256');
    const value = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: this.cfg.APNS_KEY_ID! }).setIssuer(this.cfg.APNS_TEAM_ID!).setIssuedAt().sign(key);
    this.jwt = { value, at: Date.now() };
    return value;
  }

  async send(token: string, p: { title: string; body: string; data?: Record<string, string> }): Promise<PushResult> {
    const host = this.cfg.APNS_PRODUCTION ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com';
    const bearer = await this.providerToken();
    return new Promise((resolve) => {
      const client = http2.connect(host);
      client.on('error', () => resolve({ ok: false, status: 0, reason: 'connection_error' }));
      const req = client.request({
        ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${bearer}`,
        'apns-topic': this.cfg.APNS_TOPIC!, 'apns-push-type': 'alert', 'apns-priority': '10', 'content-type': 'application/json',
      });
      let status = 0; let body = '';
      req.on('response', (h) => { status = Number(h[':status']); });
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        client.close();
        let reason: string | undefined; try { reason = JSON.parse(body).reason; } catch { /* empty body on success */ }
        resolve({ ok: status === 200, status, reason, invalidToken: status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered' });
      });
      req.on('error', () => { client.close(); resolve({ ok: false, status, reason: 'request_error' }); });
      req.setTimeout(10_000, () => { req.close(); });
      req.end(JSON.stringify({ aps: { alert: { title: p.title, body: p.body }, sound: 'default', 'mutable-content': 0 }, ...p.data }));
    });
  }
}
