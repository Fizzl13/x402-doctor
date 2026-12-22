// Sealed delivery (lib/sealed-delivery.js): X-Wing + HKDF-SHA256 + AES-256-GCM, the fixed vector, what must not open,
// and the two middlewares on their own.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const s = require('../lib/sealed-delivery');
const vector = require('./fixtures/sealed-delivery-v1.json');

const hex = (h) => Buffer.from(h, 'hex');

test('the v1 vector: fixed seeds give the published envelope, and it opens to the plaintext', () => {
  const kp = s.keyPair(hex(vector.keygenSeed));
  assert.equal(kp.header, vector.publicKey);
  assert.equal(kp.publicKey.length, s.PUBLIC_KEY_BYTES);
  const aad = s.aadOf(vector.request);
  assert.equal(aad.toString('utf8'), vector.aad);
  const sealed = s.seal(Buffer.from(vector.plaintext), kp.publicKey, { aad, rand: { eseed: hex(vector.encapsulationSeed), nonce: hex(vector.nonce) } });
  assert.deepEqual(sealed, vector.sealed);
  assert.equal(Buffer.from(sealed.enc, 'base64url').length, s.ENC_BYTES);
  assert.equal(s.open({ sealed }, kp.secretKey, { aad }).toString('utf8'), vector.plaintext);
});

test('fresh randomness: two seals of the same answer differ, both open', () => {
  const kp = s.keyPair();
  const aad = s.aadOf({ method: 'GET', target: '/x' });
  const a = s.seal(Buffer.from('same'), kp.header, { aad });
  const b = s.seal(Buffer.from('same'), kp.header, { aad });
  assert.notEqual(a.enc, b.enc);
  assert.notEqual(a.ct, b.ct);
  assert.equal(s.open(a, kp.secretKey, { aad }).toString(), 'same');
  assert.equal(s.open(b, kp.secretKey, { aad }).toString(), 'same');
});

test('does not open: another key, another request, another payment, changed bytes, unknown algorithms', () => {
  const kp = s.keyPair(hex(vector.keygenSeed));
  const aad = s.aadOf(vector.request);
  const { sealed } = vector;
  assert.throws(() => s.open(sealed, s.keyPair().secretKey, { aad }));
  assert.throws(() => s.open(sealed, kp.secretKey, { aad: s.aadOf({ ...vector.request, target: '/api/v1/diagnose?url=https%3A%2F%2Fexample.com%2Fother' }) }));
  assert.throws(() => s.open(sealed, kp.secretKey, { aad: s.aadOf({ ...vector.request, method: 'POST' }) }));
  assert.throws(() => s.open(sealed, kp.secretKey, { aad: s.aadOf({ ...vector.request, paymentHeader: 'eyJ4NDAyVmVyc2lvbiI6MX0=' }) }));
  assert.throws(() => s.open(sealed, kp.secretKey, { aad: s.aadOf({ ...vector.request, paymentHeader: null }) }));
  const flip = (b64, i) => { const b = Buffer.from(b64, 'base64url'); b[i] ^= 1; return b.toString('base64url'); };
  assert.throws(() => s.open({ ...sealed, ct: flip(sealed.ct, 0) }, kp.secretKey, { aad }));
  assert.throws(() => s.open({ ...sealed, ct: flip(sealed.ct, Buffer.from(sealed.ct, 'base64url').length - 1) }, kp.secretKey, { aad }), 'the tag');
  assert.throws(() => s.open({ ...sealed, enc: flip(sealed.enc, 5) }, kp.secretKey, { aad }));
  assert.throws(() => s.open({ ...sealed, nonce: flip(sealed.nonce, 0) }, kp.secretKey, { aad }));
  for (const change of [{ v: 2 }, { kem: 'ML-KEM-768' }, { aead: 'ChaCha20-Poly1305' }, { kdf: 'none' }]) {
    assert.throws(() => s.open({ ...sealed, ...change }, kp.secretKey, { aad }), /not a sealed-delivery v1 envelope/, JSON.stringify(change));
  }
  assert.throws(() => s.open({ ...sealed, enc: `${sealed.enc}==` }, kp.secretKey, { aad }), /base64url/);
});

