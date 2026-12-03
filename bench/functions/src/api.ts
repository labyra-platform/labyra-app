/**
 * The HTTP surface of Labyra Bench licensing, independent of how it is hosted: index.ts mounts it as one Cloud Function,
 * the tests mount it on a plain node:http server with the in-memory store.
 *
 *   POST /license   sign in a machine (Bearer Firebase ID token) or renew (uid + mid + refresh secret); returns the licence
 *   POST /checkout  a payable order for a plan: code, amount, VietQR image
 *   GET  /order     the state of one order of this account (the app polls it while the QR is shown)
 *   POST /logout    frees the seat of this machine
 *   POST /sepay     SePay webhook: a transfer came in (VND)
 *   POST /paddle    Paddle webhook: a card payment completed (USD)
 */
import type { KeyObject } from 'node:crypto';
import {
  ORDER_DAYS, MAX_DEVICES, MAX_DEVICES_LIFETIME, activeDevices, applyOrder, betterPlan, effectivePlan, grantPlan, findCode, isPaidPlan, makeLicense, newAccount,
  newCode, newSecret, hashSecret, paddleSignatureOk, price, qrUrl, sameSecret, sepaySignatureOk, MONTHS, PLANS,
  type Account, type Currency, type Order, type Plan,
} from './core.js';
import type { Store } from './store.js';

export interface Deps {
  store: Store;
  verifyIdToken: (t: string) => Promise<{ uid: string; email?: string; email_verified?: boolean }>;
  key: KeyObject; // Ed25519 private key of the licences
  sepaySecret: string;
  bank: { acc: string; bank: string; holder?: string };
  betaUntil: number; // until then every account gets every feature
  paddle?: Paddle; // absent: USD payment is not offered
  owners?: string[]; // emails (lower case) whose account gets the top plan for life: the owner's own licence
  now?: () => number;
}
/** Paddle Billing, merchant of record for the payers outside Vietnam. */
export interface Paddle {
  secret: string; // endpoint secret of the notification destination
  createTransaction(o: { amountCents: number; name: string; description: string; code: string; uid: string }): Promise<{ id: string; url: string }>;
}
export interface Req { method: string; path: string; headers: Record<string, string | undefined>; raw: Buffer; query: URLSearchParams }
export interface Res { status: number; body: unknown }

const ok = (body: unknown): Res => ({ status: 200, body });
const err = (status: number, error: string, extra: Record<string, unknown> = {}): Res => ({ status, body: { error, ...extra } });

