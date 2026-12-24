'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDeliveryRecorder, answerText } = require('../lib/buy/delivery-recorder');
const { memoryDeliveryStore } = require('../lib/delivery-store');
const { verifyDelivery, sha256Hex } = require('../lib/delivery-proof');
const { createQuotes } = require('../lib/buy/pay-url');
const { createBudget } = require('../lib/buy/purchase');
const { createBuyApp } = require('../buy-server');

const SELLER = '0x2222222222222222222222222222222222222222';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
// After the reply's setImmediate and what follows it; a timer alone can come first on a busy machine.
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 20)); };
const fakeReq = (header) => ({ get: (h) => (h === 'payment-signature' ? header : undefined) });
const paymentHeader = (nonce) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: 'eip155:8453' }, payload: { authorization: { from: '0xAbC', nonce } } })).toString('base64');
const OUT = { delivered: true, endpoint: { url: 'https://seller.test/w', method: 'GET' }, status: 200, content_type: 'application/json', answer: { temp: 7, place: 'Amsterdam' }, paid: { seller_usd: 0.01, seller_tx: null } };

function resOf() {
  const r = { code: 200, body: null, headers: {} };
  return { r, res: { status(c) { r.code = c; return this; }, json(b) { r.body = b; return this; }, set(h, v) { if (typeof h === 'string') r.headers[h] = v; return this; } } };
}

test('the reply gets the key and the hash at once; Jev and the store come after', async () => {
  const store = memoryDeliveryStore();
  let asked = 0;
  const answerCheck = { enabled: true, check: async () => { asked++; return { delivered: { verdict: 'yes', p: 0.97, decidedBy: 'jev' } }; } };
  const rec = createDeliveryRecorder({ store, answerCheck, publicUrl: 'https://buy.test', now: () => Date.parse('2026-12-12T10:00:00Z') });
  const d = rec.record(fakeReq(paymentHeader('0x01')), OUT);
  assert.match(d.key, /^fzp:[0-9a-f]{64}$/);
  assert.equal(d.body_sha256, sha256Hex(JSON.stringify(OUT.answer)));
  assert.equal(d.jev, 'pending');
  assert.equal(d.day, '2026-12-12');
  assert.match(d.proof, /^https:\/\/buy\.test\/v1\/delivery-proof\?key=fzp%3A[0-9a-f]{64}&day=2026-12-12$/);
  assert.equal(asked, 0, 'Jev is asked only after the reply');
  await tick();
  assert.equal(asked, 1);
  const stored = await store.get('2026-12-12', d.key);
  assert.deepEqual(stored.jev, { verdict: 'delivered', p: 0.97, by: 'jev', q: 'delivered/v1' });
  assert.equal(stored.network, 'eip155:8453');
  assert.ok(!JSON.stringify(stored).includes('Amsterdam'), 'the answer itself is never stored');
});

test('the same payment gives the same key; a call without a payment gets its own', () => {
  const rec = createDeliveryRecorder({ store: memoryDeliveryStore() });
  assert.equal(rec.record(fakeReq(paymentHeader('0x02')), OUT).key, rec.record(fakeReq(paymentHeader('0x02')), OUT).key);
  assert.notEqual(rec.record(fakeReq(undefined), OUT).key, rec.record(fakeReq(undefined), OUT).key);
});

test('a proof from the reply alone: the buyer hashes the answer field and checks the path', async () => {
  const store = memoryDeliveryStore();
  const now = () => Date.parse('2026-12-12T10:00:00Z');
  const rec = createDeliveryRecorder({ store, now });
  const ds = [1, 2, 3].map((n) => rec.record(fakeReq(paymentHeader(`0x0${n}`)), { ...OUT, answer: n === 2 ? 'plain text answer' : { n } }));
  await tick();
  const { r, res } = resOf();
  await rec.proof({ query: { key: ds[1].key, day: '2026-12-12' } }, res);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.count, 3);
  assert.equal(r.body.root_final, false);
  assert.equal(r.body.anchor, null);
  assert.deepEqual(verifyDelivery(r.body, answerText('plain text answer')), { ok: true, inTree: true, bodyMatches: true });
  assert.equal(verifyDelivery(r.body, 'another answer').ok, false);
});

test('the proof route refuses bad input and unknown keys', async () => {
  const rec = createDeliveryRecorder({ store: memoryDeliveryStore() });
  for (const [query, code] of [[{ key: 'nope' }, 400], [{ key: `fzp:${'a'.repeat(64)}`, day: '12-12-2026' }, 400], [{ key: `fzp:${'a'.repeat(64)}`, day: '2026-12-12' }, 404]]) {
    const { r, res } = resOf();
    await rec.proof({ query }, res);
    assert.equal(r.code, code, JSON.stringify(query));
  }
  const off = createDeliveryRecorder({ store: null });
  assert.equal(off.record(fakeReq(undefined), OUT), null);
  const { r, res } = resOf();
  await off.proof({ query: {} }, res);
  assert.equal(r.code, 503);
});

