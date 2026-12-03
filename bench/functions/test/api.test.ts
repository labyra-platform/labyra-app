import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { handle, type Deps, type Req } from '../src/api.js';
import { memoryStore } from '../src/store.js';
import { addMonths, applyOrder, findCode, newAccount, price } from '../src/core.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const DAY = 86_400_000;
const T0 = Date.parse('2027-04-01T00:00:00Z'); // after the beta
const SECRET = 'sepay-test-secret';

function setup(now = T0) {
  const store = memoryStore();
  let clock = now;
  const d: Deps = {
    store, key: privateKey, sepaySecret: SECRET, bank: { acc: '0000000000', bank: 'Vietcombank', holder: 'TEN MAU' },
    betaUntil: Date.parse('2027-03-01T00:00:00+07:00'),
    verifyIdToken: async (t) => {
      const m = /^tok:(\w+):(\S+)$/.exec(t);
      if (!m) throw new Error('bad');
      return { uid: m[1], email: m[2], email_verified: true };
    },
    now: () => clock,
  };
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, query = '') =>
    handle({ method, path, headers, raw: Buffer.from(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)), query: new URLSearchParams(query) } as Req, d);
  return { store, d, call, tick: (ms: number) => { clock += ms; }, now: () => clock };
}

function readLicense(lic: string) {
  const [enc, sig] = lic.split('.');
  assert.ok(verify(null, Buffer.from(enc), publicKey, Buffer.from(sig, 'base64url')), 'signature');
  return JSON.parse(Buffer.from(enc, 'base64url').toString());
}

function sepayHeaders(raw: string, now: number, secret = SECRET) {
  const ts = String(Math.floor(now / 1000));
  return { 'x-sepay-timestamp': ts, 'x-sepay-signature': 'sha256=' + createHmac('sha256', secret).update(ts + '.' + raw).digest('hex') };
}

test('sign-in, renew with the refresh secret, free plan after beta', async () => {
  const { call } = setup();
  const r = await call('POST', '/license', { mid: 'urn:uuid:machine-a', name: 'May A' }, { authorization: 'Bearer tok:u1:sv@truong.edu.vn' });
  assert.equal(r.status, 200);
  const b = r.body as { license: string; rt: string; uid: string };
  const p = readLicense(b.license);
  assert.equal(p.plan, 'free'); assert.equal(p.beta, false); assert.deepEqual(p.features, ['library', 'plot.basic', 'structure.view']);
  assert.equal(p.exp - p.iat, 7 * DAY);
  const r2 = await call('POST', '/license', { mid: 'urn:uuid:machine-a', uid: 'u1', rt: b.rt });
  assert.equal(r2.status, 200); assert.equal((r2.body as { rt?: string }).rt, undefined);
  const r3 = await call('POST', '/license', { mid: 'urn:uuid:machine-a', uid: 'u1', rt: 'wrong' });
  assert.equal(r3.status, 401);
  const r4 = await call('POST', '/license', { mid: 'urn:uuid:machine-b', uid: 'u1', rt: b.rt }); // a secret works only on its machine
  assert.equal(r4.status, 401);
});

test('beta opens every feature', async () => {
  const { call } = setup(Date.parse('2027-01-10T00:00:00Z'));
  const r = await call('POST', '/license', { mid: 'urn:uuid:machine-a' }, { authorization: 'Bearer tok:u1:a@b.vn' });
  const p = readLicense((r.body as { license: string }).license);
  assert.equal(p.beta, true); assert.ok(p.features.includes('qe'));
});

test('two machines per account, a third needs one released', async () => {
  const { call } = setup();
  const auth = { authorization: 'Bearer tok:u1:a@b.vn' };
  for (const m of ['urn:uuid:m1aaaaaa', 'urn:uuid:m2aaaaaa']) assert.equal((await call('POST', '/license', { mid: m }, auth)).status, 200);
  const r = await call('POST', '/license', { mid: 'urn:uuid:m3aaaaaa' }, auth);
  assert.equal(r.status, 409); assert.equal((r.body as { devices: unknown[] }).devices.length, 2);
  const r2 = await call('POST', '/license', { mid: 'urn:uuid:m3aaaaaa', replace: 'urn:uuid:m1aaaaaa' }, auth);
  assert.equal(r2.status, 200);
});

