const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { keccak256, stringToHex, getAddress } = require('viem');
const { privateKeyToAccount } = require('viem/accounts');
const { createMppPay, unlessMppPaid, atomicUsdc, BASE_USDC, RpcRefused } = require('../lib/mpp-pay');
const { createPaymentLock } = require('../lib/payment-lock');
const { parseChallenges } = require('../lib/mpp');

const PAY_TO = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const agent = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const quiet = { warn() {} };

// A paid route behind MPP and a stand-in for the x402 paywall, with a fake facilitator.
function serve({ verify = { isValid: true }, settle = { success: true, transaction: '0xabc', payer: agent.address }, status = 200, noteSent } = {}) {
  const calls = { verify: 0, settle: 0, x402: 0 };
  const facilitator = {
    async verify(payload, req) { calls.verify++; calls.payload = payload; calls.requirements = req; return verify; },
    async settle() { calls.settle++; return settle; },
  };
  const mpp = createMppPay({ secret: 'test-secret', realm: 'doctor.test', recipient: PAY_TO, routes: { 'GET /paid': '$0.01' }, facilitator, noteSent, log: quiet });
  const app = express();
  app.use(mpp.middleware);
  app.use(unlessMppPaid((req, res, next) => {
    if (req.path !== '/paid') return next();
    calls.x402++;
    res.status(402).json({ x402Version: 2, accepts: [] });
  }));
  app.get('/paid', (req, res) => res.status(status).json({ ok: status === 200, locals: res.locals.mppPayment || null }));
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, () => resolve({ base: `http://127.0.0.1:${server.address().port}`, calls, close: () => server.close() }));
  });
}

// What an mppx evm client sends for a challenge.
async function credentialFor(challenge, { value, nonce, to = challenge.request.recipient } = {}) {
  const n = nonce || keccak256(stringToHex(JSON.stringify([challenge.id, challenge.realm])));
  const validBefore = String(Math.floor(Date.parse(challenge.expires) / 1000));
  const v = value || challenge.request.amount;
  const signature = await agent.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: challenge.request.currency },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { from: agent.address, to, value: BigInt(v), validAfter: 0n, validBefore: BigInt(validBefore), nonce: n },
  });
  const { request, ...rest } = challenge;
  const wire = { challenge: { ...rest, request: challenge.requestRaw }, payload: { type: 'authorization', from: agent.address, to, value: v, validAfter: '0', validBefore, nonce: n, signature }, source: `did:pkh:eip155:8453:${agent.address}` };
  return `Payment ${Buffer.from(JSON.stringify(wire)).toString('base64url')}`;
}

async function challengeFrom(base) {
  const res = await fetch(`${base}/paid`);
  assert.equal(res.status, 402);
  const [{ params, request }] = parseChallenges(res.headers.get('www-authenticate'));
  return { ...params, request, requestRaw: params.request };
}

test('atomicUsdc turns a $ price into 6-decimal units', () => {
  assert.equal(atomicUsdc('$0.01'), '10000');
  assert.equal(atomicUsdc('$0.001'), '1000');
  assert.equal(atomicUsdc('1.5'), '1500000');
  assert.throws(() => atomicUsdc('ten'));
});

test('the 402 carries an MPP evm challenge next to x402', async (t) => {
  const s = await serve(); t.after(s.close);
  const c = await challengeFrom(s.base);
  assert.equal(c.method, 'evm');
  assert.equal(c.intent, 'charge');
  assert.equal(c.realm, 'doctor.test');
  assert.deepEqual(c.request, { amount: '10000', currency: BASE_USDC, methodDetails: { chainId: 8453, credentialTypes: ['authorization'], decimals: 6 }, recipient: PAY_TO });
  assert.ok(Date.parse(c.expires) > Date.now());
  assert.equal(s.calls.x402, 1);
});

