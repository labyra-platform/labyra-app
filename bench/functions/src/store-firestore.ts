/**
 * Firestore store of Labyra Bench licensing. Collections (top level, outside tenants/: a Bench account is a person, not a lab):
 *   bench_accounts/{uid}   plan, until, devices (refresh secrets kept only as SHA-256)
 *   bench_orders/{code}    one payable order
 *   bench_tx/{sepayId}     every transfer SePay reported, with what was done with it
 *   bench_grants/{email}   plans given by hand (the owner's students): plan, until 'YYYY-MM-DD', note. Typed in the console
 * Clients have no access to any of them (firestore.rules); only these functions read and write.
 */
import { getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { Account, Grant, Order, Tx } from './core.js';
import type { Store, TxStore } from './store.js';

const A = 'bench_accounts', O = 'bench_orders', T = 'bench_tx', G = 'bench_grants';

function plain<T>(snap: FirebaseFirestore.DocumentSnapshot): T | null {
  return snap.exists ? (snap.data() as T) : null;
}

function inTx(db: Firestore, t: Transaction): TxStore {
  // Firestore wants every read of a transaction before its first write; the handlers read first, then write.
  return {
    getAccount: async (uid) => plain<Account>(await t.get(db.collection(A).doc(uid))),
    putAccount: async (uid, a) => { t.set(db.collection(A).doc(uid), a); },
    getOrder: async (code) => (code ? plain<Order>(await t.get(db.collection(O).doc(code))) : null),
    putOrder: async (o) => { t.set(db.collection(O).doc(o.code), o); },
    getTx: async (id) => plain<Tx>(await t.get(db.collection(T).doc(String(id)))),
    putTx: async (x) => { t.set(db.collection(T).doc(String(x.id)), x); },
    getGrant: async (email) => (email ? plain<Grant>(await t.get(db.collection(G).doc(email.toLowerCase()))) : null),
  };
}

function defaultDb(): Firestore {
  const db = getFirestore();
  db.settings({ ignoreUndefinedProperties: true }); // optional fields left undefined are dropped, not rejected
  return db;
}

export function firestoreStore(db: Firestore = defaultDb()): Store {
  return {
    getAccount: async (uid) => plain<Account>(await db.collection(A).doc(uid).get()),
    putAccount: async (uid, a) => { await db.collection(A).doc(uid).set(a); },
    getOrder: async (code) => (code ? plain<Order>(await db.collection(O).doc(code).get()) : null),
    putOrder: async (o) => { await db.collection(O).doc(o.code).set(o); },
    getTx: async (id) => plain<Tx>(await db.collection(T).doc(String(id)).get()),
    putTx: async (x) => { await db.collection(T).doc(String(x.id)).set(x); },
    getGrant: async (email) => (email ? plain<Grant>(await db.collection(G).doc(email.toLowerCase()).get()) : null),
    tx: (fn) => db.runTransaction((t) => fn(inTx(db, t))),
    findPendingOrder: async (uid, plan, months, currency, now) => {
      const q = await db.collection(O).where('uid', '==', uid).where('status', '==', 'pending').get();
      const hit = q.docs.map((d) => d.data() as Order)
        .find((o) => o.plan === plan && o.months === months && (o.currency ?? 'vnd') === currency && o.expiresAt > now + 3_600_000);
      return hit ?? null;
    },
  };
}
