/**
 * Labyra Bench licensing: the rules, with no Firebase in them, so they run the same under tests and in Cloud Functions.
 *
 * One Google account = one payer. An account holds a plan and the day it is paid until; the desktop launcher shows the
 * account a licence signed here (Ed25519) that it may trust offline for LICENSE_DAYS. Payment is a bank transfer to a
 * VietQR code whose memo carries the order code; SePay calls /sepay when the money arrives.
 */
import { createHash, createHmac, randomBytes, sign, timingSafeEqual, type KeyObject } from 'node:crypto';

export const LICENSE_DAYS = 7;
export const MAX_DEVICES = 2;
export const MAX_DEVICES_LIFETIME = 10; // owner and team accounts that never expire
export const DEVICE_IDLE_DAYS = 30; // a machine not seen for this long no longer takes a seat
export const ORDER_DAYS = 3; // a pending order (and its QR) stays payable this long
export const MONTHS = [1, 3, 6, 12] as const;

// Monthly prices: VND for payers in Vietnam (VietQR + SePay), USD cents for everyone else (card, Paddle as merchant of record).
export const PLANS = {
  sv: { name: 'Sinh viên', nameEn: 'Student', month: 99_000, monthUsd: 900 },
  nc: { name: 'Nghiên cứu', nameEn: 'Research', month: 349_000, monthUsd: 2900 },
} as const;
export type Currency = 'vnd' | 'usd';
export type PaidPlan = keyof typeof PLANS;
export type Plan = 'free' | PaidPlan;

// What each plan opens. The client gates on these names, never on the plan name, so plans can be reshaped on the server.
export const FEATURES: Record<Plan, string[]> = {
  free: ['library', 'plot.basic', 'structure.view'],
  sv: ['library', 'plot.basic', 'plot.full', 'structure.view', 'structure.build', 'spectra', 'ask'],
  nc: ['library', 'plot.basic', 'plot.full', 'structure.view', 'structure.build', 'spectra', 'ask', 'qe', 'qe.ssh'],
};

export interface Device { name: string; firstSeen: number; lastSeen: number; rtHash: string }
export interface Account {
  email: string;
  plan: Plan;
  until: number | null; // ms; the paid plan holds while until > now
  founder: boolean; // 50 % off, set by an administrator
  lifetime?: boolean; // the plan never expires (the owner's own licence); set from OWNER_EMAILS or by an administrator
  devices: Record<string, Device>;
  createdAt: number;
}
export interface Order {
  code: string; uid: string; plan: PaidPlan; months: number;
  currency: Currency; amount: number; // VND, or USD cents
  paddleTxn?: string; payUrl?: string;
  status: 'pending' | 'paid' | 'expired'; createdAt: number; expiresAt: number;
  paidAt?: number; txId?: number | string;
}
export interface Tx { id: number | string; at: number; amount: number; content: string; code: string | null; result: string }

export function newAccount(email: string, now: number): Account {
  return { email, plan: 'free', until: null, founder: false, devices: {}, createdAt: now };
}

export function isPaidPlan(p: unknown): p is PaidPlan { return p === 'sv' || p === 'nc'; }

/** The plan in force now: a paid plan whose time has run out is free again; a lifetime plan never runs out. */
/** A plan given by hand (bench_grants/{email}, typed in the Firebase console): the owner's students and the like.
 *  Fields: plan 'sv' | 'nc' (default 'nc'); until 'YYYY-MM-DD' (to the end of that day, Vietnam time) or absent for no end. */
export interface Grant { plan?: string; until?: string | number | null; note?: string }

/** The plan and end a grant gives at `now`, or null when it gives nothing (expired, malformed). */
export function grantPlan(g: Grant | null, now: number): { plan: PaidPlan; until: number | null } | null {
  if (!g) return null;
  const plan: PaidPlan = g.plan === 'sv' ? 'sv' : 'nc';
  let until: number | null = null;
  if (typeof g.until === 'number') until = g.until;
  else if (typeof g.until === 'string' && g.until.trim()) {
    const s = g.until.trim();
    until = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + 'T23:59:59+07:00') : Date.parse(s);
    if (!Number.isFinite(until)) return null; // a typo must not become «for ever»
  }
  if (until !== null && until <= now) return null;
  return { plan, until };
}

const RANK: Record<Plan, number> = { free: 0, sv: 1, nc: 2 };
/** The better of two plans; on a tie the later end (null = no end). */
export function betterPlan(a: { plan: Plan; until: number | null }, b: { plan: Plan; until: number | null } | null) {
  if (!b) return a;
  if (RANK[b.plan] !== RANK[a.plan]) return RANK[b.plan] > RANK[a.plan] ? b : a;
  if (a.until === null || b.until === null) return { plan: a.plan, until: null };
  return a.until >= b.until ? a : b;
}

export function effectivePlan(a: Account | null, now: number): Plan {
  if (a && a.lifetime && a.plan !== 'free') return a.plan;
  if (!a || a.plan === 'free' || a.until === null || a.until <= now) return 'free';
  return a.plan;
}