test('a valid credential is verified, served, then settled, with a receipt', async (t) => {
  const s = await serve(); t.after(s.close);
  const c = await challengeFrom(s.base);
  const res = await fetch(`${s.base}/paid`, { headers: { authorization: await credentialFor(c) } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.locals, null); // set when settled, after the handler
  assert.equal(s.calls.x402, 1); // only for the first, unpaid request
  assert.equal(s.calls.verify, 1);
  assert.equal(s.calls.settle, 1);
  assert.equal(s.calls.requirements.network, 'eip155:8453');
  assert.equal(s.calls.requirements.amount, '10000');
  assert.equal(s.calls.payload.payload.authorization.from, agent.address);
  const receipt = JSON.parse(Buffer.from(res.headers.get('payment-receipt'), 'base64url').toString());
  assert.equal(receipt.method, 'evm');
  assert.equal(receipt.reference, '0xabc');
  assert.equal(receipt.status, 'success');
});

test('a failed answer is never settled', async (t) => {
  const s = await serve({ status: 502 }); t.after(s.close);
  const c = await challengeFrom(s.base);
  const res = await fetch(`${s.base}/paid`, { headers: { authorization: await credentialFor(c) } });
  assert.equal(res.status, 502);
  assert.equal(s.calls.settle, 0);
  assert.equal(res.headers.get('payment-receipt'), null);
});

test('refuses a tampered challenge, wrong amount, wrong nonce or wrong recipient', async (t) => {
  const s = await serve(); t.after(s.close);
  const c = await challengeFrom(s.base);
  const cases = [
    [{ ...c, id: c.id.replace(/^./, (x) => (x === 'A' ? 'B' : 'A')) }, {}, /issued here/],
    [{ ...c, expires: new Date(Date.now() + 3600e3).toISOString() }, {}, /issued here/],
    [c, { value: '1' }, /another amount/],
    [c, { nonce: `0x${'11'.repeat(32)}` }, /nonce/],
    [c, { to: agent.address }, /someone else/],
  ];
  for (const [ch, opts, re] of cases) {
    const res = await fetch(`${s.base}/paid`, { headers: { authorization: await credentialFor(ch, opts) } });
    assert.equal(res.status, 402);
    assert.match((await res.json()).detail, re);
    assert.ok(res.headers.get('www-authenticate').startsWith('Payment '));
  }
  assert.equal(s.calls.verify, 0);
});

test('refuses when the facilitator says no or settlement fails', async (t) => {
  const s = await serve({ verify: { isValid: false, invalidReason: 'insufficient_funds' } }); t.after(s.close);
  let res = await fetch(`${s.base}/paid`, { headers: { authorization: await credentialFor(await challengeFrom(s.base)) } });
  assert.equal(res.status, 402);
  assert.match((await res.json()).detail, /insufficient_funds/);
  const s2 = await serve({ settle: { success: false, errorReason: 'nonce_used' } }); t.after(s2.close);
  res = await fetch(`${s2.base}/paid`, { headers: { authorization: await credentialFor(await challengeFrom(s2.base)) } });
  assert.equal(res.status, 402);
  assert.match((await res.json()).detail, /nonce_used/);
});

test('noteSent says that a payment already gave its answer: it is not sent; a settlement nobody confirms is not called free', async (t) => {
  let hold = { refused: 'used' };
  const s = await serve({ noteSent: async () => hold }); t.after(s.close);
  const send = async (x) => { const res = await fetch(`${x.base}/paid`, { headers: { authorization: await credentialFor(await challengeFrom(x.base)) } }); return { status: res.status, ...(await res.json()) }; };
  const no = await send(s);
  assert.equal(no.status, 402);
  assert.match(no.detail, /already went through for another request/);
  hold = { refused: 'in_use' };
  assert.match((await send(s)).detail, /already being used/);
  assert.equal(s.calls.settle, 0);
  const ended = [];
  hold = { refused: null, done: (settled) => ended.push(settled) };
  assert.equal((await send(s)).status, 200);
  assert.deepEqual(ended, [true], 'it hears that the payment settled');
  const s2 = await serve({ noteSent: async () => hold, settle: { then: (_, no) => no(new Error('timed out')) } }); t.after(s2.close);
  const lost = await send(s2);
  assert.equal(lost.status, 402);
  assert.match(lost.detail, /did not confirm this payment/);
  assert.doesNotMatch(lost.detail, /Nothing was charged/);
  const s3 = await serve({ noteSent: async () => hold, settle: { success: false, errorReason: 'settlement_pending', transaction: '0x1' } }); t.after(s3.close);
  assert.match((await send(s3)).detail, /did not confirm this payment/, 'sent, and not yet in a block');
  assert.deepEqual(ended, [true, false, false], 'or that it did not');
});

test('Doctor\'s own MPP check reads the challenge without errors', async (t) => {
  const s = await serve(); t.after(s.close);
  const { checkMpp } = require('../lib/mpp');
  const res = await fetch(`${s.base}/paid`);
  const checks = [];
  const safeFetch = (u, o) => fetch(u, o);
  await checkMpp({ res, url: `${s.base}/paid`, method: 'GET', safeFetch }, checks);
  const bad = checks.filter((x) => x.status === 'fail' && x.id !== 'mpp-realm');
  assert.deepEqual(bad, []);
});

test('routes with parameters match, and an answer that bypasses res.send is refused, not served unpaid', async (t) => {
  const calls = { settle: 0 };
  const facilitator = { async verify() { return { isValid: true }; }, async settle() { calls.settle++; return { success: true, transaction: '0x1' }; } };
  const mpp = createMppPay({ secret: 's', realm: 'doctor.test', recipient: PAY_TO, routes: { 'GET /signal/:pair': '$0.02', 'GET /raw': '$0.01' }, facilitator, log: quiet });
  const app = express();
  app.use(mpp.middleware);
  app.use(unlessMppPaid((req, res, next) => (req.path === '/free' ? next() : res.status(402).json({}))));
  app.get('/signal/:pair', (req, res) => res.type('text').send(`signal ${req.params.pair}`));
  app.get('/raw', (req, res) => { res.status(200); res.end('raw'); });
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const [{ params, request }] = parseChallenges((await fetch(`${base}/signal/BTC-USDT`)).headers.get('www-authenticate'));
  assert.equal(request.amount, '20000');
  const c = { ...params, request, requestRaw: params.request };
  let res = await fetch(`${base}/signal/BTC-USDT`, { headers: { authorization: await credentialFor(c) } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'signal BTC-USDT');
  assert.ok(res.headers.get('payment-receipt'));
  assert.equal(calls.settle, 1);

  const raw = parseChallenges((await fetch(`${base}/raw`)).headers.get('www-authenticate'))[0];
  res = await fetch(`${base}/raw`, { headers: { authorization: await credentialFor({ ...raw.params, request: raw.request, requestRaw: raw.params.request }) } });
  assert.equal(res.status, 402);
  assert.equal(calls.settle, 1);
});

test('a challenge from another service with the same secret and route is refused', async (t) => {
  const s = await serve(); t.after(s.close);
  const facilitator = { async verify() { return { isValid: true }; }, async settle() { return { success: true }; } };
  const other = createMppPay({ secret: 'test-secret', realm: 'other.test', recipient: PAY_TO, routes: { 'GET /paid': '$0.01' }, facilitator, log: quiet });
  const oc = other.challengeFor('GET /paid');
  const c = { ...oc, requestRaw: Buffer.from(require('../lib/mpp-pay').canonical(oc.request)).toString('base64url') };
  const res = await fetch(`${s.base}/paid`, { headers: { authorization: await credentialFor(c) } });
  assert.equal(res.status, 402);
  assert.match((await res.json()).detail, /another service/);
  assert.equal(s.calls.verify, 0);
});

// Tempo (push mode): the agent pays on Tempo itself and sends the hash; a fake RPC holds the receipts.
const TEMPO_PAY_TO = '0x1111111111111111111111111111111111111111';
const TEMPO_USDC = getAddress('0x20c000000000000000000000b9537d11c60e8b50');
const TOPIC = keccak256(stringToHex('TransferWithMemo(address,address,uint256,bytes32)'));
const pad = (addr) => `0x${addr.slice(2).toLowerCase().padStart(64, '0')}`;
// The mppx memo: keccak("mpp")[0:4], 01, keccak(realm)[0:10], client [10], keccak(id)[0:7].
const memoFor = (realm, id) => `0x${keccak256(stringToHex('mpp')).slice(2, 10)}01${keccak256(stringToHex(realm)).slice(2, 22)}${'0'.repeat(20)}${keccak256(stringToHex(id)).slice(2, 16)}`;
const transferLog = ({ from = agent.address, to = TEMPO_PAY_TO, amount = 10000n, memo, token = TEMPO_USDC }) => ({
  address: token.toLowerCase(), topics: [TOPIC, pad(from), pad(to), memo], data: `0x${amount.toString(16).padStart(64, '0')}`,
});

function serveTempo({ status = 200, rpcDown = false, sendRaw = null, waitMs = 0, lock = createPaymentLock(), receipts = new Map(), work = null } = {}) {
  const calls = { x402: 0, handler: 0 };
  const mpp = createMppPay({
    secret: 'test-secret', realm: 'doctor.test', recipient: PAY_TO, routes: { 'GET /paid': '$0.01' },
    facilitator: { async verify() { return { isValid: true }; }, async settle() { return { success: true, transaction: '0xabc' }; } },
    tempo: { recipient: TEMPO_PAY_TO, getReceipt: async (hash) => { if (rpcDown) throw new Error('down'); return receipts.get(hash) || null; }, ...(sendRaw ? { sendRaw: (raw) => sendRaw(raw, receipts), waitMs } : {}) },
    lock, log: quiet,
  });
  const app = express();
  app.use(mpp.middleware);
  app.use(unlessMppPaid((req, res, next) => { if (req.path !== '/paid') return next(); calls.x402++; res.status(402).json({ x402Version: 2, accepts: [] }); }));
  app.get('/paid', async (req, res) => { calls.handler++; await work?.(); res.on('finish', () => { calls.locals = res.locals.mppPayment; }); res.status(status).json({ ok: status === 200, locals: res.locals.mppPayment || null }); });
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, () => resolve({ base: `http://127.0.0.1:${server.address().port}`, receipts, calls, mpp, close: () => server.close() }));
  });
}