test('checkout, transfer arrives, plan paid; retries and replays change nothing', async () => {
  const { call, store, now, tick } = setup();
  const s = await call('POST', '/license', { mid: 'urn:uuid:machine-a' }, { authorization: 'Bearer tok:u1:a@b.vn' });
  const { rt } = s.body as { rt: string };
  const c = await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u1', rt, plan: 'nc', months: 1 });
  assert.equal(c.status, 200);
  const o = c.body as { code: string; amount: number; qr: string; status: string };
  assert.equal(o.amount, 349000); assert.equal(o.status, 'pending'); assert.match(o.code, /^LB[A-HJ-NP-Z2-9]{8}$/);
  assert.ok(o.qr.startsWith('https://vietqr.app/img?') && o.qr.includes('amount=349000') && o.qr.includes('des=' + o.code));
  const again = await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u1', rt, plan: 'nc', months: 1 });
  assert.equal((again.body as { code: string }).code, o.code, 'same pending order reused');

  tick(60_000);
  // the bank lower-cases and splits the memo
  const memo = 'MBVCB.123 ' + o.code.slice(0, 5).toLowerCase() + '-' + o.code.slice(5).toLowerCase() + ' chuyen tien';
  const raw = JSON.stringify({ id: 92704, gateway: 'Vietcombank', transferType: 'in', transferAmount: 349000, content: memo, code: null });
  const w = await call('POST', '/sepay', raw, sepayHeaders(raw, now()));
  assert.deepEqual(w.body, { success: true });
  const acc = store.dump().accounts.get('u1')!;
  assert.equal(acc.plan, 'nc'); assert.equal(acc.until, addMonths(now(), 1));
  const st = await call('GET', '/order', undefined, {}, `code=${o.code}&mid=urn:uuid:machine-a&uid=u1&rt=${rt}`);
  assert.equal((st.body as { status: string }).status, 'paid');
  const lic = readLicense(((await call('POST', '/license', { mid: 'urn:uuid:machine-a', uid: 'u1', rt })).body as { license: string }).license);
  assert.equal(lic.plan, 'nc'); assert.ok(lic.features.includes('qe'));

  const until = acc.until;
  tick(5_000);
  const w2 = await call('POST', '/sepay', raw, sepayHeaders(raw, now())); // retry of the same transfer
  assert.deepEqual(w2.body, { success: true });
  assert.equal(store.dump().accounts.get('u1')!.until, until);
  assert.equal(store.dump().txs.size, 1);
});