/** Price in VND (or USD cents): 12 months cost 10; founders pay half, rounded to the thousand đồng (to the cent). */
export function price(plan: PaidPlan, months: number, founder: boolean, currency: Currency = 'vnd'): number {
  if (!(MONTHS as readonly number[]).includes(months)) throw new Error('months');
  const base = (currency === 'usd' ? PLANS[plan].monthUsd : PLANS[plan].month) * (months === 12 ? 10 : months);
  if (!founder) return base;
  return currency === 'usd' ? Math.round(base / 2) : Math.round(base / 2 / 1000) * 1000;
}

// Order codes: «LB» + 8 characters without the look-alikes 0/O and 1/I, so a code read aloud or typed from a screen survives.
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newCode(rand: (n: number) => Buffer = randomBytes): string {
  const b = rand(8);
  let s = 'LB';
  for (let i = 0; i < 8; i++) s += ALPHA[b[i] % ALPHA.length];
  return s;
}
/** Banks rewrite memos (upper case, spaces and dashes dropped or added), so the code is searched for, not parsed. */
export function findCode(content: string): string | null {
  const m = /LB[A-HJ-NP-Z2-9]{8}/.exec(content.toUpperCase().replace(/[\s\-_.]/g, ''));
  return m ? m[0] : null;
}

export function addMonths(t: number, months: number): number {
  const d = new Date(t);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

/**
 * Applies a paid order to the account. Same plan: the months are added after the current end. Another plan: the days left
 * of the old plan are converted at the ratio of the two monthly prices, then the new months are added.
 */
export function applyOrder(a: Account, o: Pick<Order, 'plan' | 'months'>, now: number): Account {
  const cur = effectivePlan(a, now);
  let start = now;
  if (cur !== 'free' && a.until !== null) {
    const left = a.until - now;
    start = cur === o.plan ? a.until : now + Math.floor(left * PLANS[cur].month / PLANS[o.plan].month);
  }
  return { ...a, plan: o.plan, until: addMonths(start, o.months) };
}

// ---------------------------------------------------------------- devices and refresh secrets

export function hashSecret(s: string): string { return createHash('sha256').update(s).digest('hex'); }
export function newSecret(): string { return randomBytes(32).toString('base64url'); }

export function activeDevices(a: Account, now: number): [string, Device][] {
  return Object.entries(a.devices).filter(([, d]) => now - d.lastSeen < DEVICE_IDLE_DAYS * 86_400_000);
}

export function sameSecret(s: string, hash: string): boolean {
  const x = Buffer.from(hashSecret(s), 'hex');
  const y = Buffer.from(hash, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- licence

export interface LicensePayload {
  v: 1; uid: string; email: string; plan: Plan; until: number | null; features: string[];
  mid: string; iat: number; exp: number; beta: boolean;
}
export function makeLicense(p: Omit<LicensePayload, 'v' | 'iat' | 'exp' | 'features'> & { now: number }, key: KeyObject): string {
  const body: LicensePayload = {
    v: 1, uid: p.uid, email: p.email, plan: p.plan, until: p.until, mid: p.mid, beta: p.beta,
    features: p.beta ? FEATURES.nc : FEATURES[p.plan], iat: p.now, exp: p.now + LICENSE_DAYS * 86_400_000,
  };
  const enc = Buffer.from(JSON.stringify(body)).toString('base64url');
  return enc + '.' + sign(null, Buffer.from(enc), key).toString('base64url');
}

// ---------------------------------------------------------------- SePay webhook signature

/** HMAC-SHA256 over «timestamp.raw body», sent as X-SePay-Signature: sha256=<hex>, with X-SePay-Timestamp in seconds. */
export function sepaySignatureOk(raw: Buffer, sig: string | undefined, ts: string | undefined, secret: string, now: number): boolean {
  if (!sig || !ts || !/^\d+$/.test(ts) || !sig.startsWith('sha256=')) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const want = createHmac('sha256', secret).update(ts + '.').update(raw).digest();
  const got = Buffer.from(sig.slice(7), 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Paddle webhook signature: header «Paddle-Signature: ts=<unix s>;h1=<hex>» (h1 may repeat while a secret rotates);
 * HMAC-SHA256 with the destination's secret over «ts:raw body».
 */
export function paddleSignatureOk(raw: Buffer, header: string | undefined, secret: string, now: number): boolean {
  if (!header) return false;
  let ts = '';
  const h1: string[] = [];
  for (const part of header.split(';')) {
    const [k, v] = part.split('=');
    if (k === 'ts') ts = v ?? '';
    else if (k === 'h1' && v) h1.push(v);
  }
  if (!/^\d+$/.test(ts) || !h1.length || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const want = createHmac('sha256', secret).update(ts + ':').update(raw).digest();
  return h1.some((h) => { const got = Buffer.from(h, 'hex'); return got.length === want.length && timingSafeEqual(got, want); });
}

/** The VietQR image of an order (vietqr.app, the generator SePay documents). */
export function qrUrl(bank: { acc: string; bank: string; holder?: string }, amount: number, code: string): string {
  const q = new URLSearchParams({ acc: bank.acc, bank: bank.bank, amount: String(amount), des: code });
  if (bank.holder) { q.set('showinfo', 'true'); q.set('holder', bank.holder); }
  return 'https://vietqr.app/img?' + q.toString();
}
