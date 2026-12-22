// Sealed delivery through Fizzl Pay (lib/buy/pay-url.js, docs/sealed-delivery.md): the agent's key goes on to the seller,
// the sealed answer comes back unread, and nothing is paid or charged when it can't be sealed.
const test = require('node:test');
const assert = require('node:assert/strict');
const sealed = require('../lib/sealed-delivery');
const { quoteFor, sealKeyOf, payUrl, createQuotes, PayError } = require('../lib/buy/pay-url');
const { createBudget } = require('../lib/buy/purchase');
const { notePayment } = require('../lib/spot-wallet');
const { createStrikes } = require('../lib/buy/strikes');
const { createDeliveryRecorder } = require('../lib/buy/delivery-recorder');
const { createBuyApp } = require('../buy-server');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SELLER = '0x2222222222222222222222222222222222222222';
const PAYMENT = 'ZmlkenpsIHBheXMgdGhlIHNlbGxlcg==';
const URL_ = 'https://seller.test/w?place=New%20York';
const TARGET = '/w?place=New%20York';

function sellerFetch(state) {
  return async (url) => {
    const accepts = [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: USDC, payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }];
    const challenge = { x402Version: 2, resource: { url: String(url), description: 'weather', mimeType: 'application/json' }, accepts, ...(state.seals ? { extensions: sealed.declare() } : {}) };
    return new Response(JSON.stringify(challenge), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(challenge)).toString('base64') } });
  };
}
// The seller, as x402 Doctor does it: seals its answer to the key in the request, bound to the payment it saw.
function sealingSeller(state) {
  return async (url, init) => {
    notePayment({ name: 'payment-signature', value: PAYMENT });
    const key = new Headers(init.headers).get(sealed.HEADER);
    state.paid.push({ url, method: init.method, key });
    const body = JSON.stringify(state.answer ?? { temp_c: 11 });
    if (!key || state.plain) return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    const { pathname, search } = new URL(url);
    const out = { sealed: sealed.seal(Buffer.from(body), key, { aad: sealed.aadOf({ method: init.method, target: pathname + search, paymentHeader: PAYMENT }) }) };
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': sealed.MEDIA_TYPE } });
  };
}
const depsOf = (state, budget = createBudget({ dailyUsd: 5 })) => ({ safeFetch: sellerFetch(state), capUsd: 1, payFetch: sealingSeller(state), balance: async () => 5_000_000, budget });

test('sealed through Fizzl Pay: the key goes on, the answer comes back sealed, and the agent opens it with sealed_for', async () => {
  const state = { seals: true, paid: [] };
  const deps = depsOf(state);
  const buyer = sealed.createSealedRequest();
  const quote = await quoteFor({ url: URL_, method: 'GET' }, deps);
  assert.equal(quote.sealed, true);
  const out = await payUrl(quote, { sealKey: sealKeyOf(buyer.headers[sealed.HEADER], quote) }, deps);
  assert.equal(state.paid[0].key, buyer.headers[sealed.HEADER]);
  assert.deepEqual(Object.keys(out.answer), ['sealed']);
  assert.equal(JSON.stringify(out).includes('temp_c'), false, 'nothing of the answer in the clear');
  assert.deepEqual(out.sealed_for, { method: 'GET', target: TARGET, payment_sha256: sealed.paymentHash(PAYMENT) });
  assert.equal(JSON.stringify(out).includes(PAYMENT), false, "Fizzl Pay's own payment is not handed out");
  const how = { method: out.sealed_for.method, target: out.sealed_for.target, paymentSha256: out.sealed_for.payment_sha256 };
  assert.deepEqual(buyer.open(out.answer, how), { temp_c: 11 });
  assert.throws(() => sealed.createSealedRequest().open(out.answer, how), 'only the agent that sent the key');
});

test('without a key: the plain answer as before, also from a seller that seals', async () => {
  const state = { seals: true, paid: [] };
  const deps = depsOf(state);
  const out = await payUrl(await quoteFor({ url: URL_, method: 'GET' }, deps), {}, deps);
  assert.deepEqual([out.answer, out.sealed_for, state.paid[0].key], [{ temp_c: 11 }, undefined, null]);
});

test('refused before any payment: a bad key (400), a seller that offers no sealing (422), or no longer does', async () => {
  const state = { seals: false, paid: [] };
  const deps = depsOf(state);
  const key = sealed.createSealedRequest().headers[sealed.HEADER];
  const quote = await quoteFor({ url: URL_, method: 'GET' }, deps);
  assert.equal(quote.sealed, undefined);
  const refused = (value, status) => assert.throws(() => sealKeyOf(value, quote), (e) => e instanceof PayError && e.status === status && /Nothing was charged/.test(e.message));
  refused('AAAA', 400);
  refused('', 400);
  refused(`${key}, ${key}`, 400); // two headers, joined by Node
  refused(key, 422);
  assert.equal(sealKeyOf(undefined, quote), null);
  await assert.rejects(payUrl({ ...quote, sealed: true }, { sealKey: key }, deps), (e) => e.status === 422 && e.spent === 0);
  assert.equal(state.paid.length, 0);
});

