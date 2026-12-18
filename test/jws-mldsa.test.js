// ML-DSA-65 JWS receipts (lib/jws-mldsa.js) as x402-foundation/x402#4599 proposes, and their use in the standard
// offer-receipt hook (lib/offer-receipt.js): opt-in per request, the AKP key in did.json.
const test = require('node:test');
const assert = require('node:assert/strict');
const VECTOR = require('./fixtures/x402-4599-mldsa-jws.json');
const { jcs, keyPairFromSeed, signJws, verifyJws, createJwsSigner } = require('../lib/jws-mldsa');
const { createSigner } = require('../lib/receipt');
const { createReceiptExtension, declareReceipts, didDocument, pqOn } = require('../lib/offer-receipt');

const SEED = 'a'.repeat(64);
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';

test('x402#4599 Appendix A: same public key, byte-identical JWS (deterministic), and it verifies', () => {
  const kp = keyPairFromSeed(Buffer.from(VECTOR.seed, 'hex'));
  assert.deepEqual(kp.jwk, VECTOR.jwk);
  assert.equal(signJws(VECTOR.payload, { secretKey: kp.secretKey, kid: VECTOR.kid, deterministic: true }), VECTOR.jws);
  const v = verifyJws(VECTOR.jws, VECTOR.jwk, { kid: VECTOR.kid });
  assert.equal(v.valid, true);
  assert.deepEqual(v.payload, VECTOR.payload);
});

test('fail closed: another key, another kid, a changed payload, an ES256K header, a classical JWK', () => {
  const other = keyPairFromSeed(Buffer.alloc(32, 7));
  assert.equal(verifyJws(VECTOR.jws, other.jwk).valid, false);
  assert.match(verifyJws(VECTOR.jws, VECTOR.jwk, { kid: 'did:web:x.example#k' }).reason, /kid/);
  const [h, , s] = VECTOR.jws.split('.');
  const p2 = Buffer.from(jcs({ ...VECTOR.payload, payer: '0x0000000000000000000000000000000000000001' })).toString('base64url');
  assert.equal(verifyJws(`${h}.${p2}.${s}`, VECTOR.jwk).valid, false);
  const es = Buffer.from(JSON.stringify({ alg: 'ES256K', kid: VECTOR.kid })).toString('base64url');
  assert.match(verifyJws(`${es}.${VECTOR.jws.split('.')[1]}.${s}`, VECTOR.jwk).reason, /alg/);
  assert.match(verifyJws(VECTOR.jws, { kty: 'EC', crv: 'secp256k1' }).reason, /AKP/);
  assert.equal(verifyJws('not.a.jws!', VECTOR.jwk).valid, false);
});

test('JCS: sorted keys, no whitespace, nested objects and arrays', () => {
  assert.equal(jcs({ b: 1, a: [true, null, 'x'], c: { z: 2, y: 'é' } }), '{"a":[true,null,"x"],"b":1,"c":{"y":"é","z":2}}');
});

test('the signer comes from PQ_SIGNER_SEED with its own label (not the cosigning key); none without a seed', () => {
  assert.equal(createJwsSigner({}), null);
  const a = createJwsSigner({ PQ_SIGNER_SEED: SEED }, { label: 'x402-doctor' });
  const b = createJwsSigner({ PQ_SIGNER_SEED: SEED }, { label: 'fizzl-buy' });
  assert.notEqual(a.jwk.pub, b.jwk.pub, 'Doctor and Fizzl Buy sign with different keys');
  const cosign = createSigner({ RECEIPT_SIGNER_SECRET: 'jws-test-secret-0123456789abcdef', PQ_SIGNER_SEED: SEED });
  assert.notEqual(cosign.jws.jwk.pub, cosign.pq.publicKeyBase64Url, 'not the cosigning key');
});

test('offer-receipt: a request with ?pq=1 or X-Fizzl-PQ gets an ML-DSA-65 JWS receipt; others keep EIP-712', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: 'jws-test-secret-0123456789abcdef', PQ_SIGNER_SEED: SEED });
  const ext = createReceiptExtension(signer, { publicUrl: 'https://x402-doctor.fizzl.eu' });
  const ctx = (url, headers = {}) => ({ result: { success: true, payer: PAYER, network: 'eip155:8453', transaction: '0xabc' }, transportContext: { request: { adapter: { getUrl: () => url, getHeader: (n) => headers[n.toLowerCase()] } } } });
  const kid = 'did:web:x402-doctor.fizzl.eu#receipt-signer-pq';
  for (const c of [ctx('https://x402-doctor.fizzl.eu/api/v1/preflight?url=x&pq=1'), ctx('https://x402-doctor.fizzl.eu/api/v1/preflight', { 'x-fizzl-pq': 'true' })]) {
    const { receipt } = (await ext.enrichSettlementResponse({}, c)).info;
    assert.equal(receipt.format, 'jws');
    assert.equal(receipt.payload, undefined, 'JWS carries no separate payload');
    const v = verifyJws(receipt.signature, signer.jws.jwk, { kid });
    assert.equal(v.valid, true);
    assert.deepEqual(Object.keys(v.payload).sort(), ['issuedAt', 'network', 'payer', 'resourceUrl', 'transaction', 'version']);
    assert.equal(v.payload.resourceUrl, 'https://x402-doctor.fizzl.eu/api/v1/preflight', 'without the query');
    assert.equal(Buffer.from(receipt.signature.split('.')[2], 'base64url').length, 3309);
  }
  assert.equal((await ext.enrichSettlementResponse({}, ctx('https://x402-doctor.fizzl.eu/api/v1/preflight'))).info.receipt.format, 'eip712');
  // Without a seed there is no JWS signer: ?pq=1 still gets the EIP-712 receipt.
  const plain = createSigner({ RECEIPT_SIGNER_SECRET: 'jws-test-secret-0123456789abcdef' }, { pq: null });
  const r = await createReceiptExtension(plain, { publicUrl: 'https://x402-doctor.fizzl.eu' }).enrichSettlementResponse({}, ctx('https://x402-doctor.fizzl.eu/a?pq=1'));
  assert.equal(r.info.receipt.format, 'eip712');
});

test('did.json carries the AKP key; the 402 names the JWS alternative only when the seed is set', () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: 'jws-test-secret-0123456789abcdef', PQ_SIGNER_SEED: SEED });
  const doc = didDocument('https://x402-doctor.fizzl.eu', signer);
  const m = doc.verificationMethod.find((x) => x.id.endsWith('#receipt-signer-pq'));
  assert.deepEqual(m.publicKeyJwk, signer.jws.jwk);
  assert.equal(m.publicKeyJwk.priv, undefined, 'never the private key');
  assert.ok(doc.assertionMethod.includes(m.id));
  assert.equal(pqOn({ PQ_SIGNER_SEED: SEED }), true);
  assert.equal(pqOn({}), false);
  const d = declareReceipts('https://x402-doctor.fizzl.eu', { pq: true })['offer-receipt'].info.receipt;
  assert.deepEqual(d.alternatives, [{ format: 'jws', alg: 'ML-DSA-65', signer: 'did:web:x402-doctor.fizzl.eu#receipt-signer-pq', request: 'header X-Fizzl-PQ: 1 or ?pq=1' }]);
  assert.equal(declareReceipts('https://x402-doctor.fizzl.eu')['offer-receipt'].info.receipt.alternatives, undefined);
});