test('a CCD payment: its transaction is the record tx, and the proof is found by tx alone', async () => {
  const store = memoryDeliveryStore();
  const rec = createDeliveryRecorder({ store, now: () => Date.parse('2026-12-12T10:00:00Z') });
  const hash = 'ab'.repeat(32);
  const ccd = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', asset: 'CCD' }, payload: { submittedTransaction: { hash, sender: '3h7B' } } })).toString('base64');
  const d = rec.record(fakeReq(ccd), { ...OUT, paid: { seller_usd: 0.01, seller_tx: '0x' + 'cd'.repeat(32) } });
  assert.equal(d.tx, hash);
  rec.record(fakeReq(paymentHeader('0x09')), OUT); // a Base payment: no tx yet
  await tick();
  const stored = await store.get('2026-12-12', d.key);
  assert.equal(stored.tx, hash);
  assert.equal(stored.seller_tx, '0x' + 'cd'.repeat(32));
  assert.deepEqual(await store.byTx(hash), { day: '2026-12-12', key: d.key });
  const { r, res } = resOf();
  await rec.proof({ query: { tx: hash.toUpperCase() } }, res);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.key, d.key);
  assert.equal(r.body.count, 2);
  assert.equal(verifyDelivery(r.body, answerText(OUT.answer)).ok, true);
  for (const [query, code] of [[{ tx: 'nothex' }, 400], [{ tx: 'ef'.repeat(32) }, 404]]) {
    const x = resOf();
    await rec.proof({ query }, x.res);
    assert.equal(x.r.code, code, JSON.stringify(query));
  }
});

test('a finished day is built once per 10 minutes; today is built per request', async () => {
  const store = memoryDeliveryStore();
  let reads = 0;
  const counting = { ...store, day: async (d) => { reads++; return store.day(d); } };
  let t = Date.parse('2026-12-12T10:00:00Z');
  const rec = createDeliveryRecorder({ store: counting, now: () => t, anchors: async () => new Map() });
  const d = rec.record(fakeReq(paymentHeader('0x21')), OUT);
  await tick();
  const ask = async () => { const x = resOf(); await rec.proof({ query: { key: d.key, day: d.day } }, x.res); return x.r.code; };
  assert.equal(await ask(), 200); assert.equal(await ask(), 200);
  assert.equal(reads, 2, 'today: per request');
  t = Date.parse('2026-12-13T08:00:00Z');
  assert.equal(await ask(), 200); assert.equal(await ask(), 200);
  const x = resOf(); await rec.root({ query: { day: d.day } }, x.res);
  assert.equal(x.r.code, 200);
  assert.equal(reads, 3, 'a finished day: once');
});

test('a payment tx that is not on Concordium is never indexed', () => {
  const rec = createDeliveryRecorder({ store: memoryDeliveryStore() });
  const base = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: 'eip155:8453' }, payload: { submittedTransaction: { hash: 'ab'.repeat(32) } } })).toString('base64');
  assert.equal(rec.record(fakeReq(base), OUT).tx, undefined);
});

test('Jev failing or a broken store never touch the reply; the record then says jev: null', async () => {
  const store = memoryDeliveryStore();
  const rec = createDeliveryRecorder({ store, answerCheck: { enabled: true, check: async () => { throw new Error('jev down'); } }, now: () => Date.parse('2026-12-12T10:00:00Z') });
  const d = rec.record(fakeReq(paymentHeader('0x09')), OUT);
  await tick();
  assert.equal((await store.get('2026-12-12', d.key)).jev, null);
  const warnings = [];
  const broken = createDeliveryRecorder({ store: { put: async () => { throw new Error('redis gone'); }, day: async () => [] }, log: { warn: (m) => warnings.push(m) } });
  const { key } = broken.record(fakeReq(paymentHeader('0x0a')), OUT);
  await tick();
  assert.match(warnings[0], new RegExp(`${key} of \\d{4}-\\d{2}-\\d{2} is not recorded: redis gone`));
});

