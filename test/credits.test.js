// Prepaid credits (lib/credits.js): buy a pack with a real x402 payment (mock facilitator that
// verifies the EIP-3009 signature), then pay calls from the credit key without a new payment.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { wrapFetchWithPayment, x402Client } = require('@x402/fetch');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { createApp } = require('../server');
const credits = require('../lib/credits');

const BASE = 'eip155:8453';
const PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const servers = [];
const state = { settle: 0 };
const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  servers.push(server);
});
const json = (res, value) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
async function body(req) { let raw = ''; for await (const c of req) raw += c; return raw ? JSON.parse(raw) : {}; }

let api; let targetUrl; let store;
test.before(async () => {
  const facilitatorUrl = await listen(async (req, res) => {
    if (req.url.endsWith('/supported')) return json(res, { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} });
    const { paymentPayload } = await body(req);
    const from = paymentPayload.payload.authorization.from;
    if (req.url.endsWith('/verify')) return json(res, { isValid: true, payer: from });
    state.settle++;
    return json(res, { success: true, transaction: '0xsettled', network: BASE, payer: from });
  });
  targetUrl = await listen((_req, res) => {
    const challenge = { x402Version: 2, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: PAY_TO_BASE, maxTimeoutSeconds: 60 }] };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    json(res, challenge);
  });
  store = credits.memoryStore();
  const env = { AGENT_PAYOUT_WALLET: PAY_TO_BASE, FACILITATOR_URL: facilitatorUrl };
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, creditStore: store });
  api = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
});
test.after(() => servers.forEach((s) => s.close()));

test('costs are the route prices in tenths of a cent', () => {
  assert.deepEqual(credits.creditCosts({ a: '$0.001', b: '$0.005', c: '$0.01', d: '$0.05', e: 'free' }), { a: 1, b: 5, c: 10, d: 50 });
});

test('credit info is free and lists the packs; the paid routes carry the bulk hint', async () => {
  const info = await (await fetch(`${api}/api/v1/credits`)).json();
  assert.equal(info.packs['1000'].price_usd, '0.80');
  assert.equal(info.costs['GET /api/v1/preflight'], 1);
  assert.equal(info.costs['GET /api/v1/fix'], 50);
  const res = await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}`);
  assert.equal(res.status, 402);
  const challenge = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
  assert.match(challenge.resource.description, /Bulk: 1000 credits for \$0\.80/);
});

test('a pack is sold for $0.80 over x402; the key then pays calls without a new payment', async () => {
  const unpaid = await fetch(`${api}/api/v1/credits/1000`);
  assert.equal(unpaid.status, 402);
  const client = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE));
  client.register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
  const bought = await wrapFetchWithPayment(fetch, client)(`${api}/api/v1/credits/1000`);
  assert.equal(bought.status, 200);
  const pack = await bought.json();
  assert.ok(credits.isKey(pack.credit_key));
  assert.match(credits.hashKey(pack.credit_key), /^[0-9a-f]{64}$/);
  assert.equal(await store.balance(pack.credit_key), null, 'the store knows the hash, not the key');
  assert.equal(pack.credits, 1000);
  const settled = state.settle;

  const res = await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}`, { headers: { 'x-credit-key': pack.credit_key } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-credit-status'), 'paid');
  assert.equal(res.headers.get('cache-control'), 'private, no-store', 'no CDN may serve a paid answer to someone else');
  assert.equal(res.headers.get('x-credits-remaining'), '999');
  assert.equal(state.settle, settled, 'no new payment');

  const bal = await (await fetch(`${api}/api/v1/credits`, { headers: { 'x-credit-key': pack.credit_key } })).json();
  assert.equal(bal.credits, 999);
});