test('paid, but answered unsealed, cut off or too large: nothing is charged and the answer is not handed over', async () => {
  const state = { seals: true, paid: [], plain: true };
  const deps = depsOf(state);
  const key = sealed.createSealedRequest().headers[sealed.HEADER];
  const quote = await quoteFor({ url: URL_, method: 'GET' }, deps);
  await assert.rejects(payUrl(quote, { sealKey: key }, deps), (e) => e.status === 502 && e.spent === 0.01 && e.seller_status === 200 && /answered unsealed/.test(e.message) && !e.message.includes('temp_c'));
  state.plain = false;
  state.answer = { text: 'x'.repeat(250 * 1024) }; // within the 256 KB of a plain answer
  assert.equal((await payUrl(quote, { sealKey: key }, deps)).delivered, true);
  state.answer = { text: 'x'.repeat(270 * 1024) };
  await assert.rejects(payUrl(quote, { sealKey: key }, deps), (e) => e.status === 502 && /larger than Fizzl Pay passes on \(256 KB/.test(e.message));
});

test('the delivery record of a sealed answer: the hash of the sealed bytes, and Jev is not asked', async () => {
  let asked = 0;
  const kept = [];
  const rec = createDeliveryRecorder({ store: { put: async (r, k) => { kept.push([k, r]); } }, answerCheck: { enabled: true, check: async () => { asked += 1; return null; } } });
  const answer = { sealed: sealed.seal(Buffer.from('{}'), sealed.keyPair().publicKey) };
  const d = rec.record({ get: () => undefined, headers: {} }, { delivered: true, status: 200, content_type: sealed.MEDIA_TYPE, endpoint: { url: URL_ }, answer, sealed_for: { method: 'GET', target: TARGET, payment_sha256: 'ab' }, paid: {} });
  for (let i = 0; i < 100 && !kept.length; i++) await new Promise((r) => setImmediate(r));
  assert.equal(d.jev, null);
  assert.equal(d.body_sha256, require('node:crypto').createHash('sha256').update(JSON.stringify(answer)).digest('hex'));
  assert.deepEqual([asked, kept.length, kept[0][1].jev], [0, 1, null]);
});

test('POST /v1/pay with X-Sealed-Delivery: the quote says who seals, refusals come before the 402, unsealed is a strike', async () => {
  const state = { seals: true, paid: [] };
  const deps = depsOf(state);
  const payStrikes = createStrikes();
  const noLog = { middleware: () => (_req, _res, next) => next(), record() {} };
  const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111', XRPL_XRP: 'off' }, deps: { ...deps, sanctions: null, trustIndex: null, lure: null, answerCheck: { enabled: false }, filler: { enabled: false }, wallet: null, payWallet: { address: '0xBuy', payFetch: deps.payFetch, balance: deps.balance }, usageLog: noLog, signer: null, quotes: createQuotes(), refusals: null, payStrikes } });
  const server = await new Promise((r) => { const l = app.listen(0, () => r(l)); });
  const call = (url, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/v1/pay?url=${encodeURIComponent(url)}`, { method: 'POST', headers });
  try {
    const buyer = sealed.createSealedRequest();
    const r = await call(URL_, buyer.headers);
    const out = await r.json();
    assert.equal(r.status, 200, JSON.stringify(out));
    assert.equal(JSON.parse(r.headers.get('x-fizzl-pay-quote')).sealed_delivery, true);
    assert.deepEqual(buyer.open(out.answer, { target: out.sealed_for.target, paymentSha256: out.sealed_for.payment_sha256 }), { temp_c: 11 });
    assert.equal((await call(URL_, { 'x-sealed-delivery': 'AAAA' })).status, 400);
    assert.equal(state.paid.length, 1, 'a bad key pays nobody');
    state.plain = true;
    const plain = await call(URL_, buyer.headers);
    assert.equal(plain.status, 502);
    assert.equal(JSON.stringify(await plain.json()).includes('temp_c'), false);
    assert.equal(payStrikes.has('seller.test'), true, 'it took the money and did not seal: not paid again for a while');
    state.seals = false;
    const none = await call('https://plain.test/w', buyer.headers);
    assert.equal(none.status, 422);
    assert.match((await none.json()).error, /doesn't offer sealed delivery/);
  } finally { server.close(); }
});