test('webhook: bad signature, stale timestamp, underpaid, unknown code', async () => {
  const { call, store, now } = setup();
  const raw = JSON.stringify({ id: 1, transferType: 'in', transferAmount: 10, content: 'x' });
  assert.equal((await call('POST', '/sepay', raw, sepayHeaders(raw, now(), 'other'))).status, 401);
  assert.equal((await call('POST', '/sepay', raw, sepayHeaders(raw, now() - 10 * 60_000))).status, 401);
  const s = await call('POST', '/license', { mid: 'urn:uuid:machine-a' }, { authorization: 'Bearer tok:u2:a@b.vn' });
  const { rt } = s.body as { rt: string };
  const o = (await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u2', rt, plan: 'sv', months: 12 })).body as { code: string; amount: number };
  assert.equal(o.amount, 990000);
  const low = JSON.stringify({ id: 2, transferType: 'in', transferAmount: 99000, content: o.code });
  await call('POST', '/sepay', low, sepayHeaders(low, now()));
  assert.equal(store.dump().txs.get("2")!.result, 'underpaid');
  assert.equal(store.dump().accounts.get('u2')!.plan, 'free');
  const none = JSON.stringify({ id: 3, transferType: 'in', transferAmount: 5000, content: 'LBZZZZZZZZ' });
  await call('POST', '/sepay', none, sepayHeaders(none, now()));
  assert.equal(store.dump().txs.get("3")!.result, 'no-order');
});

test('order of another account is not visible; unknown route', async () => {
  const { call } = setup();
  const a = (await call('POST', '/license', { mid: 'urn:uuid:machine-a' }, { authorization: 'Bearer tok:u1:a@b.vn' })).body as { rt: string };
  const b = (await call('POST', '/license', { mid: 'urn:uuid:machine-b' }, { authorization: 'Bearer tok:u9:c@d.vn' })).body as { rt: string };
  const o = (await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u1', rt: a.rt, plan: 'sv', months: 1 })).body as { code: string };
  const r = await call('GET', '/order', undefined, {}, `code=${o.code}&mid=urn:uuid:machine-b&uid=u9&rt=${b.rt}`);
  assert.equal(r.status, 404);
  assert.equal((await call('GET', '/admin')).status, 404);
});

test('rules: prices, codes in mangled memos, plan change keeps value', () => {
  assert.equal(price('sv', 1, false), 99000); assert.equal(price('nc', 12, false), 3490000); assert.equal(price('nc', 1, true), 175000); assert.equal(price('sv', 1, true), 50000);
  assert.equal(findCode('ck lbabcd2345 thanh toan'), 'LBABCD2345');
  assert.equal(findCode('LB ABCD-2345'), 'LBABCD2345');
  assert.equal(findCode('khong co ma'), null);
  assert.equal(addMonths(Date.UTC(2027, 0, 31), 1), Date.UTC(2027, 1, 28));
  const now = Date.UTC(2027, 4, 1);
  const a = { ...newAccount('a@b.vn', now), plan: 'sv' as const, until: now + 30 * DAY };
  const b = applyOrder(a, { plan: 'nc', months: 1 }, now);
  const credit = Math.floor(30 * DAY * 99000 / 349000);
  assert.equal(b.until, addMonths(now + credit, 1));
});

test('USD: Paddle checkout, signed webhook, paid once; VND and USD orders kept apart', async () => {
  const { call, d, store, now } = setup();
  const made: { amountCents: number; code: string }[] = [];
  const PSECRET = 'pdl_ntfset_test';
  d.paddle = { secret: PSECRET, createTransaction: async (o) => { made.push(o); return { id: 'txn_' + made.length, url: 'https://labyrabench.com/pay?_ptxn=txn_' + made.length }; } };
  const { rt } = (await call('POST', '/license', { mid: 'urn:uuid:machine-a' }, { authorization: 'Bearer tok:u7:buyer@example.org' })).body as { rt: string };
  const r = await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u7', rt, plan: 'nc', months: 12, currency: 'usd' });
  const o = r.body as { code: string; amount: number; currency: string; payUrl: string; qr?: string };
  assert.equal(r.status, 200); assert.equal(o.currency, 'usd'); assert.equal(o.amount, 29000); assert.equal(o.qr, undefined);
  assert.equal(o.payUrl, 'https://labyrabench.com/pay?_ptxn=txn_1'); assert.equal(made[0].amountCents, 29000);
  const v = (await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u7', rt, plan: 'nc', months: 12 })).body as { code: string; currency: string };
  assert.equal(v.currency, 'vnd'); assert.notEqual(v.code, o.code);
  const sign = (raw: string, secret = PSECRET) => { const ts = String(Math.floor(now() / 1000)); return { 'paddle-signature': 'ts=' + ts + ';h1=' + createHmac('sha256', secret).update(ts + ':' + raw).digest('hex') }; };
  const ev = (type: string, total: string) => JSON.stringify({ event_id: 'evt_' + type, event_type: type, data: { id: 'txn_1', status: 'completed', currency_code: 'USD', custom_data: { code: o.code, uid: 'u7' }, details: { totals: { subtotal: '29000', tax: '0', total } } } });
  const bad = ev('transaction.completed', '29000');
  assert.equal((await call('POST', '/paddle', bad, sign(bad, 'other'))).status, 401);
  const low = ev('transaction.paid', '1000');
  await call('POST', '/paddle', low, sign(low));
  assert.equal(store.dump().accounts.get('u7')!.plan, 'free');
  assert.equal(store.dump().txs.get('paddle:txn_1')!.result, 'underpaid');
  // a real one for the same transaction id would be ignored now; use the next transaction of a fresh order
  const r2 = await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u7', rt, plan: 'sv', months: 1, currency: 'usd' });
  const o2 = r2.body as { code: string; amount: number };
  assert.equal(o2.amount, 900);
  const good = JSON.stringify({ event_type: 'transaction.completed', data: { id: 'txn_2', currency_code: 'USD', custom_data: { code: o2.code }, details: { totals: { total: '990' } } } });
  assert.equal((await call('POST', '/paddle', good, sign(good))).status, 200);
  const acc = store.dump().accounts.get('u7')!; assert.equal(acc.plan, 'sv'); assert.equal(acc.until, addMonths(now(), 1));
  const again = JSON.stringify({ event_type: 'transaction.paid', data: { id: 'txn_2', currency_code: 'USD', custom_data: { code: o2.code }, details: { totals: { total: '990' } } } });
  await call('POST', '/paddle', again, sign(again));
  assert.equal(store.dump().accounts.get('u7')!.until, acc.until, 'paid and completed of one transaction count once');
});

test('USD off when Paddle is not configured', async () => {
  const { call } = setup();
  const { rt } = (await call('POST', '/license', { mid: 'urn:uuid:machine-a' }, { authorization: 'Bearer tok:u8:x@y.org' })).body as { rt: string };
  assert.equal((await call('POST', '/checkout', { mid: 'urn:uuid:machine-a', uid: 'u8', rt, plan: 'sv', months: 1, currency: 'usd' })).status, 503);
  assert.equal((await call('POST', '/paddle', '{}', {})).status, 401);
  assert.equal(price('nc', 1, false, 'usd'), 2900); assert.equal(price('nc', 12, true, 'usd'), 14500);
});

test('owner: lifetime Research licence from OWNER_EMAILS, up to 10 machines, unaffected after the beta', async () => {
  const { call, d, store, tick } = setup();
  d.owners = ['chu-so-huu@vi-du.vn'];
  const auth = { authorization: 'Bearer tok:own:Chu-So-Huu@vi-du.vn' };
  const r = await call('POST', '/license', { mid: 'urn:uuid:owner-m1' }, auth);
  const p = readLicense((r.body as { license: string }).license);
  assert.equal(p.plan, 'nc'); assert.equal(p.until, null); assert.ok(p.features.includes('qe'));
  assert.equal(store.dump().accounts.get('own')!.lifetime, true);
  for (let i = 2; i <= 10; i++) assert.equal((await call('POST', '/license', { mid: 'urn:uuid:owner-m' + i }, auth)).status, 200);
  assert.equal((await call('POST', '/license', { mid: 'urn:uuid:owner-m11' }, auth)).status, 409);
  tick(400 * DAY);
  const { rt } = r.body as { rt: string };
  const later = readLicense(((await call('POST', '/license', { mid: 'urn:uuid:owner-m1', uid: 'own', rt })).body as { license: string }).license);
  assert.equal(later.plan, 'nc', 'still Research more than a year later');
  const other = readLicense(((await call('POST', '/license', { mid: 'urn:uuid:other-m1' }, { authorization: 'Bearer tok:u3:nguoi-khac@vi-du.vn' })).body as { license: string }).license);
  assert.equal(other.plan, 'free');
});

test('grants: plans given by hand in bench_grants (students), looked up at every licence', async () => {
  const { call, store, tick } = setup();
  const auth = { authorization: 'Bearer tok:sv1:Sinh-Vien@vi-du.vn' };
  const lic = async (extra: Record<string, unknown> = {}, h: Record<string, string> = auth) =>
    readLicense(((await call('POST', '/license', { mid: 'urn:uuid:sv-m1', ...extra }, h)).body as { license: string }).license);
  assert.equal((await lic()).plan, 'free', 'no grant yet');
  store.grants.set('sinh-vien@vi-du.vn', { note: 'nhóm' });                          // plan left out: Research
  let p = await lic();
  assert.equal(p.plan, 'nc'); assert.equal(p.until, null); assert.ok(p.features.includes('qe'));
  assert.equal(store.dump().accounts.get('sv1')!.plan, 'free', 'the grant is not written into the account');
  store.grants.set('sinh-vien@vi-du.vn', { plan: 'sv', until: '2027-06-30' });
  p = await lic();
  assert.equal(p.plan, 'sv'); assert.equal(p.until, Date.parse('2027-06-30T23:59:59+07:00'));
  assert.ok(!p.features.includes('qe') && p.features.includes('spectra'));
  assert.ok(p.features.includes('structure.build'), 'bench-4: the structure builder is in the Student plan');
  store.grants.set('sinh-vien@vi-du.vn', { plan: 'nc', until: '30/06/2027' });        // a typo: nothing rather than for ever
  assert.equal((await lic()).plan, 'free');
  store.grants.set('sinh-vien@vi-du.vn', { plan: 'nc', until: '2027-04-10' });
  const r = await call('POST', '/license', { mid: 'urn:uuid:sv-m1' }, auth);
  const { rt } = r.body as { rt: string };
  tick(20 * DAY);                                                                      // past the end: back to free at the next refresh
  assert.equal((await lic({ uid: 'sv1', rt }, {})).plan, 'free');
  store.grants.set('sinh-vien@vi-du.vn', { plan: 'nc' });
  assert.equal((await lic()).plan, 'nc');
  store.grants.delete('sinh-vien@vi-du.vn');                                           // removed: ends at the next licence
  assert.equal((await lic()).plan, 'free');
  // two machines, like any account
  store.grants.set('sinh-vien@vi-du.vn', {});
  assert.equal((await call('POST', '/license', { mid: 'urn:uuid:sv-m2' }, auth)).status, 200);
  assert.equal((await call('POST', '/license', { mid: 'urn:uuid:sv-m3' }, auth)).status, 409);
  // another account is not affected
  assert.equal((await lic({ mid: 'urn:uuid:x-m1' }, { authorization: 'Bearer tok:x:khac@vi-du.vn' })).plan, 'free');
});