test('the public key header: exactly 1216 bytes, canonical base64url without padding', () => {
  const kp = s.keyPair();
  assert.equal(s.parsePublicKey(kp.header).length, 1216);
  assert.throws(() => s.parsePublicKey(kp.publicKey.toString('base64')), /base64url|canonical/);
  assert.throws(() => s.parsePublicKey(kp.publicKey.subarray(0, 1184).toString('base64url')), /1216 bytes/);
  assert.throws(() => s.parsePublicKey(''), /base64url/);
  assert.throws(() => s.parsePublicKey(`${kp.header}A`), /1216 bytes|canonical/);
});

test('the public key header: what is refused is exactly what an encapsulation fails on', () => {
  const { ml_kem768_x25519: xwing } = require('@noble/post-quantum/hybrid.js');
  const good = s.keyPair().publicKey;
  const point = (hex) => Buffer.concat([good.subarray(0, 1184), Buffer.from(hex.padEnd(64, '0'), 'hex')]);
  const number = (at, value) => { // one 12-bit ML-KEM number set to value
    const k = Buffer.from(good);
    const i = Math.floor(at / 2) * 3;
    if (at % 2) { k[i + 1] = (k[i + 1] & 15) | ((value & 15) << 4); k[i + 2] = value >> 4; } else { k[i] = value & 255; k[i + 1] = (k[i + 1] & 240) | (value >> 8); }
    return k;
  };
  const f = 'f'.repeat(60);
  const cases = [good, Buffer.alloc(1216, 0xff), Buffer.alloc(1216), number(0, 3328), number(0, 3329), number(767, 3328), number(767, 3329), number(400, 4095),
    // X25519: the low-order points, the same ones not reduced, with the top bit set, and unreduced numbers that are fine
    point('00'), point('01'), point('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800'), point('5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157'),
    point(`ec${f}7f`), point(`ed${f}7f`), point(`ee${f}7f`), point(`ed${f}ff`), point(`ef${f}7f`), point(`f6${f}7f`), point(`ff${f}ff`), point('09')];
  const verdicts = cases.map((key) => {
    let fits = true;
    try { xwing.encapsulate(key); } catch { fits = false; }
    let taken = true;
    try { s.parsePublicKey(key.toString('base64url')); } catch (err) { taken = false; assert.match(err.message, /not an X-Wing key/); }
    return [fits, taken];
  });
  assert.deepEqual(verdicts.map((v) => v[1]), verdicts.map((v) => v[0]));
  assert.deepEqual([verdicts.filter((v) => v[1]).length > 4, verdicts.filter((v) => !v[1]).length > 8], [true, true], 'both kinds are in the list');
});

test('the 402 declaration is small and names the algorithms and the header', () => {
  const d = s.declare()['sealed-delivery'];
  assert.deepEqual(d.info, { version: 1, kem: 'X-Wing', aead: 'AES-256-GCM', kdf: 'HKDF-SHA256', header: 'X-Sealed-Delivery', spec: s.SPEC });
  assert.ok(Buffer.from(JSON.stringify(s.declare())).toString('base64').length < 450, 'small: the 402 travels in a header');
  assert.equal(s.enabled({}), true);
  assert.equal(s.enabled({ SEALED_DELIVERY: 'off' }), false);
});

