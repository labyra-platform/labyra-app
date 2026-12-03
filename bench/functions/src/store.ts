/**
 * Where accounts, orders and transfers live. Two implementations: Firestore (store-firestore.ts) and memory (tests).
 * Every change that reads then writes goes through tx() so two webhooks or two sign-ins cannot interleave.
 */
import type { Account, Order, Tx, Grant } from './core.js';

export interface TxStore {
  getAccount(uid: string): Promise<Account | null>;
  putAccount(uid: string, a: Account): Promise<void>;
  getOrder(code: string): Promise<Order | null>;
  putOrder(o: Order): Promise<void>;
  getTx(id: number | string): Promise<Tx | null>;
  putTx(t: Tx): Promise<void>;
  getGrant(email: string): Promise<Grant | null>; // bench_grants/{email in lower case}
}
export interface Store extends TxStore {
  tx<T>(fn: (s: TxStore) => Promise<T>): Promise<T>;
  findPendingOrder(uid: string, plan: string, months: number, currency: string, now: number): Promise<Order | null>;
}

function clone<T>(v: T | undefined): T | null { return v === undefined ? null : structuredClone(v); }

export function memoryStore(): Store & { dump(): { accounts: Map<string, Account>; orders: Map<string, Order>; txs: Map<string, Tx> }; grants: Map<string, Grant> } {
  const grants = new Map<string, Grant>();
  const accounts = new Map<string, Account>();
  const orders = new Map<string, Order>();
  const txs = new Map<string, Tx>();
  let chain: Promise<unknown> = Promise.resolve();
  const s: TxStore = {
    getAccount: async (uid) => clone(accounts.get(uid)),
    putAccount: async (uid, a) => { accounts.set(uid, structuredClone(a)); },
    getOrder: async (code) => clone(orders.get(code)),
    putOrder: async (o) => { orders.set(o.code, structuredClone(o)); },
    getTx: async (id) => clone(txs.get(String(id))),
    putTx: async (t) => { txs.set(String(t.id), structuredClone(t)); },
    getGrant: async (email) => clone(grants.get(email.toLowerCase())),
  };
  return {
    ...s,
    // serialised like a transaction: one at a time
    tx: <T>(fn: (x: TxStore) => Promise<T>) => {
      const run = chain.then(() => fn(s));
      chain = run.catch(() => undefined);
      return run;
    },
    findPendingOrder: async (uid, plan, months, currency, now) => {
      for (const o of orders.values()) {
        if (o.uid === uid && o.plan === plan && o.months === months && (o.currency ?? 'vnd') === currency && o.status === 'pending' && o.expiresAt > now + 3_600_000) return structuredClone(o);
      }
      return null;
    },
    dump: () => ({ accounts, orders, txs }),
    grants,
  };
}
