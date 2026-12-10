'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redisDeliveryStore, memoryDeliveryStore } = require('../lib/delivery-store');

// A Redis stand-in with only what the store uses.
function fakeRedis() {
  const hashes = new Map(); const keys = new Map(); const ttl = new Map(); const handlers = {};
  return {
    data: { hashes, keys, ttl },
    createClient: () => ({
      on(ev, fn) { handlers[ev] = fn; },
      async connect() { handlers.ready?.(); },
      async hSet(k, f, v) { if (!hashes.has(k)) hashes.set(k, new Map()); hashes.get(k).set(f, v); },
      async expire(k, s) { ttl.set(k, s); },
      async hGet(k, f) { return hashes.get(k)?.get(f) ?? null; },
      async hGetAll(k) { return Object.fromEntries(hashes.get(k) ?? []); },
      async set(k, v, o) { keys.set(k, v); ttl.set(k, o?.EX); },
      async get(k) { return keys.get(k) ?? null; },
    }),
  };
}

const rec = (tx) => ({ v: 1, day: '2026-12-12', at: '2026-12-12T10:00:00.000Z', network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', tx, fingerprint: 'fzp:x', resource_sha256: 'a'.repeat(64), status: 200, body_sha256: 'b'.repeat(64), jev: null });

test('redis store: a CCD record is found by its tx, kept as long as its day; others are not indexed', async () => {
  const r = fakeRedis();
  const store = redisDeliveryStore('redis://localhost:6379', { connect: r.createClient, log: { warn() {} } });
  await new Promise((s) => setImmediate(s));
  const tx = 'ab'.repeat(32);
  await store.put(rec(tx), `fzp:${'1'.repeat(64)}`);
  await store.put(rec(null), `fzp:${'2'.repeat(64)}`);
  assert.deepEqual(await store.byTx(tx), { day: '2026-12-12', key: `fzp:${'1'.repeat(64)}` });
  assert.equal(await store.byTx('cd'.repeat(32)), null);
  assert.equal(await store.byTx('not hex'), null);
  assert.equal(r.data.keys.size, 1, 'only the record with a tx is indexed');
  assert.equal(r.data.ttl.get(`fizzl-deliveries:tx:${tx}`), r.data.ttl.get('fizzl-deliveries:2026-12-12'));
  assert.equal((await store.day('2026-12-12')).length, 2);
});

test('memory store: the tx index forgets a day that is dropped', async () => {
  const store = memoryDeliveryStore({ maxDays: 1 });
  const tx = 'ab'.repeat(32);
  await store.put(rec(tx), 'k1');
  assert.deepEqual(await store.byTx(tx), { day: '2026-12-12', key: 'k1' });
  await store.put({ ...rec(null), day: '2026-12-13' }, 'k2');
  assert.equal(await store.byTx(tx), null);
});