function json(raw: Buffer): Record<string, unknown> {
  if (!raw.length) return {};
  try { const v = JSON.parse(raw.toString('utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** Who is calling: a Firebase ID token (a fresh Google sign-in) or the refresh secret a machine was given at sign-in. */
async function caller(req: Req, b: Record<string, unknown>, d: Deps):
  Promise<{ uid: string; email: string; mid: string; viaToken: boolean } | Res> {
  const mid = str(b.mid, 100);
  if (!/^[\w:.-]{8,100}$/.test(mid)) return err(400, 'mid');
  const auth = req.headers['authorization'] || '';
  if (auth.startsWith('Bearer ')) {
    try {
      const t = await d.verifyIdToken(auth.slice(7));
      if (!t.email || t.email_verified === false) return err(403, 'email');
      return { uid: t.uid, email: t.email, mid, viaToken: true };
    } catch { return err(401, 'token'); }
  }
  const uid = str(b.uid, 128), rt = str(b.rt, 100);
  if (!uid || !rt) return err(401, 'auth');
  const a = await d.store.getAccount(uid);
  const dev = a?.devices[mid];
  if (!a || !dev || !sameSecret(rt, dev.rtHash)) return err(401, 'rt');
  return { uid, email: a.email, mid, viaToken: false };
}

export async function handle(req: Req, d: Deps): Promise<Res> {
  const now = (d.now || Date.now)();
  const route = req.method + ' ' + req.path.replace(/\/+$/, '');
  if (route === 'POST /sepay') return sepay(req, d, now);
  if (route === 'POST /paddle') return paddleHook(req, d, now);
  const b = json(req.raw);
  if (route === 'GET /order') { b.mid = req.query.get('mid') || ''; b.uid = req.query.get('uid') || ''; b.rt = req.query.get('rt') || ''; }
  if (!['POST /license', 'POST /checkout', 'GET /order', 'POST /logout'].includes(route)) return err(404, 'route');
  const c = await caller(req, b, d);
  if ('status' in c) return c;

  if (route === 'POST /license') return license(c, b, d, now);
  if (route === 'POST /logout') {
    await d.store.tx(async (s) => {
      const a = await s.getAccount(c.uid);
      if (a && a.devices[c.mid]) { delete a.devices[c.mid]; await s.putAccount(c.uid, a); }
    });
    return ok({ ok: true });
  }
  if (route === 'POST /checkout') {
    const plan = b.plan, months = Number(b.months);
    if (!isPaidPlan(plan) || !(MONTHS as readonly number[]).includes(months)) return err(400, 'plan');
    const currency: Currency = b.currency === 'usd' ? 'usd' : 'vnd';
    if (currency === 'usd' && !d.paddle) return err(503, 'usd-unavailable');
    const a = (await d.store.getAccount(c.uid)) || newAccount(c.email, now);
    const amount = price(plan, months, a.founder, currency);
    let o = await d.store.findPendingOrder(c.uid, plan, months, currency, now);
    if (!o || o.amount !== amount) {
      o = { code: newCode(), uid: c.uid, plan, months, currency, amount, status: 'pending', createdAt: now, expiresAt: now + ORDER_DAYS * 86_400_000 };
      if (currency === 'usd' && d.paddle) {
        try {
          const p = await d.paddle.createTransaction({
            amountCents: amount, code: o.code, uid: c.uid, name: 'Labyra Bench ' + PLANS[plan].nameEn,
            description: 'Labyra Bench ' + PLANS[plan].nameEn + ', ' + months + (months === 1 ? ' month' : ' months'),
          });
          o.paddleTxn = p.id; o.payUrl = p.url;
        } catch { return err(502, 'paddle'); }
      }
      await d.store.putOrder(o);
    }
    return ok(orderView(o, d));
  }
  // GET /order
  const o = await d.store.getOrder(str(req.query.get('code'), 20));
  if (!o || o.uid !== c.uid) return err(404, 'order');
  return ok(orderView(o, d, now));
}

function orderView(o: Order, d: Deps, now?: number) {
  const status = o.status === 'pending' && now !== undefined && o.expiresAt <= now ? 'expired' : o.status;
  const base = { code: o.code, plan: o.plan, planName: PLANS[o.plan].name, planNameEn: PLANS[o.plan].nameEn, months: o.months, currency: o.currency, amount: o.amount, status, expiresAt: o.expiresAt };
  if (o.currency === 'usd') return { ...base, payUrl: o.payUrl || '' };
  return { ...base, bank: d.bank.bank, acc: d.bank.acc, holder: d.bank.holder || '', qr: qrUrl(d.bank, o.amount, o.code) };
}

async function license(c: { uid: string; email: string; mid: string; viaToken: boolean }, b: Record<string, unknown>, d: Deps, now: number): Promise<Res> {
  const name = str(b.name, 60) || 'Máy tính';
  const replace = str(b.replace, 100);
  return d.store.tx(async (s) => {
    const a: Account = (await s.getAccount(c.uid)) || newAccount(c.email, now);
    const grant = grantPlan(await s.getGrant(c.viaToken ? c.email : a.email), now); // read before any write (Firestore transactions)
    if (c.viaToken) a.email = c.email;
    if (c.viaToken && d.owners?.includes(c.email.toLowerCase())) { a.plan = 'nc'; a.lifetime = true; a.until = null; }
    let rt: string | undefined;
    if (!a.devices[c.mid]) {
      if (!c.viaToken) return err(401, 'rt');
      if (replace && replace !== c.mid) delete a.devices[replace];
      const busy = activeDevices(a, now);
      if (busy.length >= (a.lifetime ? MAX_DEVICES_LIFETIME : MAX_DEVICES)) {
        return err(409, 'devices', { devices: busy.map(([mid, x]) => ({ mid, name: x.name, lastSeen: x.lastSeen })) });
      }
      rt = newSecret();
      a.devices[c.mid] = { name, firstSeen: now, lastSeen: now, rtHash: hashSecret(rt) };
    } else {
      if (c.viaToken) { rt = newSecret(); a.devices[c.mid].rtHash = hashSecret(rt); } // a new sign-in replaces the old secret
      a.devices[c.mid].lastSeen = now;
      a.devices[c.mid].name = name;
    }
    // drop machines idle for long so the map stays small
    for (const [mid, x] of Object.entries(a.devices)) if (mid !== c.mid && now - x.lastSeen > 180 * 86_400_000) delete a.devices[mid];
    await s.putAccount(c.uid, a);
    const own = effectivePlan(a, now);
    // a grant is looked up at every licence (at most 12 h apart while online), never stored in the account: removing it ends it
    const best = betterPlan({ plan: own, until: own === 'free' ? null : a.lifetime ? null : a.until }, grant);
    const plan: Plan = best.plan;
    const lic = makeLicense({ uid: c.uid, email: a.email, plan, until: plan === 'free' ? null : best.until, mid: c.mid, beta: now < d.betaUntil, now }, d.key);
    return ok({ license: lic, uid: c.uid, ...(rt ? { rt } : {}) });
  });
}

async function sepay(req: Req, d: Deps, now: number): Promise<Res> {
  if (!sepaySignatureOk(req.raw, req.headers['x-sepay-signature'], req.headers['x-sepay-timestamp'], d.sepaySecret, now)) {
    return err(401, 'signature');
  }
  const b = json(req.raw);
  const id = Number(b.id);
  if (!Number.isSafeInteger(id) || id <= 0) return err(400, 'id');
  if (b.transferType !== 'in') return ok({ success: true });
  const amount = Number(b.transferAmount) || 0;
  const content = str(b.content, 500);
  const code = (typeof b.code === 'string' && findCode(b.code)) || findCode(content);
  await d.store.tx(async (s) => {
    if (await s.getTx(id)) return; // SePay retries and replays carry the same id
    let result = 'no-code';
    if (code) {
      const o = await s.getOrder(code);
      if (!o) result = 'no-order';
      else if (o.status === 'paid') result = 'already-paid';
      else if (amount < o.amount) result = 'underpaid';
      else {
        const a = (await s.getAccount(o.uid)) || newAccount('', now);
        await s.putAccount(o.uid, applyOrder(a, o, now));
        await s.putOrder({ ...o, status: 'paid', paidAt: now, txId: id });
        result = amount > o.amount ? 'paid-over' : 'paid';
      }
    }
    await s.putTx({ id, at: now, amount, content, code, result });
  });
  return ok({ success: true });
}

/** Paddle: transaction.completed / transaction.paid carry the order code in custom_data. Both events of one transaction count once. */
async function paddleHook(req: Req, d: Deps, now: number): Promise<Res> {
  if (!d.paddle || !paddleSignatureOk(req.raw, req.headers['paddle-signature'], d.paddle.secret, now)) return err(401, 'signature');
  const b = json(req.raw);
  const type = str(b.event_type, 60);
  const data = (b.data && typeof b.data === 'object' ? b.data : {}) as Record<string, unknown>;
  if (type !== 'transaction.completed' && type !== 'transaction.paid') return ok({ ok: true });
  const txn = str(data.id, 60);
  const custom = (data.custom_data && typeof data.custom_data === 'object' ? data.custom_data : {}) as Record<string, unknown>;
  const details = (data.details && typeof data.details === 'object' ? data.details : {}) as Record<string, unknown>;
  const totals = (details.totals && typeof details.totals === 'object' ? details.totals : {}) as Record<string, unknown>;
  const total = Number(totals.total) || 0; // tax-inclusive or not, the buyer paid at least our price
  const code = findCode(str(custom.code, 20));
  if (!txn) return err(400, 'id');
  await d.store.tx(async (s) => {
    const id = 'paddle:' + txn;
    if (await s.getTx(id)) return;
    let result = 'no-code';
    if (code) {
      const o = await s.getOrder(code);
      if (!o) result = 'no-order';
      else if (o.status === 'paid') result = 'already-paid';
      else if (o.currency !== 'usd' || str(data.currency_code, 3) !== 'USD' || total < o.amount) result = 'underpaid';
      else {
        const a = (await s.getAccount(o.uid)) || newAccount('', now);
        await s.putAccount(o.uid, applyOrder(a, o, now));
        await s.putOrder({ ...o, status: 'paid', paidAt: now, txId: id });
        result = 'paid';
      }
    }
    await s.putTx({ id, at: now, amount: total, content: type, code, result });
  });
  return ok({ ok: true });
}
