// Recourse (lib/recourse.js): signed offers, receipts, refund promise, delivery recovery, escrow.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { createOfferEIP712 } = require('@x402/extensions/offer-receipt');
const { recourseOf, describe, canonical, clearCache, cached } = require('../lib/recourse');

test.beforeEach(() => clearCache());

const URL_ = 'https://seller.example/api/data?q=1';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const payToKey = privateKeyToAccount(generatePrivateKey());
const otherKey = privateKeyToAccount(generatePrivateKey());
const accept = (over = {}) => ({ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: USDC, payTo: payToKey.address, maxTimeoutSeconds: 60, ...over });
const offer = (account, over = {}, index = 0) => createOfferEIP712('https://seller.example/api/data', { acceptIndex: index, scheme: 'exact', network: 'eip155:8453', asset: USDC, payTo: payToKey.address, amount: '10000', offerValiditySeconds: 600, ...over }, (args) => account.signTypedData(args));

// A fake safeFetch serving a few well-known files.
function site(files = {}) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const body = files[new URL(url).pathname];
    if (body === undefined) return { status: 404, text: async () => 'not found' };
    return { status: 200, text: async () => JSON.stringify(body) };
  };
  fetch.calls = calls;
  return fetch;
}

test('a signed offer by payTo that matches its accepts entry: verified, authorized, recourse', async () => {
  const ch = { accepts: [accept()], extensions: { 'offer-receipt': { info: { offers: [await offer(payToKey)] } } } };
  const r = await recourseOf(ch, URL_, { safeFetch: site() });
  assert.deepEqual([r.signed_offers.count, r.signed_offers.verified, r.signed_offers.authorized, r.signed_offers.problems.length], [1, 1, 1, 0]);
  assert.equal(r.any, true);
  assert.match(describe(r), /signs its offers \(1\/1/);
});

test('an offer with other terms than its accepts entry, or by an unlisted key, is a problem; a did:web key is authorized', async () => {
  const differs = { accepts: [accept({ amount: '20000' })], extensions: { 'offer-receipt': { info: { offers: [await offer(payToKey)] } } } };
  assert.deepEqual((await recourseOf(differs, URL_, { safeFetch: site() })).signed_offers.problems.map((p) => p.problem), ['terms_differ']);
  const byOther = { accepts: [accept()], extensions: { 'offer-receipt': { info: { offers: [await offer(otherKey)] } } } };
  assert.deepEqual((await recourseOf(byOther, URL_, { safeFetch: site() })).signed_offers.problems.map((p) => p.problem), ['signer_not_authorized']);
  const did = { verificationMethod: [{ id: 'did:web:seller.example#k', type: 'EcdsaSecp256k1RecoveryMethod2020', blockchainAccountId: `eip155:1:${otherKey.address}` }] };
  clearCache();
  const ok = await recourseOf(byOther, URL_, { safeFetch: site({ '/.well-known/did.json': did }) });
  assert.equal(ok.signed_offers.authorized, 1);
  assert.equal(ok.signed_offers.problems.length, 0);
  const tampered = await offer(payToKey);
  tampered.payload = { ...tampered.payload, payTo: otherKey.address };
  const bad = await recourseOf({ accepts: [accept()], extensions: { 'offer-receipt': { info: { offers: [tampered] } } } }, URL_, { safeFetch: site() });
  assert.ok(bad.signed_offers.problems.length > 0, 'a changed payload no longer verifies against payTo');
});

test('a declared receipt, delivery recovery and an auth-capture option count as recourse', async () => {
  const ch = {
    accepts: [accept({ scheme: 'auth-capture', extra: { captureDeadline: 1_900_000_000, refundDeadline: 1_900_086_400 } })],
    extensions: { 'offer-receipt': { info: { receipt: { format: 'eip712' } } }, 'delivery-recovery': { info: { version: 1, recoveryWindowSeconds: 86400 } } },
  };
  const r = await recourseOf(ch, URL_, { safeFetch: site(), now: 1_800_000_000 });
  assert.equal(r.signed_receipts, true);
  assert.deepEqual(r.delivery_recovery, { version: 1, window_seconds: 86400 });
  assert.equal(r.escrow[0].open, true);
  const text = describe(r);
  assert.match(text, /signs a receipt after payment/);
  assert.match(text, /re-fetch a paid deliverable for 24 h/);
  assert.match(text, /escrow \(auth-capture\)/);
  assert.match(text, /Doctor does not enforce them/);
});

test("Doctor's own fetch has the text as a string: well-known files are read the same", async () => {
  clearCache();
  const promise = { v: 1, kind: 'x402.refund-promise.v1', promise_id: 'p1', terms: { window_days: 30 } };
  const asString = (files) => async (url) => { const r = await site(files)(url); return { ...r, text: await r.text() }; };
  const r = await recourseOf({ accepts: [accept()] }, URL_, { safeFetch: asString({ '/.well-known/x402-refund': promise }) });
  assert.equal(r.refund_promise.covers_this_payment, true);
  clearCache();
});

test('well-known files are kept for repeated checks, but never more than a few megabytes of them', async () => {
  let asked = 0;
  const pad = `[${Array(20000).fill('{}').join(',')}]`; // small as text, 40 times as large once read
  const big = async () => { asked += 1; return { status: 200, text: `{"kind":"x402.refund-promise.v1","terms":{"window_days":30},"pad":${pad}}` }; };
  const check = (i) => recourseOf({ accepts: [accept()] }, `https://s${i}.example/api`, { safeFetch: big });
  for (let i = 0; i < 100; i++) assert.equal((await check(i)).refund_promise.window_days, 30);
  assert.equal(asked, 100);
  assert.equal((await check(99)).refund_promise.window_days, 30);
  assert.equal(asked, 100, 'the last one is still there');
  const { files, characters } = cached();
  assert.ok(files > 50 && files < 100 && characters <= 4 * 1024 * 1024, JSON.stringify({ files, characters }));
  clearCache();
  assert.deepEqual(cached(), { files: 0, characters: 0 });
});

test('more options than Doctor reads: an offer for one of the others is no contradiction', async () => {
  const ch = { accepts: [accept({ amount: '20000' })], extensions: { 'offer-receipt': { info: { offers: [await offer(payToKey)] } } } };
  assert.deepEqual((await recourseOf(ch, URL_, { safeFetch: site(), unread: true })).signed_offers.problems, []);
});

test('a refund promise at /.well-known/x402-refund: ES256 signature checked, scope against this payment', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' };
  const body = {
    v: 1, kind: 'x402.refund-promise.v1', promise_id: 'p1', issued_at: '2026-12-01T00:00:00Z',
    seller: { name: 'Seller', contact: 'mailto:x@seller.example' },
    terms: { basis: 'non-delivery', window_days: 14, window_from: 'payment', remedy: { type: 'refund', percent: 100 } },
    hosts: ['seller.example'], payees: [payToKey.address], networks: ['eip155:8453'], assets: [USDC],
  };
  const signature = crypto.sign('sha256', Buffer.from(canonical(body)), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const doc = { ...body, signed: true, alg: 'ECDSA-P256-SHA256', key_id: 'k1', signature };
  const files = { '/.well-known/x402-refund': doc, '/.well-known/x402-refund-keys.json': { keys: [jwk] } };
  const r = await recourseOf({ accepts: [accept()] }, URL_, { safeFetch: site(files), now: 1_800_000_000 });
  assert.deepEqual([r.refund_promise.signature, r.refund_promise.covers_this_payment, r.refund_promise.basis, r.refund_promise.percent], ['valid', true, 'non-delivery', 100]);
  assert.equal(r.any, true);
  assert.match(describe(r), /refund promise \(non-delivery, 14 days, refund 100%; signature valid\)/);
  // Another payTo is not covered; a changed document fails the signature.
  const other = await recourseOf({ accepts: [accept({ payTo: otherKey.address })] }, URL_, { safeFetch: site(files), now: 1_800_000_000 });
  assert.equal(other.refund_promise.covers_this_payment, false);
  assert.equal(other.any, false);
  clearCache();
  const forged = await recourseOf({ accepts: [accept()] }, URL_, { safeFetch: site({ ...files, '/.well-known/x402-refund': { ...doc, terms: { ...doc.terms, window_days: 365 } } }), now: 1_800_000_000 });
  assert.equal(forged.refund_promise.signature, 'invalid');
});

test('nothing declared: no recourse, said plainly', async () => {
  const r = await recourseOf({ accepts: [accept()] }, URL_, { safeFetch: site() });
  assert.equal(r.any, false);
  assert.match(describe(r), /declares no recourse/);
  assert.equal(await recourseOf(null, URL_, { safeFetch: site() }), null);
});

test('evidence needs an authorized signer: an offer only by an unlisted key, or a closed escrow, is no recourse (Q105 review)', async () => {
  const byOther = { accepts: [accept()], extensions: { 'offer-receipt': { info: { offers: [await offer(otherKey)] } } } };
  const r = await recourseOf(byOther, URL_, { safeFetch: site() });
  assert.deepEqual([r.signed_offers.verified, r.signed_offers.authorized], [1, 0]);
  assert.equal(r.any, false, 'a recovered signer that is not payTo or a did.json key proves nothing');
  assert.match(describe(r), /declares no recourse/);
  const closed = { accepts: [accept({ scheme: 'auth-capture', extra: { captureDeadline: 1_700_000_000, refundDeadline: 1_700_086_400 } })] };
  const c = await recourseOf(closed, URL_, { safeFetch: site(), now: 1_800_000_000 });
  assert.equal(c.any, false, 'a refund deadline in the past is no recourse');
  assert.equal(c.escrow, null);
  assert.equal(c.escrow_closed[0].open, false);
  const differs = { accepts: [accept({ amount: '20000' })], extensions: { 'offer-receipt': { info: { offers: [await offer(payToKey)] } } } };
  const d = await recourseOf(differs, URL_, { safeFetch: site() });
  assert.deepEqual([d.signed_offers.authorized, d.signed_offers.evidence, d.any], [1, 0, false], 'payTo signed other terms than it asks: no evidence of these terms');
});

test('acceptIndex is a hint: an offer pointing at another entry counts for the entry its signed terms name', async () => {
  const ch = { accepts: [accept({ amount: '20000' }), accept()], extensions: { 'offer-receipt': { info: { offers: [await offer(payToKey, {}, 0)] } } } };
  const r = await recourseOf(ch, URL_, { safeFetch: site() });
  assert.deepEqual(r.signed_offers.problems, []);
  assert.deepEqual([r.signed_offers.authorized, r.signed_offers.evidence, r.any], [1, 1, true]);
  const none = { accepts: [accept({ amount: '20000' })], extensions: { 'offer-receipt': { info: { offers: [await offer(payToKey, {}, 0)] } } } };
  assert.deepEqual((await recourseOf(none, URL_, { safeFetch: site() })).signed_offers.problems, [{ offer: 0, problem: 'terms_differ', accept_index: 0 }]);
});

test('an offer signed for another resource of the seller is no evidence here; the 402\'s resource.url also counts', async () => {
  const elsewhere = await createOfferEIP712('https://seller.example/api/other', { acceptIndex: 0, scheme: 'exact', network: 'eip155:8453', asset: USDC, payTo: payToKey.address, amount: '10000', offerValiditySeconds: 600 }, (args) => payToKey.signTypedData(args));
  const ch = { accepts: [accept()], extensions: { 'offer-receipt': { info: { offers: [elsewhere] } } } };
  const r = await recourseOf(ch, URL_, { safeFetch: site() });
  assert.deepEqual(r.signed_offers.problems.map((p) => p.problem), ['other_resource']);
  assert.deepEqual([r.signed_offers.authorized, r.signed_offers.evidence, r.any], [1, 0, false]);
  // The 402 names the resource the offer was signed for (another path on the same origin): it counts.
  const named = { ...ch, resource: { url: 'https://seller.example/api/other?x=1' } };
  assert.equal((await recourseOf(named, 'https://seller.example/api/alias', { safeFetch: site() })).signed_offers.evidence, 1);
  // resource.url is unsigned: another origin replaying the 402 and its offers gets no evidence from it.
  assert.equal((await recourseOf(named, 'https://copycat.example/api/other', { safeFetch: site() })).signed_offers.evidence, 0);
  // The query string and a trailing slash do not make it another resource.
  const same = { accepts: [accept()], extensions: { 'offer-receipt': { info: { offers: [await offer(payToKey)] } } } };
  assert.equal((await recourseOf(same, 'https://SELLER.example/api/data/?q=2', { safeFetch: site() })).signed_offers.evidence, 1);
});
