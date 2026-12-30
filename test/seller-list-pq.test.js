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
const ON = { cluster: 'devnet', program: 'Prog1', list: 'List1', root: 'ab'.repeat(32), total: 507, paused: false, sequence: 20, published: '2026-12-30T05:10:36.000Z', current: true };
const KEY = 'devnet:List1:20', quiet = { warn() {} };
const lasting = (o) => ({ ...memoryListSignatures(o), durable: true });
const text = (a) => JSON.stringify({ message: a.message, pq_cosignature: a.pq_cosignature });
function stand(o = {}) {
  const w = { v: { ...ON }, why: null, store: lasting(), signed: 0, warned: [] };
  const mine = o.pq || pq, counting = { ...mine, cosign: (...a) => { w.signed++; return mine.cosign(...a); } };
  const proofs = { version: async () => w.v, toSign: async () => ({ ...w.v, why: w.v.current ? w.why : w.v.why_not_current }), where: () => ({ cluster: 'devnet', program: 'Prog1', list: 'List1' }) };
  w.make = (more = {}) => createSellerListPq({ log: { warn: (l) => w.warned.push(l) }, store: w.store, proofs, ...o, ...more, pq: counting });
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
  assert.deepEqual(a.statement, { type: 'fizzl-seller-list/1', signer: 'x402-doctor.fizzl.eu', cluster: 'devnet', program: 'Prog1', list: 'List1', sequence: 20, root: ON.root, total: 507, published: ON.published });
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

test('many ask one after another while the store is slow: signed once, written down once, all the same answer', async () => {
  for (const [getMs, putMs, fails] of [[2, 2], [20, 60], [30, 30, true]]) {
    const w = stand(), inner = memoryListSignatures(), wait = (ms) => new Promise((ok) => setTimeout(ok, ms)); let puts = 0;
    const list = w.make({ store: { durable: true, get: async (k) => { await wait(getMs); if (fails) throw new Error('away'); return inner.get(k); }, put: async (...a) => { puts++; await wait(putMs); if (fails) throw new Error('away'); return inner.put(...a); } } });
    const all = await Promise.all(Array.from({ length: 25 }, async (_, i) => { await wait(i * 4); return list.now(); }));
    assert.equal(w.signed, 1);
    assert.equal(new Set(all.map((a) => a.pq_cosignature.signatureBase64Url)).size, 1);
    if (!fails) assert.equal(puts, 1);
  }
});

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

test('a list that may not be signed: the reason, and no signature', async () => {
  const w = stand();
  w.why = 'There is a newer scan, and its list is not on chain yet.';
  const a = await w.list.now();
  assert.deepEqual([a.signed, a.reason, a.on_chain.root, w.signed], [false, w.why, ON.root, 0]);
  // The chain went on between the question and the signature.
  const moved = await w.make({ proofs: { version: async () => ON, toSign: async () => ({ ...ON, sequence: 21, why: null }) } }).now();
  assert.deepEqual([moved.signed, w.signed], [false, 0]);
  assert.match(moved.reason, /changed just now/);
});

test('what the store holds is not believed: nonsense, another root, another version or another type is written over', async () => {
  const good = await stand().list.now(), old = stand(); old.v.sequence = 7;
  const seven = await old.list.now(), more = stand(); more.v.total = 999_999;
  const other = text(await more.list.now()); // the same version and root, another number of sellers: `at` can't see that, `now` can
  const changed = (a, b) => { const message = good.message.replace(a, b); return JSON.stringify({ message, pq_cosignature: pq.cosign(crypto.createHash('sha256').update(message).digest('hex')) }); };
  for (const bad of ['x', '', 'null', '[]', '{}', '{"message":"x"}', JSON.stringify({ ...forged(good) }), text(seven), changed('fizzl-seller-list/1', 'fizzl-something/1'), changed('x402-doctor.fizzl.eu', 'other.example'), other]) {
    const w = stand();
    await w.store.put(KEY, bad);
    if (bad !== other) assert.equal(await w.list.at(20), null, bad.slice(0, 40));
    const a = await w.list.now();
    assert.ok(verified(a) && a.key.key_id === pq.keyId && a.statement.root === ON.root && a.kept === undefined, bad.slice(0, 40));
    assert.equal((await w.list.at(20)).message, a.message); // the good one took its place
    assert.deepEqual([(await w.make().now()).pq_cosignature, w.signed], [a.pq_cosignature, 1]);
  }
});

test('another key: a retired one still counts, an unknown one is not written over and somebody is told', async () => {
  const before = await stand({ pq: stranger }).list.now();
  const w = stand(), known = w.make({ retired: [stranger.keyId] });
  await w.store.put(KEY, text(before));
  assert.deepEqual([(await known.now()).pq_cosignature, (await known.at(20)).key.key_id, w.signed], [before.pq_cosignature, stranger.keyId, 0]);
  const a = await w.list.now();
  assert.deepEqual([a.key.key_id, a.kept, await w.list.at(20), await w.store.get(KEY)], [pq.keyId, false, null, text(before)]);
  assert.match(w.warned.join(), /a key that is not known here/);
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
  const late = await w.make({ store: { durable: true, get: async () => null, put: async () => text(old) } }).now();
  assert.deepEqual([late.statement.root, late.kept, verified(late)], [root, false, true]);
});

test('a store that is away: signed all the same, once, and kept when it is back', async () => {
  let away = true;
  const inner = memoryListSignatures(), w = stand();
  const store = { durable: true, ...Object.fromEntries(['get', 'put'].map((f) => [f, async (...a) => { if (away) throw new Error('away'); return inner[f](...a); }])) };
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

test('without a store that lasts it says so, and does not grow', async () => {
  const w = stand({ store: memoryListSignatures({ max: 2 }) });
  for (const sequence of [20, 21, 22]) { w.v = { ...ON, sequence }; assert.deepEqual([(await w.list.now()).kept, (await w.list.now()).kept, w.signed], [false, false, sequence - 19]); }
  const kept = await w.list.at(22);
  assert.deepEqual([await w.list.at(20), kept.statement.sequence, kept.kept], [null, 22, false]);
  assert.equal(redisListSignatures('nonsense', { log: quiet }).durable, false);
});

test('two servers at once: the first one written down counts for both, also when nonsense was there', async () => {
  for (const there of [null, 'x']) {
    const w = stand(), one = w.make(), two = w.make();
    if (there) await w.store.put(KEY, there);
    const [a, b] = await Promise.all([one.now(), two.now()]);
    assert.equal(w.signed, 2);
    assert.deepEqual(a.pq_cosignature, b.pq_cosignature);
  }
});

test('in Redis: one key for each version, for 400 days, and a slow store holds nobody up', async () => {
  const kept = new Map(), calls = []; let slow = false;
  const client = { isReady: true, on() {}, async connect() {},
    get: async (k) => (slow ? new Promise(() => {}) : kept.get(k) ?? null),
    eval: async (script, { keys: [k], arguments: [v, ttl, again, over] }) => { calls.push([k, ttl, again]); if (slow) return new Promise(() => {}); assert.match(script, /'SET', KEYS\[1\], ARGV\[1\], 'EX', ARGV\[2\]/); if (kept.has(k) && !(again === '1' && kept.get(k) === over)) return kept.get(k); kept.set(k, v); return v; } };
  const store = redisListSignatures('redis://localhost:6379', { connect: () => client, log: quiet, answerMs: 40 });
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(store.ready, true);
  const w = stand(), a = await w.make({ store }).now();
  assert.deepEqual(calls, [[`fizzl-list-pq:${KEY}`, String(400 * 86400), '0']]);
  assert.deepEqual((await w.make({ store }).now()).pq_cosignature, a.pq_cosignature);
  kept.set(`fizzl-list-pq:${KEY}`, 'nonsense');
  assert.equal((await w.make({ store }).now()).kept, undefined);
  assert.equal(JSON.parse(kept.get(`fizzl-list-pq:${KEY}`)).message, a.message);
  slow = true;
  const start = Date.now(), b = await w.make({ store }).now();
  assert.ok(b.kept === false && verified(b) && Date.now() - start < 1000);
});

test('the route', async (t) => {
  t.mock.method(console, 'error', () => {});
  let v = ON, fail = null;
  const sellerProof = { version: async () => { if (fail) throw fail; return v; }, toSign: async () => ({ ...v, why: v.why_not_current ?? null }), where: () => ({ cluster: 'devnet', program: 'Prog1', list: 'List1' }), summary: async () => ({}), seller: async () => ({}) };
  const serve = async (env, listSignatures = null, max = 20) => {
    const server = http.createServer(createApp({ allowPrivate: true, env, rateLimit: { windowMs: 60_000, max }, bazaarIndex: { lookup: async () => ({}) }, sellerProof, listSignatures }));
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    t.after(() => server.close());
    const ask = async (q = '') => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/seller-list/signature${q}`); return { status: r.status, cache: r.headers.get('cache-control'), cors: r.headers.get('access-control-allow-origin'), body: await r.json() }; };
    return Object.assign(ask, { keys: async () => (await fetch(`http://127.0.0.1:${server.address().port}/.well-known/fizzl-pq-keys.json`)).json() });
  };
  const env = { RECEIPT_SIGNER_SECRET: 'list-test-secret-that-is-long-enough', PQ_SIGNER_SEED: '11'.repeat(32) };
  const ask = await serve(env, lasting());
  const a = await ask();
  assert.deepEqual([a.status, a.cache, a.cors, verified(a.body)], [200, 'public, max-age=30', '*', true]);
  assert.equal((await ask.keys()).keys[0].kid, a.body.key.key_id);
  assert.deepEqual([(await ask('?sequence=20')).body.message, (await ask('?sequence=20')).cache], [a.body.message, 'public, max-age=86400']);
  assert.equal((await ask('?sequence=19')).status, 404);
  for (const q of ['?sequence=', '?sequence=0', '?sequence=1e3', '?sequence=-1', '?sequence=2&sequence=3', `?sequence=${'9'.repeat(16)}`]) assert.equal((await ask(q)).status, 400, q);
  v = { ...ON, sequence: 21, root: 'ee'.repeat(32), current: false, why_not_current: 'not read here' };
  const no = await ask();
  assert.deepEqual([no.status, no.cache, no.body.signed], [409, 'no-store', false]);
  fail = new ListError('chain_unreachable', 'Solana devnet did not answer.');
  assert.deepEqual([(await ask()).status, (await ask()).body.error], [503, 'chain_unreachable']);
  fail = Object.assign(new Error('read ECONNRESET 10.0.0.1'), { code: 'ECONNRESET' });
  assert.deepEqual((await ask()).body, { error: 'unavailable', message: 'Try again in a minute.' });
  fail = null; v = ON;
  const off = await (await serve({}))(); // no key on this server
  assert.deepEqual([off.status, off.body.error], [503, 'not_configured']);
  // Without Redis: signed, not kept, and no cache keeps it either. A retired key is published.
  const bare = await serve({ ...env, PQ_RETIRED_KEY_IDS: `x, ${stranger.keyId.toUpperCase()}` }, null, 1), b = await bare();
  assert.deepEqual([b.status, b.body.kept, b.cache], [200, false, 'no-store']);
  assert.deepEqual((await bare.keys()).retired_key_ids, [stranger.keyId]);
  const before = await stand({ pq: stranger }).list.now(), store = lasting();
  await store.put(KEY, text(before));
  assert.equal((await (await serve({ ...env, PQ_RETIRED_KEY_IDS: stranger.keyId }, store))()).body.key.key_id, stranger.keyId);
  await bare(); await bare();
  assert.equal((await bare()).status, 429);
});

test('with CREDITS_REDIS_URL the signatures go to that Redis', () => {
  const src = require('node:fs').readFileSync(require.resolve('../server'), 'utf8');
  assert.match(src, /env\.CREDITS_REDIS_URL && signer\?\.pq \? redisListSignatures\(env\.CREDITS_REDIS_URL\) : memoryListSignatures\(\)/);
});