async function tempoChallenge(base) {
  const res = await fetch(`${base}/paid`);
  assert.equal(res.status, 402);
  const all = parseChallenges(res.headers.get('www-authenticate'));
  const t = all.find((c) => c.params.method === 'tempo');
  return { ...t.params, request: t.request, requestRaw: t.params.request, all };
}
const tempoCredential = (c, hash, { source = `did:pkh:eip155:4217:${agent.address}`, type = 'hash', signature } = {}) => {
  const { request, requestRaw, all, ...rest } = c;
  const payload = type === 'transaction' ? { signature, type } : { hash, type };
  return `Payment ${Buffer.from(JSON.stringify({ challenge: { ...rest, request: requestRaw }, payload, ...(source ? { source } : {}) })).toString('base64url')}`;
};
const HASH = `0x${'ab'.repeat(32)}`;

test('the 402 offers tempo (push and pull, USDC.e on chain 4217) next to evm', async (t) => {
  const s = await serveTempo();
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  assert.deepEqual(c.all.map((x) => x.params.method), ['evm', 'tempo']);
  assert.deepEqual(c.request, { amount: '10000', currency: TEMPO_USDC, methodDetails: { chainId: 4217, supportedModes: ['push', 'pull'] }, recipient: TEMPO_PAY_TO });
  assert.equal(s.mpp.tempo.network, 'Tempo');
});

