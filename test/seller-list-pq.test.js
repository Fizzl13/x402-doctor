'use strict';

// GET /api/v1/seller-list/signature (lib/seller-list-pq.js): the ML-DSA-65 signature under each version of the live list.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { ml_dsa65 } = require('@noble/post-quantum/ml-dsa.js');
const { createSellerListPq, memoryListSignatures, redisListSignatures } = require('../lib/seller-list-pq');
const { createPqSigner } = require('../lib/pq-cosign');
const { ListError } = require('../lib/seller-proof');
const { createApp } = require('../server');

const pq = createPqSigner({ PQ_SIGNER_SEED: '11'.repeat(32) }), stranger = createPqSigner({ PQ_SIGNER_SEED: '22'.repeat(32) });
const ON = { cluster: 'devnet', program: 'Prog1', list: 'List1', root: 'ab'.repeat(32), total: 507, paused: false, sequence: 20, published: '2026-12-30T05:10:36.000Z', index_day: '2026-12-30', current: true };
const quiet = { warn() {} };
function stand(o = {}) {
  const w = { v: { ...ON }, store: memoryListSignatures(), signed: 0 };
  const counting = { ...pq, cosign: (...a) => { w.signed++; return pq.cosign(...a); } };
  w.make = (more = {}) => createSellerListPq({ pq: counting, log: quiet, store: w.store, proofs: { version: async () => w.v, where: () => ({ cluster: 'devnet', list: 'List1' }) }, ...o, ...more });
  w.list = w.make();
  return w;
}
// Checked the way somebody outside does it, without this repository's own checker.
function verified(a) {
  const e = a.pq_cosignature, sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  assert.equal(a.payload_digest, sha(a.message));
  assert.equal(e.classicalPayloadDigest, a.payload_digest);
  assert.deepEqual(JSON.parse(a.message), a.statement);
  assert.equal(a.key.key_id, sha(Buffer.from(e.publicKeyBase64Url, 'base64url')));
  return ml_dsa65.verify(new Uint8Array(Buffer.from(e.signatureBase64Url, 'base64url')), new TextEncoder().encode(e.domainPrefix + a.payload_digest), new Uint8Array(Buffer.from(e.publicKeyBase64Url, 'base64url')));
}

test('the list on chain gets one signature, and everybody the same one', async () => {
  const w = stand();
  const [a, b] = await Promise.all([w.list.now(), w.list.now()]);
  assert.ok(verified(a));
  assert.deepEqual(a.statement, { type: 'fizzl-seller-list/1', signer: 'x402-doctor.fizzl.eu', cluster: 'devnet', program: 'Prog1', list: 'List1', sequence: 20, root: ON.root, total: 507, published: ON.published, index_day: '2026-12-30' });
  assert.deepEqual([a.signed, a.current, a.kept, a.key.key_id], [true, true, undefined, pq.keyId]);
  assert.deepEqual(b, a);
  assert.deepEqual(await w.make().now(), a); // after a restart
  assert.equal(w.signed, 1);
  assert.ok(!verified({ ...a, ...forged(a) }));
});

// The same signature under another root.
function forged(a) {
  const message = a.message.replace(ON.root, 'cd'.repeat(32)), payload_digest = crypto.createHash('sha256').update(message).digest('hex');
  return { message, payload_digest, statement: JSON.parse(message), pq_cosignature: { ...a.pq_cosignature, classicalPayloadDigest: payload_digest } };
}

test('a list on chain that is not the one worked out here gets none', async () => {
  const w = stand();
  await w.list.now();
  w.v = { ...ON, sequence: 21, root: 'ee'.repeat(32), current: false, why_not_current: 'not the last one read here' }; // the robot's key was stolen
  const a = await w.list.now();
  assert.deepEqual([a.signed, a.pq_cosignature, a.reason, a.on_chain.sequence], [false, undefined, 'not the last one read here', 21]);
  assert.equal(await w.list.at(21), null);
  assert.equal(w.signed, 1);
});

test('a version that was signed keeps its signature when its scan gets too old', async () => {
  const w = stand();
  const a = await w.list.now();
  w.v = { ...ON, current: false, why_not_current: 'stale' };
  for (const list of [w.list, w.make()]) assert.deepEqual(await list.now(), { ...a, current: false });
});

test('an older version by its number', async () => {
  const w = stand();
  const a = await w.list.now();
  w.v = { ...ON, sequence: 21, root: 'cd'.repeat(32), published: '2026-12-31T05:10:00.000Z' };
  assert.equal((await w.list.now()).statement.sequence, 21);
  const old = await w.list.at(20);
  assert.deepEqual([old.message, old.current], [a.message, undefined]);
  assert.ok(verified(old));
  assert.equal(await w.list.at(19), null);
  assert.equal(w.signed, 2);
});

test('what the store holds is not believed: another key, another root, or nonsense', async () => {
  const other = await stand({ pq: stranger }).list.now();
  const good = await stand().list.now();
  for (const bad of [{ message: other.message, pq_cosignature: other.pq_cosignature }, { ...forged(good) }, { message: 'x' }, {}]) {
    const w = stand();
    await w.store.first('devnet:List1:20', bad);
    assert.equal(await w.list.at(20), null);
    const a = await w.list.now();
    assert.ok(verified(a) && a.key.key_id === pq.keyId && a.statement.root === ON.root && a.kept === undefined);
    assert.ok(verified(await w.list.at(20))); // the good one took its place
  }
});