test('a failed call gives its credits back; an unknown key falls through to the 402', async () => {
  const key = credits.newKey();
  await store.issue(credits.hashKey(key), 20, 365);
  const bad = await fetch(`${api}/api/v1/diagnose?url=not-a-url`, { headers: { 'x-credit-key': key } });
  assert.equal(bad.status, 400);
  assert.equal((await store.balance(credits.hashKey(key))).credits, 20);
  const res = await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent(targetUrl)}`, { headers: { 'x-credit-key': credits.newKey() } });
  assert.equal(res.status, 402);
  assert.equal(res.headers.get('x-credit-status'), 'unknown');
});

test('too few credits: the normal 402, with what is left', async () => {
  const key = credits.newKey();
  await store.issue(credits.hashKey(key), 3, 365);
  const res = await fetch(`${api}/api/v1/diagnose?url=${encodeURIComponent(targetUrl)}`, { headers: { 'x-credit-key': key } });
  assert.equal(res.status, 402);
  assert.equal(res.headers.get('x-credit-status'), 'insufficient');
  assert.equal(res.headers.get('x-credits-remaining'), '3');
});

test('no pack sale while the store is not connected', async () => {
  const off = createApp({ allowPrivate: true, env: { AGENT_PAYOUT_WALLET: PAY_TO_BASE, FACILITATOR_URL: 'http://127.0.0.1:1' }, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, creditStore: { ...credits.memoryStore(), ready: false } });
  const url = await new Promise((resolve) => { const s = off.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
  for (const path of ['/api/v1/credits/1000', '/api/v1/credits/1000/', '/API/v1/Credits/1000']) assert.equal((await fetch(url + path)).status, 503, path);
});

// Redis as credits.js uses it, with a connection that can drop.
function fakeRedis() {
  const kept = new Map(), redis = { up: true, answers: true, kept, later: [] };
  const answer = (value) => (redis.answers ? Promise.resolve(value) : new Promise(() => {}));
  redis.connect = () => ({
    get isReady() { return redis.up; },
    on() {}, async connect() {},
    ping: () => answer('PONG'),
    set: async (k, v) => { await answer(); kept.set(k, Number(v)); return 'OK'; },
    get: (k) => answer(kept.has(k) ? String(kept.get(k)) : null),
    ttl: () => answer(1000),
    // Asked while it is away: node-redis keeps it for later. While it hangs, the answer comes later too.
    eval: (script, { keys: [k], arguments: [n] }) => {
      const run = () => {
        if (/DECRBY/.test(script) && kept.get(k) < n) return -2 - kept.get(k);
        const left = kept.get(k) + (/DECRBY/.test(script) ? -n : Number(n)); kept.set(k, left); return left;
      };
      if (redis.up && redis.answers) return Promise.resolve(run());
      return new Promise((resolve, reject) => { redis.later.push(() => resolve(run())); redis.breaks = () => reject(new Error('Socket closed unexpectedly')); });
    },
  });
  return redis;
}
const quiet = { log() {}, warn() {} };

test('no pack sale after the store went away either, nor while it is connected and does not answer', async (t) => {
  t.mock.method(console, 'error', () => {});
  const redis = fakeRedis();
  const store2 = credits.redisStore('redis://127.0.0.1:1', { connect: redis.connect, log: quiet, timeoutMs: 50 });
  await new Promise((resolve) => setImmediate(resolve));
  const facilitatorUrl = await listen(async (req, res) => {
    if (req.url.endsWith('/supported')) return json(res, { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} });
    const { paymentPayload } = await body(req);
    if (req.url.endsWith('/verify')) { if (redis.goes) redis.up = false; if (redis.hangs) redis.answers = false; return json(res, { isValid: true, payer: paymentPayload.payload.authorization.from }); }
    state.settle++;
    return json(res, { success: true, transaction: '0xsettled', network: BASE, payer: paymentPayload.payload.authorization.from });
  });
  const app = createApp({ allowPrivate: true, env: { AGENT_PAYOUT_WALLET: PAY_TO_BASE, FACILITATOR_URL: facilitatorUrl }, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, creditStore: store2 });
  const url = await listen(app);
  const info = async () => (await (await fetch(`${url}/api/v1/credits`)).json()).on_sale;
  const buyPack = async () => {
    const client = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE));
    client.register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
    return wrapFetchWithPayment(fetch, client)(`${url}/api/v1/credits/1000`);
  };
  assert.equal(await info(), true);
  assert.equal((await buyPack()).status, 200);
  assert.deepEqual([...redis.kept.values()], [1000]);
  const settled = state.settle;

  redis.answers = false; // still connected, as far as it knows
  const refused = async (headers) => { const res = await fetch(`${url}/api/v1/credits/1000`, { headers }); return [res.status, (await res.json()).message]; };
  const [status, message] = await refused();
  assert.equal(status, 503, 'asked, and no answer');
  assert.doesNotMatch(message, /on chain/);
  for (const name of ['payment-signature', 'x-payment']) assert.match((await refused({ [name]: 'e30=' })).join(), /^503,.*already on chain .*within 3 minutes.*frits@fizzl\.eu/, 'who paid already hears what to do');
  redis.answers = true;
  assert.equal((await fetch(`${url}/api/v1/credits/1000`)).status, 402);
  redis.hangs = true; // while the buyer's payment is being checked
  const late = await buyPack();
  const said = await late.json();
  assert.deepEqual([late.status, said.error], [503, 'credits_unavailable']);
  assert.match(said.message, /^The credits could not be stored.*within 3 minutes.*frits@fizzl\.eu/);
  redis.hangs = false; redis.answers = true;
  redis.goes = true;
  const lost = await buyPack();
  assert.deepEqual([lost.status, (await lost.json()).error], [503, 'credits_unavailable']);
  assert.equal(state.settle, settled, 'and nothing was settled');
  assert.equal(await info(), false);
  assert.equal((await fetch(`${url}/api/v1/credits/1000`)).status, 503);
  redis.goes = false; redis.up = true;
  assert.equal(await info(), true, 'back');
  assert.equal((await buyPack()).status, 200);
});

test('credits are given back also when the store went away meanwhile; before it was ever there, nothing was taken', async () => {
  const redis = fakeRedis();
  const s = credits.redisStore('redis://127.0.0.1:1', { connect: redis.connect, log: quiet, timeoutMs: 30 });
  await assert.rejects(s.refund('h', 5), /not connected/);
  await new Promise((resolve) => setImmediate(resolve));
  await s.issue('h', 10, 365);
  redis.up = false;
  await assert.rejects(s.take('h', 5), /not connected/);
  await assert.rejects(s.refund('h', 5), /did not answer/); // nobody waits until it is back
  assert.equal(redis.later.length, 0, 'not sent before the connection works');
  redis.up = true;
  for (const end = Date.now() + 5000; [...redis.kept.values()][0] !== 15 && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal([...redis.kept.values()][0], 15);
});

test('connected, and not yet able to do what is asked: no packs until it is', async () => {
  const redis = fakeRedis(), said = ['NOAUTH Authentication required.', 'LOADING Redis is loading the dataset in memory'];
  const warned = [], connect = () => { const c = redis.connect(); const { ping } = c; c.ping = () => (said.length ? Promise.reject(new Error(said.shift())) : ping()); return c; };
  const s = credits.redisStore('redis://127.0.0.1:1', { connect, log: { log() {}, warn: (m) => warned.push(m) }, timeoutMs: 50, pingAgainMs: 20 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([s.ready, await s.up(), warned.length], [false, false, 1]);
  assert.match(warned[0], /off until redis answers: NOAUTH/);
  for (const end = Date.now() + 5000; !s.ready && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([s.ready, await s.up(), warned.length], [true, true, 1]);
});

test('a store that hangs: nobody waits for it, and credits it takes after all are given back', async () => {
  const redis = fakeRedis();
  const warned = [];
  const s = credits.redisStore('redis://127.0.0.1:1', { connect: redis.connect, log: { log() {}, warn: (m) => warned.push(m) }, timeoutMs: 30 });
  await new Promise((resolve) => setImmediate(resolve));
  await s.issue('h', 10, 365);
  redis.answers = false;
  await assert.rejects(s.balance('h'), /did not answer/);
  await assert.rejects(s.take('h', 4), /did not answer/);
  redis.answers = true;
  assert.equal([...redis.kept.values()][0], 10);
  redis.later.forEach((send) => send());
  assert.equal([...redis.kept.values()][0], 6);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await s.balance('h')).credits, 10);
  assert.deepEqual(await s.take('h', 4), { ok: true, credits: 6 });
  // Too few of them: nothing was taken, so nothing is given back.
  redis.answers = false; redis.later = [];
  await assert.rejects(s.take('h', 9), /did not answer/);
  redis.answers = true;
  redis.later.forEach((send) => send());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await s.balance('h')).credits, 6);
  assert.deepEqual(warned, []);
  // The connection breaks before it said anything: that goes into the log.
  redis.answers = false;
  await assert.rejects(s.take('h', 1), /did not answer/);
  redis.breaks();
  await assert.rejects(s.refund('h', 1), /did not answer/);
  redis.breaks();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(warned.join(), /1 of h: taken or not is unknown.*1 of h that come back: done or not is unknown/);
});

test('credits taken for a call that then fails are given back, and kept for one that succeeds', async () => {
  const mem = credits.memoryStore(), key = credits.newKey(), hash = credits.hashKey(key);
  await mem.issue(hash, 20, 365);
  const seen = [];
  const app = require('express')();
  app.use(credits.payWithCredits({ store: mem, costs: { 'GET /paid': 5 } }));
  app.get('/paid', async (req, res) => { seen.push((await mem.balance(hash)).credits); res.status(Number(req.query.status)).json({}); });
  const at = await listen(app);
  for (const [status, left] of [[502, 20], [400, 20], [200, 15]]) {
    const res = await fetch(`${at}/paid?status=${status}`, { headers: { 'x-credit-key': key } });
    assert.deepEqual([res.status, res.headers.get('x-credits-remaining')], [status, '15']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await mem.balance(hash)).credits, left);
  }
  assert.deepEqual(seen, [15, 15, 15], 'taken before the answer is made');
});