test('a Tempo hash with the bound memo is served once, with a receipt', async (t) => {
  const s = await serveTempo();
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  s.receipts.set(HASH, { status: '0x1', from: agent.address.toLowerCase(), logs: [transferLog({ memo: memoFor('doctor.test', c.id) })] });
  const auth = tempoCredential(c, HASH);
  const res = await fetch(`${s.base}/paid`, { headers: { authorization: auth } });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(s.calls.locals, { usd: 0.01, network: 'Tempo', payer: agent.address, tx: HASH, protocol: 'mpp' });
  const receipt = JSON.parse(Buffer.from(res.headers.get('payment-receipt'), 'base64url').toString());
  assert.equal(receipt.method, 'tempo');
  assert.equal(receipt.reference, HASH);
  assert.equal(s.calls.x402, 1); // only the first, unpaid request
  const again = await fetch(`${s.base}/paid`, { headers: { authorization: auth } });
  assert.equal(again.status, 402);
  assert.match((await again.json()).detail, /already paid/);
});

// Redis as lib/answer-store.js offers it, for more than one process. away: it doesn't answer.
const sharedStore = () => {
  const kept = new Map(), s = { ready: true, away: false };
  const ask = (f) => async (...args) => { if (s.away === true || s.away === f.name) throw new Error('down'); return f(...args); };
  const get = (k) => (kept.get(k)?.until > Date.now() ? kept.get(k) : null);
  return Object.assign(s, { kept, get: ask(get), put: ask(function put(k, v) { kept.set(k, v); }), claim: ask(function claim(k, v) { const was = get(k); if (!was) kept.set(k, v); return was; }), replace: ask(function replace(k, is, v) { const was = get(k); if (!was || !is(was)) return false; if (v) kept.set(k, v); else kept.delete(k); return true; }), del: ask(function del(k) { kept.delete(k); }) });
};
const tempoPaid = async (s, ...others) => {
  const c = await tempoChallenge(s.base);
  s.receipts.set(HASH, { status: '0x1', from: agent.address, logs: [transferLog({ memo: memoFor('doctor.test', c.id) })] });
  const send = async (to) => { const res = await fetch(`${to.base}/paid`, { headers: { authorization: tempoCredential(c, HASH) } }); return { status: res.status, detail: (await res.json()).detail }; };
  return [s, ...others].map((x) => () => send(x));
};
const tempoProcesses = async (t, n, options = {}) => {
  const store = sharedStore(), receipts = new Map();
  const all = await Promise.all(Array.from({ length: n }, () => serveTempo({ receipts, lock: createPaymentLock({ store, log: quiet }), ...options })));
  t.after(() => all.forEach((s) => s.close()));
  return { store, all };
};