test('a list account that began again: the same number with another root gets a signature of its own', async () => {
  const w = stand(), old = await w.list.now(), root = 'cd'.repeat(32);
  w.v = { ...ON, root };
  for (const list of [w.list, w.make()]) { // one that remembers the old one, and one that finds the new one in the store
    const a = await list.now();
    assert.deepEqual([a.statement.root, a.kept, verified(a)], [root, undefined, true]);
  }
  assert.equal((await w.list.at(20)).statement.root, root);
  w.v = { ...ON, root: 'ef'.repeat(32), current: false, why_not_current: 'not read here' };
  assert.equal((await w.make().now()).signed, false);
  // Another server wrote the old one down while this one was signing.
  w.v = { ...ON, root };
  const late = await w.make({ store: { get: async () => null, first: async () => ({ message: old.message, pq_cosignature: old.pq_cosignature }) } }).now();
  assert.deepEqual([late.statement.root, late.kept, verified(late)], [root, false, true]);
});

test('a store that is away: signed all the same, once, and kept when it is back', async () => {
  let away = true;
  const inner = memoryListSignatures(), w = stand();
  const store = Object.fromEntries(['get', 'first', 'replace'].map((f) => [f, async (...a) => { if (away) throw new Error('away'); return inner[f](...a); }]));
  const list = w.make({ store });
  const a = await list.now(), b = await list.now();
  assert.deepEqual([a.kept, verified(a), b.message, w.signed], [false, true, a.message, 1]);
  assert.deepEqual(b.pq_cosignature, a.pq_cosignature);
  await assert.rejects(list.at(20), /away/);
  away = false;
  const c = await list.now();
  assert.deepEqual([c.kept, c.pq_cosignature, w.signed], [undefined, a.pq_cosignature, 1]);
  assert.deepEqual((await list.at(20)).pq_cosignature, a.pq_cosignature);
});

test('two servers at once: the first one written down counts for both', async () => {
  const w = stand(), one = w.make(), two = w.make();
  const [a, b] = await Promise.all([one.now(), two.now()]);
  assert.equal(w.signed, 2);
  assert.deepEqual(a.pq_cosignature, b.pq_cosignature);
});

test('in Redis: one key for each version, for 400 days, and a slow store holds nobody up', async () => {
  const kept = new Map(), calls = []; let slow = false;
  const client = { isReady: true, on() {}, async connect() {},
    get: async (k) => (slow ? new Promise(() => {}) : kept.get(k) ?? null),
    set: async (k, v, o) => { calls.push([k, o]); if (slow) return new Promise(() => {}); if (o.NX && kept.has(k)) return null; kept.set(k, v); return 'OK'; } };
  const store = redisListSignatures('redis://localhost:6379', { connect: () => client, log: quiet, answerMs: 40 });
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(store.ready, true);
  const w = stand(), a = await w.make({ store }).now();
  assert.deepEqual(calls, [['fizzl-list-pq:devnet:List1:20', { NX: true, EX: 400 * 86400 }]]);
  assert.deepEqual((await w.make({ store }).now()).pq_cosignature, a.pq_cosignature);
  slow = true;
  const start = Date.now(), b = await w.make({ store }).now();
  assert.ok(b.kept === false && verified(b) && Date.now() - start < 1000);
});

test('the route', async (t) => {
  t.mock.method(console, 'error', () => {});
  let v = ON, fail = null;
  const sellerProof = { version: async () => { if (fail) throw fail; return v; }, where: () => ({ cluster: 'devnet', list: 'List1' }), summary: async () => ({}), seller: async () => ({}) };
  const serve = async (env) => {
    const server = http.createServer(createApp({ allowPrivate: true, env, rateLimit: { windowMs: 60_000, max: 20 }, bazaarIndex: { lookup: async () => ({}) }, sellerProof }));
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    t.after(() => server.close());
    return async (q = '') => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/seller-list/signature${q}`); return { status: r.status, cache: r.headers.get('cache-control'), cors: r.headers.get('access-control-allow-origin'), body: await r.json() }; };
  };
  const ask = await serve({ RECEIPT_SIGNER_SECRET: 'list-test-secret-that-is-long-enough', PQ_SIGNER_SEED: '11'.repeat(32) });
  const a = await ask();
  assert.deepEqual([a.status, a.cache, a.cors, verified(a.body)], [200, 'public, max-age=30', '*', true]);
  assert.deepEqual([(await ask('?sequence=20')).body.message, (await ask('?sequence=20')).cache], [a.body.message, 'public, max-age=86400']);
  assert.equal((await ask('?sequence=19')).status, 404);
  for (const q of ['?sequence=', '?sequence=0', '?sequence=1e3', '?sequence=-1', '?sequence=2&sequence=3', `?sequence=${'9'.repeat(16)}`]) assert.equal((await ask(q)).status, 400, q);
  v = { ...ON, sequence: 21, root: 'ee'.repeat(32), current: false, why_not_current: 'not read here' };
  const no = await ask();
  assert.deepEqual([no.status, no.cache, no.body.signed], [409, 'no-store', false]);
  fail = new ListError('chain_unreachable', 'Solana devnet did not answer.');
  assert.deepEqual([(await ask()).status, (await ask()).body.error], [503, 'chain_unreachable']);
  fail = new Error('a secret detail');
  assert.deepEqual((await ask()).body, { error: 'unavailable', message: 'Try again in a minute.' });
  const off = await (await serve({}))(); // no key on this server
  assert.deepEqual([off.status, off.body.error], [503, 'not_configured']);
});