test('Fizzl Pay end to end: the paid reply carries delivery, and its proof checks against the answer', async () => {
  const sellerFetch = async (url) => {
    const challenge = { x402Version: 2, resource: { url: String(url), description: 'weather', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: USDC, payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
    return new Response(JSON.stringify(challenge), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(challenge)).toString('base64') } });
  };
  const store = memoryDeliveryStore();
  const env = { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111', XRPL_XRP: 'off' };
  const noLog = { middleware: () => (_req, _res, next) => next(), record() {} };
  const app = createBuyApp({ env, deps: { safeFetch: sellerFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: { enabled: false }, filler: { enabled: false }, wallet: null, payWallet: { address: '0xBuy', payFetch: async () => { require('../lib/spot-wallet').notePayment({ name: 'payment-signature', value: 'signed' }); return new Response('{"temp":7}', { status: 200, headers: { 'content-type': 'application/json' } }); }, balance: async () => 5_000_000 }, budget: createBudget({ dailyUsd: 5 }), usageLog: noLog, signer: null, quotes: createQuotes(), refusals: null, deliveryStore: store } });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/v1/pay?url=${encodeURIComponent('https://seller.test/w')}`, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': paymentHeader('0x0b') }, body: '{}' });
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.delivery.body_sha256, sha256Hex(answerText(body.answer)));
    assert.equal(body.delivery.jev, null);
    await tick();
    const p = await (await fetch(`${base}/v1/delivery-proof?key=${encodeURIComponent(body.delivery.key)}&day=${body.delivery.day}`)).json();
    assert.equal(verifyDelivery(p, answerText(body.answer)).ok, true);
    assert.match(body.delivery.resource_salt, /^[0-9a-f]{32}$/);
    assert.equal(p.record.resource_sha256, sha256Hex(`${body.delivery.resource_salt}:https://seller.test/w`), 'the URL only as a hash, salted with what only the buyer got');
    assert.notEqual(p.record.resource_sha256, sha256Hex('https://seller.test/w'), 'not findable from a list of endpoints');
    assert.ok(!JSON.stringify(p).includes(body.delivery.resource_salt), 'the salt is never in a proof');
    assert.ok(!JSON.stringify(p).includes('seller.test'), 'a proof never names what was bought');
    const head = await fetch(`${base}/v1/delivery-proof?key=${encodeURIComponent(body.delivery.key)}&day=${body.delivery.day}`);
    assert.equal(head.headers.get('access-control-allow-origin'), '*', 'the proof page reads it from the browser');
  } finally {
    server.close();
  }
});

test('the day root for the anchor: only finished days, only the root leaves; the proof then names the anchor', async () => {
  const { parseAnchorHex } = require('../lib/delivery-proof');
  const store = memoryDeliveryStore();
  let t = Date.parse('2026-12-12T10:00:00Z');
  let byDay = new Map();
  const rec = createDeliveryRecorder({ store, now: () => t, anchors: async () => byDay });
  const d = rec.record(fakeReq(paymentHeader('0x21')), OUT);
  rec.record(fakeReq(paymentHeader('0x22')), OUT);
  await tick();
  let { r, res } = resOf();
  await rec.root({ query: { day: '2026-12-12' } }, res);
  assert.equal(r.code, 409, 'not over yet');
  t = Date.parse('2026-12-13T06:00:00Z');
  ({ r, res } = resOf());
  await rec.root({ query: { day: '2026-12-12' } }, res);
  assert.equal(r.code, 200);
  assert.equal(r.body.count, 2);
  assert.deepEqual(parseAnchorHex(r.body.bytes_hex), { version: 1, day: '2026-12-12', root: r.body.root, count: 2 });
  assert.ok(!JSON.stringify(r.body).includes('seller.test'), 'no record leaves with the root');
  ({ r, res } = resOf());
  await rec.root({ query: { day: '2026-12-11' } }, res);
  assert.deepEqual({ count: r.body.count, root: r.body.root }, { count: 0, root: null });
  // Not anchored yet: anchor null. Anchored: the tx, and matches says the roots agree.
  ({ r, res } = resOf());
  await rec.proof({ query: { key: d.key, day: '2026-12-12' } }, res);
  assert.equal(r.body.root_final, true);
  assert.equal(r.body.anchor, null);
  byDay = new Map([['2026-12-12', { day: '2026-12-12', root: r.body.root, count: 2, tx: 'ab'.repeat(32), time: '2026-12-13T05:41:00.000Z' }]]);
  const rec2 = createDeliveryRecorder({ store, now: () => t, anchors: async () => byDay });
  ({ r, res } = resOf());
  await rec2.proof({ query: { key: d.key, day: '2026-12-12' } }, res);
  assert.equal(r.body.anchor.matches, true);
  assert.equal(r.body.anchor.tx, 'ab'.repeat(32));
  assert.match(r.body.anchor.explorer, /ccdexplorer\.io\/mainnet\/transaction\//);
});