test('one Tempo transaction pays one answer, over all processes on one store and after a restart', async (t) => {
  let go;
  const wait = new Promise((resolve) => { go = resolve; });
  const { store, all } = await tempoProcesses(t, 3, { work: () => wait });
  const [a, b, c] = await tempoPaid(...all);
  const first = a();
  while (!all[0].calls.handler) await new Promise((r) => setTimeout(r, 5));
  assert.match((await b()).detail, /paying for another request right now/);
  go();
  assert.equal((await first).status, 200);
  for (const again of [a, b, c]) assert.match((await again()).detail, /already paid/);
  // As long as that credential could still be sent, and no longer.
  const left = [...store.kept.values()].find((e) => e.body.toString().startsWith('used')).until - Date.now();
  assert.ok(left > 330_000 && left < 361_000, String(left));
  assert.equal(all.reduce((n, s) => n + s.calls.handler, 0), 1);
});

test('a Tempo hash is public: with another challenge it gets no answer, and does not keep the buyer waiting', async (t) => {
  const s = await serveTempo(), { receipts } = s;
  t.after(s.close);
  const mine = await tempoChallenge(s.base), other = await tempoChallenge(s.base);
  receipts.set(HASH, { status: '0x1', from: agent.address, logs: [transferLog({ memo: memoFor('doctor.test', mine.id) })] });
  const send = (c, options) => fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, HASH, options) } });
  // Someone else's request is still being looked up while the buyer's comes in.
  const { get } = receipts;
  let go, asked = 0;
  const wait = new Promise((resolve) => { go = resolve; });
  receipts.get = function (hash) { return asked++ ? get.call(this, hash) : wait.then(() => get.call(this, hash)); };
  const theirs = send(other, { source: null });
  while (!asked) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await send(mine)).status, 200);
  go();
  const refused = await theirs;
  assert.equal(refused.status, 402);
  assert.match((await refused.json()).detail, /with the MPP memo for this challenge/);
  assert.equal(s.calls.handler, 1);
});

test('no two 402s have the same challenge, also in the same moment', () => {
  const mpp = createMppPay({ secret: 's', realm: 'doctor.test', recipient: PAY_TO, routes: { 'GET /paid': '$0.01' }, facilitator: {}, tempo: { recipient: TEMPO_PAY_TO }, lock: createPaymentLock(), now: () => 1_000_000 });
  for (const method of ['evm', 'tempo']) {
    const ids = Array.from({ length: 50 }, () => mpp.challengeFor('GET /paid', method).id);
    assert.equal(new Set(ids).size, 50, method);
  }
});