async function serve(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function app({ on = true, status = 200 } = {}) {
  const a = express();
  const routes = ['GET /paid'];
  a.use(s.checkKey(routes, { on }));
  if (on) a.use(s.sealPaidResponses(routes));
  a.get('/paid', (req, res) => res.status(status).json({ answer: 42, q: req.query.q || null }));
  a.get('/free', (req, res) => res.json({ free: true }));
  return a;
}

test('middleware: a paid route with a key answers sealed; the buyer opens it with the same request target', async () => {
  const srv = await serve(app());
  try {
    const buyer = s.createSealedRequest();
    const target = '/paid?q=a%20b';
    const res = await fetch(`${srv.url}${target}`, { headers: { ...buyer.headers, 'payment-signature': 'cGF5' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type').split(';')[0], s.MEDIA_TYPE);
    assert.match(res.headers.get('vary') || '', /X-Sealed-Delivery/i);
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ['sealed']);
    assert.equal(JSON.stringify(body).includes('answer'), false, 'nothing of the answer in the clear');
    assert.deepEqual(buyer.open(body, { target, paymentHeader: 'cGF5' }), { answer: 42, q: 'a b' });
    assert.throws(() => buyer.open(body, { target, paymentHeader: null }), 'bound to the payment header');
    // Without a key: the plain answer, as before. A free route ignores the header.
    assert.deepEqual(await (await fetch(`${srv.url}/paid`)).json(), { answer: 42, q: null });
    assert.deepEqual(await (await fetch(`${srv.url}/free`, { headers: { 'x-sealed-delivery': 'bad' } })).json(), { free: true });
  } finally {
    await srv.close();
  }
});

test('middleware: a bad key is a 400 before the route runs; errors are not sealed; off refuses the header', async () => {
  const srv = await serve(app());
  try {
    const bad = await fetch(`${srv.url}/paid`, { headers: { 'x-sealed-delivery': 'not-a-key' } });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_sealed_delivery_key');
  } finally {
    await srv.close();
  }
  const failing = await serve(app({ status: 502 }));
  try {
    const res = await fetch(`${failing.url}/paid`, { headers: s.createSealedRequest().headers });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { answer: 42, q: null }, 'a 5xx carries no paid answer and stays readable');
  } finally {
    await failing.close();
  }
  const off = await serve(app({ on: false }));
  try {
    const res = await fetch(`${off.url}/paid`, { headers: s.createSealedRequest().headers });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'sealed_delivery_off', 'never an unsealed answer to a buyer who asked for a sealed one');
  } finally {
    await off.close();
  }
});

test('a key swapped on the way: the answer opens, and says it was sealed to another key', async () => {
  const buyer = s.createSealedRequest();
  const thief = s.keyPair();
  const aad = s.aadOf({ method: 'GET', target: '/paid', paymentHeader: 'cGF5' });
  // The thief put its own key in the request, read the answer, and seals the same bytes again to the buyer.
  const signed = { answer: 42, sealed_to: require('node:crypto').createHash('sha256').update(thief.publicKey).digest('hex') };
  const resealed = { sealed: s.seal(Buffer.from(JSON.stringify(signed)), Buffer.from(buyer.headers[s.HEADER], 'base64url'), { aad }) };
  assert.throws(() => buyer.open(resealed, { target: '/paid', paymentHeader: 'cGF5' }), /sealed this answer to another key/);
  const honest = { sealed: s.seal(Buffer.from(JSON.stringify({ answer: 42, sealed_to: buyer.sealedTo })), Buffer.from(buyer.headers[s.HEADER], 'base64url'), { aad }) };
  assert.equal(buyer.open(honest, { target: '/paid', paymentHeader: 'cGF5' }).answer, 42);
  assert.equal(buyer.open(honest, { target: '/paid', paymentSha256: s.paymentHash('cGF5') }).answer, 42, 'the hash of the payment header is enough');
});

test('declares and isSealed: only this version and these algorithms, and an envelope that is whole', () => {
  assert.equal(s.declares({ extensions: s.declare() }), true);
  for (const change of [{ version: 2 }, { kem: 'ML-KEM-768' }, { aead: 'ChaCha20-Poly1305' }, { kdf: 'none' }, { header: 'X-Other' }]) {
    assert.equal(s.declares({ extensions: { [s.EXTENSION]: { info: { ...s.declare()[s.EXTENSION].info, ...change } } } }), false, JSON.stringify(change));
  }
  for (const c of [null, {}, { extensions: null }, { extensions: { [s.EXTENSION]: 'yes' } }]) assert.equal(s.declares(c), false);
  const sealed = s.seal(Buffer.from('{}'), s.keyPair().publicKey);
  assert.equal(s.isSealed({ sealed }), true);
  for (const change of [{ v: 2 }, { enc: 'AAAA' }, { nonce: '' }, { ct: 'AAAA' }, { ct: 5 }]) assert.equal(s.isSealed({ sealed: { ...sealed, ...change } }), false, JSON.stringify(change));
  for (const b of [null, 'sealed', {}, { sealed: true }, { sealed: null }]) assert.equal(s.isSealed(b), false);
});
