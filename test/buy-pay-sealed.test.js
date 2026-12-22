// Sealed delivery through Fizzl Pay (lib/buy/pay-url.js, docs/sealed-delivery.md): the agent's key goes on to the seller,
// the sealed answer comes back unread, and nothing is paid or charged when it can't be sealed.
const test = require('node:test');
const assert = require('node:assert/strict');
const sealed = require('../lib/sealed-delivery');
const { quoteFor, sealKeyOf, payUrl, targetOf, createQuotes, PayError } = require('../lib/buy/pay-url');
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
  state.answer = { text: 'x'.repeat(1000 * 1024) }; // a plain one is cut off at 256 KB; a sealed one can't be
  assert.equal((await payUrl(quote, { sealKey: key }, deps)).delivered, true);
  state.answer = { text: 'x'.repeat(1100 * 1024) };
  await assert.rejects(payUrl(quote, { sealKey: key }, deps), (e) => e.status === 502 && /larger than Fizzl Pay passes on \(1 MB/.test(e.message));
});

test('a key of the right length that is not a key: refused before anyone pays', async () => {
  const good = sealed.keyPair().publicKey;
  const bad = { 'numbers above the modulus': Buffer.alloc(sealed.PUBLIC_KEY_BYTES, 0xff), 'an X25519 point of low order': Buffer.concat([good.subarray(0, 1184), Buffer.alloc(32)]) };
  for (const [what, key] of Object.entries(bad)) {
    assert.throws(() => sealed.parsePublicKey(key.toString('base64url')), /not an X-Wing key/, what);
    assert.throws(() => sealKeyOf(key.toString('base64url'), { sealed: true }), (e) => e.status === 400 && /Nothing was charged/.test(e.message), what);
  }
  assert.deepEqual(sealed.parsePublicKey(good.toString('base64url')), good);
});

test('sealed_for is what the seller saw: a bare "?" and a redirect', async () => {
  assert.equal(targetOf({ url: 'https://seller.test/data?' }).url, 'https://seller.test/data');
  assert.equal(targetOf({ url: 'https://seller.test/data?a=%20b#c' }).url, 'https://seller.test/data?a=%20b');
  assert.deepEqual(['https://a.test/d?', 'https://a.test/d?#x', 'https://a.test/d?q=?', 'https://a.test', 'https://a.test/d#?'].map(sealed.requestTarget), ['/d?', '/d?', '/d?q=?', '/', '/d']);
  for (const [as, target] of [['GET', '/new?'], ['POST', '/new']]) { // a 303, then a 307
    const buyer = sealed.createSealedRequest();
    const state = { seals: true, paid: [] };
    const deps = depsOf(state);
    const quote = await quoteFor({ url: URL_, method: 'POST', body: '{}' }, deps);
    deps.payFetch = async (_url, init) => {
      notePayment({ name: 'payment-signature', value: PAYMENT });
      const out = { sealed: sealed.seal(Buffer.from('{"ok":1}'), new Headers(init.headers).get(sealed.HEADER), { aad: sealed.aadOf({ method: as, target, paymentHeader: PAYMENT }) }) };
      return Object.defineProperties(new Response(JSON.stringify(out), { status: 200 }), { url: { value: `https://seller.test${target}` }, redirected: { value: true } });
    };
    const out = await payUrl(quote, { body: '{}', sealKey: buyer.headers[sealed.HEADER] }, deps);
    const { payment_sha256: paymentSha256, ...request } = out.sealed_for;
    assert.deepEqual(request, { method: 'POST', target, redirected: true });
    assert.deepEqual(buyer.open(out.answer, { ...request, paymentSha256 }), { ok: 1 }, as);
  }
});

test('anything in the clear next to the sealed part is not a sealed answer', () => {
  const env = { sealed: sealed.seal(Buffer.from('{}'), sealed.keyPair().publicKey) };
  assert.equal(sealed.isSealed(env), true);
  assert.equal(sealed.isSealed({ ...env, temp_c: 11 }), false);
  assert.equal(sealed.isSealed({ sealed: { ...env.sealed, preview: 'temp_c 11' } }), false);
  for (const v of [null, [], 'x', { sealed: null }, { sealed: [] }]) assert.equal(sealed.isSealed(v), false);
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

test('POST /v1/pay with X-Sealed-Delivery: the quote says who seals, refusals come before the 402, unsealed is a strike for sealed calls only', async () => {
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
    assert.equal(payStrikes.has('sealed seller.test'), true, 'it took the money and did not seal: not paid for that again for a while');
    const paid = state.paid.length;
    const again = await call(URL_, buyer.headers);
    assert.equal(again.status, 409);
    assert.match((await again.json()).error, /for a sealed answer again until then\. Without X-Sealed-Delivery it still does\. Nothing was charged/);
    assert.equal(state.paid.length, paid);
    const others = await call(URL_);
    assert.deepEqual([others.status, (await others.json()).answer], [200, { temp_c: 11 }], 'a buyer without a key has no part in it');
    const notAKey = await call(URL_, { 'x-sealed-delivery': Buffer.alloc(1216, 0xff).toString('base64url') });
    assert.deepEqual([notAKey.status, state.paid.length], [400, paid + 1]);
    state.seals = false;
    const none = await call('https://plain.test/w', buyer.headers);
    assert.equal(none.status, 422);
    assert.match((await none.json()).error, /doesn't offer sealed delivery/);
  } finally { server.close(); }
});