test('the store is away: tempo is not offered, and a payment that was made waits for it', async (t) => {
  const { store, all } = await tempoProcesses(t, 2);
  const [a, b] = await tempoPaid(...all);
  store.away = true;
  store.ready = false;
  assert.match((await a()).detail, /could not be checked right now/);
  assert.equal(all[0].calls.handler, 0);
  assert.deepEqual(parseChallenges((await fetch(`${all[0].base}/paid`)).headers.get('www-authenticate')).map((x) => x.params.method), ['evm']);
  store.away = false;
  store.ready = true;
  assert.equal((await a()).status, 200);
  assert.match((await b()).detail, /already paid/);
});

test('an answer only goes out once it is written down that its Tempo payment is used', async (t) => {
  const { store, all } = await tempoProcesses(t, 2);
  const [a, b] = await tempoPaid(...all);
  const { replace } = store;
  store.replace = async () => { store.replace = replace; throw new Error('down'); };
  assert.match((await a()).detail, /could not be checked right now/);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await b()).status, 200, 'let go: the same credential pays, at any process');
  assert.match((await a()).detail, /already paid/);
});

test('tempo without a lock is a mistake in the set-up', () => {
  assert.throws(() => createMppPay({ secret: 's', realm: 'doctor.test', recipient: PAY_TO, routes: { 'GET /paid': '$0.01' }, tempo: { recipient: TEMPO_PAY_TO } }), /needs a payment lock/);
});

test('a failed answer frees the hash, so the same credential can be sent again', async (t) => {
  const s = await serveTempo({ status: 500 });
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  s.receipts.set(HASH, { status: '0x1', from: agent.address, logs: [transferLog({ memo: memoFor('doctor.test', c.id) })] });
  const auth = tempoCredential(c, HASH);
  assert.equal((await fetch(`${s.base}/paid`, { headers: { authorization: auth } })).status, 500);
  assert.equal((await fetch(`${s.base}/paid`, { headers: { authorization: auth } })).status, 500);
  assert.equal(s.calls.handler, 2);
});

test('refuses Tempo payments that pay the wrong amount, recipient, token, payer or challenge', async (t) => {
  const s = await serveTempo();
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  const memo = memoFor('doctor.test', c.id);
  const cases = {
    amount: transferLog({ memo, amount: 9999n }),
    recipient: transferLog({ memo, to: PAY_TO }),
    token: transferLog({ memo, token: '0x20c0000000000000000000000000000000000000' }),
    payer: transferLog({ memo, from: TEMPO_PAY_TO }),
    otherChallenge: transferLog({ memo: memoFor('doctor.test', 'another-id') }),
    otherRealm: transferLog({ memo: memoFor('other.test', c.id) }),
  };
  let i = 0;
  for (const [name, log] of Object.entries(cases)) {
    const hash = `0x${String(++i).padStart(64, '0')}`;
    s.receipts.set(hash, { status: '0x1', from: agent.address, logs: [log] });
    const res = await fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, hash) } });
    assert.equal(res.status, 402, name);
    assert.match((await res.json()).detail, /No transfer/, name);
  }
  const reverted = `0x${'cd'.repeat(32)}`;
  s.receipts.set(reverted, { status: '0x0', from: agent.address, logs: [transferLog({ memo })] });
  assert.match((await (await fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, reverted) } })).json()).detail, /failed on Tempo/);
  assert.match((await (await fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, `0x${'ee'.repeat(32)}`) } })).json()).detail, /isn't on Tempo/);
  assert.match((await (await fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, HASH, { type: 'transaction' }) } })).json()).detail, /signed Tempo transaction/);
  assert.match((await (await fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, HASH, { source: `did:pkh:eip155:8453:${agent.address}` }) } })).json()).detail, /source must be/);
  assert.equal(s.calls.handler, 0);
});

test('without a source the transaction sender is the payer; an RPC outage is retryable', async (t) => {
  const s = await serveTempo();
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  s.receipts.set(HASH, { status: '0x1', from: agent.address, logs: [transferLog({ memo: memoFor('doctor.test', c.id) })] });
  assert.equal((await fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, HASH, { source: null }) } })).status, 200);
  const down = await serveTempo({ rpcDown: true });
  t.after(down.close);
  const c2 = await tempoChallenge(down.base);
  const res = await fetch(`${down.base}/paid`, { headers: { authorization: tempoCredential(c2, HASH) } });
  assert.equal(res.status, 402);
  assert.match((await res.json()).detail, /could not be checked right now/);
});

