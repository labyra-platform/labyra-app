/**
 * Labyra Bench licensing as one Cloud Function (codebase «bench», deployed apart from the Labyra web functions).
 * URL: https://asia-southeast1-<project>.cloudfunctions.net/bench/<route>
 *
 * Secrets (Secret Manager):
 *   BENCH_LICENSE_KEY   Ed25519 private key, PKCS#8 PEM (bench/tools/make-keys.mjs prints it and the public key for the launcher)
 *   SEPAY_SECRET        the Secret Key of the SePay webhook (authentication: HMAC-SHA256)
 *   PADDLE_API_KEY      Paddle Billing API key; the value «none» turns USD payment off
 *   PADDLE_WEBHOOK_SECRET  endpoint secret (pdl_ntfset_...) of the Paddle notification destination pointing at /bench/paddle
 * Params (.env.<project> in this folder): BANK_ACC, BANK_NAME, BANK_HOLDER, BETA_UNTIL (ISO date),
 *   PADDLE_ENV (sandbox | production), PADDLE_PRODUCT_ID (pro_..., the catalog product «Labyra Bench»),
 *   OWNER_EMAILS (comma-separated Google accounts that get the Research plan for life, e.g. the owner's own)
 *
 * @phase bench-1
 */
import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret, defineString } from 'firebase-functions/params';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { createPrivateKey, type KeyObject } from 'node:crypto';
import { handle, type Paddle } from './api.js';
import { firestoreStore } from './store-firestore.js';

initializeApp();

const LICENSE_KEY = defineSecret('BENCH_LICENSE_KEY');
const SEPAY_SECRET = defineSecret('SEPAY_SECRET');
const BANK_ACC = defineString('BANK_ACC');
const BANK_NAME = defineString('BANK_NAME');
const BANK_HOLDER = defineString('BANK_HOLDER', { default: '' });
const BETA_UNTIL = defineString('BETA_UNTIL', { default: '2026-12-03T00:00:00+07:00' }); // bench-4: no trial; a later date here opens every feature to every account until then
const PADDLE_API_KEY = defineSecret('PADDLE_API_KEY');
const PADDLE_WEBHOOK_SECRET = defineSecret('PADDLE_WEBHOOK_SECRET');
const PADDLE_ENV = defineString('PADDLE_ENV', { default: 'sandbox' });
const PADDLE_PRODUCT_ID = defineString('PADDLE_PRODUCT_ID', { default: '' });
const OWNER_EMAILS = defineString('OWNER_EMAILS', { default: '' }); // comma-separated; these Google accounts get Research for life

/** Paddle Billing client: one transaction per order, with a non-catalog price on the catalog product. */
function paddleClient(): Paddle | undefined {
  const apiKey = PADDLE_API_KEY.value();
  if (!apiKey || apiKey === 'none' || !PADDLE_PRODUCT_ID.value()) return undefined;
  const base = PADDLE_ENV.value() === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com';
  return {
    secret: PADDLE_WEBHOOK_SECRET.value(),
    async createTransaction(o) {
      const r = await fetch(base + '/transactions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ quantity: 1, price: { name: o.name, description: o.description, tax_mode: 'account_setting', product_id: PADDLE_PRODUCT_ID.value(),
            unit_price: { amount: String(o.amountCents), currency_code: 'USD' } } }],
          custom_data: { code: o.code, uid: o.uid },
        }),
      });
      const j = (await r.json()) as { data?: { id?: string; checkout?: { url?: string } } };
      if (!r.ok || !j.data?.id || !j.data.checkout?.url) throw new Error('paddle ' + r.status);
      return { id: j.data.id, url: j.data.checkout.url };
    },
  };
}

let key: KeyObject | null = null;
const store = firestoreStore();

export const bench = onRequest(
  { region: 'asia-southeast1', memory: '256MiB', timeoutSeconds: 30, maxInstances: 5, secrets: [LICENSE_KEY, SEPAY_SECRET, PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET], cors: false },
  async (req, res) => {
    key ??= createPrivateKey(LICENSE_KEY.value());
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    const url = new URL(req.originalUrl || req.url, 'http://x');
    const out = await handle(
      { method: req.method, path: url.pathname.replace(/^\/bench/, '') || '/', headers, raw: req.rawBody ?? Buffer.alloc(0), query: url.searchParams },
      {
        store,
        verifyIdToken: (t) => getAuth().verifyIdToken(t),
        key,
        sepaySecret: SEPAY_SECRET.value(),
        bank: { acc: BANK_ACC.value(), bank: BANK_NAME.value(), holder: BANK_HOLDER.value() || undefined },
        betaUntil: Date.parse(BETA_UNTIL.value()),
        paddle: paddleClient(),
        owners: OWNER_EMAILS.value().split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
      },
    );
    res.status(out.status).set('Cache-Control', 'no-store').json(out.body);
  },
);