test('Doctor\'s own MPP check reads both challenges (evm and tempo) without errors', async (t) => {
  const s = await serveTempo(); t.after(s.close);
  const { checkMpp } = require('../lib/mpp');
  const res = await fetch(`${s.base}/paid`);
  const checks = [];
  await checkMpp({ res, url: `${s.base}/paid`, method: 'GET', safeFetch: (u, o) => fetch(u, o) }, checks);
  assert.deepEqual(checks.filter((x) => x.status === 'fail' && x.id !== 'mpp-realm'), []);
  assert.ok(checks.some((x) => /tempo/i.test(`${x.message || ''}${x.detail || ''}${x.title || ''}`)), JSON.stringify(checks.map((x) => x.id)));
});

test('offers list tempo next to evm when it is on', () => {
  const { addMppOffers } = require('../lib/mpp-pay');
  const spec = { info: {}, paths: { '/paid': { get: { summary: 'Paid', 'x-payment-info': { price: { mode: 'fixed', amount: '0.01', currency: 'USD' } } } } } };
  addMppOffers(spec, { tempo: { currency: TEMPO_USDC } });
  const info = spec.paths['/paid'].get['x-payment-info'];
  assert.deepEqual(info.offers.map((o) => [o.method, o.currency, o.amount]), [['evm', BASE_USDC, '10000'], ['tempo', TEMPO_USDC, '10000']]);
  assert.deepEqual(info.protocols.map((p) => Object.keys(p)[0]), ['x402', 'mpp', 'mpp']);
});

// Tempo pull mode: the agent signs the transfer (paying its own fee) and we broadcast it.
const { Transaction: TempoTransaction, Abis: TempoAbis } = require('viem/tempo');
const { encodeFunctionData, parseSignature } = require('viem');
async function signedTempoTx({ to = TEMPO_PAY_TO, amount = 10000n, memo, token = TEMPO_USDC, chainId = 4217, extraCall = false, signer = agent } = {}) {
  const data = encodeFunctionData({ abi: TempoAbis.tip20, functionName: 'transferWithMemo', args: [to, amount, memo] });
  const calls = [{ to: token, data }, ...(extraCall ? [{ to: token, data }] : [])];
  const tx = { chainId, calls, gas: 100000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, nonce: 0n, nonceKey: 0n, type: 'tempo' };
  const unsigned = await TempoTransaction.serialize(tx);
  return TempoTransaction.serialize(tx, parseSignature(await signer.sign({ hash: keccak256(unsigned) })));
}
// A fake node: a sent transaction lands at once, with the transfer log its one call makes.
function fakeNode(sent) {
  return async (raw, receipts) => {
    sent.push(raw);
    const tx = TempoTransaction.deserialize(raw);
    const { decodeFunctionData } = require('viem');
    const { args } = decodeFunctionData({ abi: TempoAbis.tip20, data: tx.calls[0].data });
    receipts.set(keccak256(raw).toLowerCase(), { status: '0x1', from: tx.from, logs: [transferLog({ from: getAddress(tx.from), to: getAddress(args[0]), amount: args[1], memo: args[2], token: getAddress(tx.calls[0].to) })] });
    return keccak256(raw);
  };
}

test('pull mode: a signed Tempo transfer is checked, broadcast by us and served once, with a receipt', async (t) => {
  const sent = [];
  const s = await serveTempo({ sendRaw: fakeNode(sent) });
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  const raw = await signedTempoTx({ memo: memoFor('doctor.test', c.id) });
  const auth = tempoCredential(c, null, { type: 'transaction', signature: raw });
  const res = await fetch(`${s.base}/paid`, { headers: { authorization: auth } });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(sent, [raw]);
  const hash = keccak256(raw).toLowerCase();
  assert.deepEqual(s.calls.locals, { usd: 0.01, network: 'Tempo', payer: agent.address, tx: hash, protocol: 'mpp' });
  assert.equal(JSON.parse(Buffer.from(res.headers.get('payment-receipt'), 'base64url').toString()).reference, hash);
  const again = await fetch(`${s.base}/paid`, { headers: { authorization: auth } });
  assert.equal(again.status, 402);
  assert.match((await again.json()).detail, /already paid/);
  assert.equal(sent.length, 1);
});

test('pull mode: nothing that pays the wrong recipient, amount, token, chain or challenge is broadcast', async (t) => {
  const sent = [];
  const s = await serveTempo({ sendRaw: fakeNode(sent) });
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  const memo = memoFor('doctor.test', c.id);
  const other = privateKeyToAccount(`0x${'22'.repeat(32)}`);
  const cases = {
    recipient: [await signedTempoTx({ memo, to: PAY_TO }), /one call/],
    amount: [await signedTempoTx({ memo, amount: 9999n }), /one call/],
    token: [await signedTempoTx({ memo, token: '0x20c0000000000000000000000000000000000000' }), /one call/],
    challenge: [await signedTempoTx({ memo: memoFor('doctor.test', 'another-id') }), /one call/],
    twoCalls: [await signedTempoTx({ memo, extraCall: true }), /one call/],
    chain: [await signedTempoTx({ memo, chainId: 42431 }), /chain 42431/],
    sender: [await signedTempoTx({ memo, signer: other }), /source isn't the transaction's sender/],
    garbage: ['0x76deadbeef', /can't be read/],
    notTempo: ['0x02f8', /signed Tempo transaction/],
  };
  for (const [name, [raw, why]] of Object.entries(cases)) {
    const res = await fetch(`${s.base}/paid`, { headers: { authorization: tempoCredential(c, null, { type: 'transaction', signature: raw }) } });
    assert.equal(res.status, 402, name);
    assert.match((await res.json()).detail, why, name);
  }
  assert.equal(sent.length, 0);
  assert.equal(s.calls.handler, 0);
});

test('pull mode: a refused broadcast is a payment error, unless the transaction is already on chain', async (t) => {
  let onChain = false, why = 'insufficient funds for fee';
  const s = await serveTempo({ sendRaw: async (raw, receipts) => {
    if (onChain) { receipts.set(keccak256(raw).toLowerCase(), { status: '0x1', from: agent.address, logs: [transferLog({ memo: memoFor('doctor.test', s.cid) })] }); }
    throw new RpcRefused(onChain ? 'already known' : why);
  } });
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  s.cid = c.id;
  const auth = tempoCredential(c, null, { type: 'transaction', signature: await signedTempoTx({ memo: memoFor('doctor.test', c.id) }) });
  const res = await fetch(`${s.base}/paid`, { headers: { authorization: auth } });
  assert.equal(res.status, 402);
  assert.match((await res.json()).detail, /Tempo refused the transaction: insufficient funds/);
  why = 'unknown transaction type'; // not "known transaction"
  assert.match((await (await fetch(`${s.base}/paid`, { headers: { authorization: auth } })).json()).detail, /Tempo refused the transaction: unknown transaction type/);
  onChain = true;
  assert.equal((await fetch(`${s.base}/paid`, { headers: { authorization: auth } })).status, 200);
});

test('pull mode: a transaction that the node has already, and that is in no block yet, is waited for; the buyer never hears that it was refused', async (t) => {
  let land = null, sent = 0;
  const said = ['already known', 'transaction already imported', 'known transaction: 0xabc'];
  const s = await serveTempo({ waitMs: 20, sendRaw: async (raw, receipts) => {
    land = () => receipts.set(keccak256(raw).toLowerCase(), { status: '0x1', from: agent.address, logs: [transferLog({ memo: memoFor('doctor.test', s.cid) })] });
    if (sent++) throw new RpcRefused(said[sent - 2]);
  } });
  t.after(s.close);
  const c = await tempoChallenge(s.base);
  s.cid = c.id;
  const auth = tempoCredential(c, null, { type: 'transaction', signature: await signedTempoTx({ memo: memoFor('doctor.test', c.id) }) });
  const send = () => fetch(`${s.base}/paid`, { headers: { authorization: auth } });
  for (let i = 0; i < 3; i++) {
    const res = await send();
    assert.equal(res.status, 402);
    assert.match((await res.json()).detail, /isn't on .* \(yet\)\. Send the same credential again/);
  }
  const last = send(); // lands while the last one waits for it
  setTimeout(() => land(), 5);
  assert.equal((await last).status, 200);
  assert.deepEqual([sent, s.calls.handler], [4, 1]);
});
