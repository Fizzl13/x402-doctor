// Post-quantum cosignatures on receipts (lib/pq-cosign.js, lib/receipt.js): opt-in, both signatures checked,
// fail-closed, the published key, and the fixed vectors other verifiers use.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { ml_dsa65 } = require('@noble/post-quantum/ml-dsa.js');
const { createSigner, verifyReceipt, signPaidResponses, canonicalJson, sha256, inputHash } = require('../lib/receipt');
const { createPqSigner, verifyPqCosignature, wantsPq, DOMAIN_PREFIX } = require('../lib/pq-cosign');
const vectors = require('./vectors/pq-receipt-v1.json');
const { build } = require('../scripts/pq-vectors');

const SECRET = 'test-secret-that-is-long-enough-0123456789';
const SEED = 'a1'.repeat(32);
const ROUTE = 'GET /api/v1/preflight';
const INPUT = { url: 'https://api.example.com/paid' };

test('no PQ_SIGNER_SEED, or a bad one: no PQ signer; the key depends on seed and label', () => {
  assert.equal(createPqSigner({}), null);
  assert.equal(createPqSigner({ PQ_SIGNER_SEED: 'abc' }), null);
  const a = createPqSigner({ PQ_SIGNER_SEED: SEED });
  assert.equal(a.publicKeyBase64Url, createPqSigner({ PQ_SIGNER_SEED: SEED }).publicKeyBase64Url, 'stable');
  assert.notEqual(a.publicKeyBase64Url, createPqSigner({ PQ_SIGNER_SEED: SEED }, { label: 'presign-guard' }).publicKeyBase64Url, 'one seed, two services, two keys');
  assert.equal(Buffer.from(a.publicKeyBase64Url, 'base64url').length, 1952, 'ML-DSA-65 public key');
  assert.match(a.keyId, /^[0-9a-f]{64}$/);
});

test('opt-in: without the ask a receipt is as before; with it, it carries an ML-DSA-65 cosignature over the EIP-191 message', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET, PQ_SIGNER_SEED: SEED });
  const plain = await signer.sign({ verdict: 'go' }, { route: ROUTE, input: INPUT });
  assert.equal(plain.receipt.pq_cosignature, undefined);
  const signed = await signer.sign({ verdict: 'go' }, { route: ROUTE, input: INPUT, pq: true });
  const c = signed.receipt.pq_cosignature;
  assert.equal(c.algorithm, 'ML-DSA-65');
  assert.equal(c.nistFips, 'FIPS-204');
  assert.equal(c.domainPrefix, DOMAIN_PREFIX);
  const { signature: _s, pq_cosignature: _c, ...rest } = signed.receipt;
  const message = canonicalJson({ verdict: 'go', receipt: rest });
  assert.equal(c.classicalPayloadDigest, sha256(message), 'binds the bytes the EIP-191 signature covers');
  assert.ok(ml_dsa65.verify(Buffer.from(c.signatureBase64Url, 'base64url'), Buffer.from(`${DOMAIN_PREFIX}${c.classicalPayloadDigest}`), Buffer.from(c.publicKeyBase64Url, 'base64url')));
  const v = await verifyReceipt(signed, { signers: signer.signers, route: ROUTE, input: INPUT, pqKeyIds: [signer.pq.keyId] });
  assert.equal(v.valid, true);
  assert.deepEqual(v.pq_cosignature, { valid: true, algorithm: 'ML-DSA-65', key_id: signer.pq.keyId });
  assert.equal((await verifyReceipt(plain, { signers: signer.signers })).pq_cosignature, undefined, 'old receipts verify as before');
  const noSeed = createSigner({ RECEIPT_SIGNER_SECRET: SECRET });
  assert.equal((await noSeed.sign({ verdict: 'go' }, { route: ROUTE, input: INPUT, pq: true })).receipt.pq_cosignature, undefined, 'asked, but off: no cosignature');
});

test('fail-closed: a changed body, a broken PQ signature, a transplanted cosignature or an unknown key is not valid', async () => {
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET, PQ_SIGNER_SEED: SEED });
  const a = await signer.sign({ verdict: 'go' }, { route: ROUTE, input: INPUT, pq: true });
  const b = await signer.sign({ verdict: 'no_go' }, { route: ROUTE, input: INPUT, pq: true });
  const opts = { signers: signer.signers, pqKeyIds: [signer.pq.keyId] };
  assert.match((await verifyReceipt({ ...a, verdict: 'no_go' }, opts)).reason, /signature does not match/, 'classical first');
  const sig = Buffer.from(a.receipt.pq_cosignature.signatureBase64Url, 'base64url');
  sig[100] ^= 1;
  const broken = { ...a, receipt: { ...a.receipt, pq_cosignature: { ...a.receipt.pq_cosignature, signatureBase64Url: sig.toString('base64url') } } };
  assert.match((await verifyReceipt(broken, opts)).reason, /PQ_COSIGNATURE_INVALID/);
  const moved = { ...a, receipt: { ...a.receipt, pq_cosignature: b.receipt.pq_cosignature } };
  assert.match((await verifyReceipt(moved, opts)).reason, /PQ_DIGEST_BINDING_MISMATCH/);
  const otherKey = createPqSigner({ PQ_SIGNER_SEED: 'b2'.repeat(32) });
  const { signature: _s, pq_cosignature: _c, ...rest } = a.receipt;
  const foreign = { ...a, receipt: { ...a.receipt, pq_cosignature: otherKey.cosign(sha256(canonicalJson({ verdict: 'go', receipt: rest }))) } };
  assert.match((await verifyReceipt(foreign, opts)).reason, /UNTRUSTED_PQ_SIGNER/);
  assert.equal((await verifyReceipt(foreign, { signers: signer.signers })).valid, true, 'without key pinning a well-formed cosignature by any key verifies');
  const wrongAlg = { ...a, receipt: { ...a.receipt, pq_cosignature: { ...a.receipt.pq_cosignature, algorithm: 'ML-DSA-44' } } };
  assert.match((await verifyReceipt(wrongAlg, opts)).reason, /PQ_COSIGNATURE_INVALID/);
  assert.equal(verifyPqCosignature(null, 'aa').code, 'PQ_COSIGNATURE_INVALID');
});

test('the opt-in: header X-Fizzl-PQ or ?pq=1; pq is not part of the signed request input', async () => {
  assert.equal(wantsPq({ headers: { 'x-fizzl-pq': '1' }, query: {} }), true);
  assert.equal(wantsPq({ headers: {}, query: { pq: 'true' } }), true);
  assert.equal(wantsPq({ headers: {}, query: { pq: '0' } }), false);
  assert.equal(wantsPq({ headers: {}, query: {} }), false);
  const signer = createSigner({ RECEIPT_SIGNER_SECRET: SECRET, PQ_SIGNER_SEED: SEED });
  const app = express();
  app.use(signPaidResponses(signer, [ROUTE]));
  app.get('/api/v1/preflight', (_req, res) => res.json({ verdict: 'go' }));
  const s = app.listen(0);
  const base = `http://127.0.0.1:${s.address().port}/api/v1/preflight?url=${encodeURIComponent(INPUT.url)}`;
  try {
    const plain = await (await fetch(base)).json();
    assert.equal(plain.receipt.pq_cosignature, undefined);
    const viaQuery = await (await fetch(`${base}&pq=1`)).json();
    assert.ok(viaQuery.receipt.pq_cosignature);
    assert.equal(viaQuery.receipt.input_sha256, inputHash(ROUTE, INPUT), 'pq=1 left out of the input');
    const viaHeader = await (await fetch(base, { headers: { 'x-fizzl-pq': '1' } })).json();
    assert.ok(viaHeader.receipt.pq_cosignature);
    assert.equal((await verifyReceipt(viaHeader, { signers: signer.signers, route: ROUTE, input: INPUT, pqKeyIds: [signer.pq.keyId] })).valid, true);
  } finally { s.close(); }
});

test('the fixed vectors are what the code makes and verify (Agent OS can put them in its CI)', async () => {
  assert.deepEqual(JSON.parse(JSON.stringify(await build())), vectors, 'run node scripts/pq-vectors.js after a deliberate change');
  const c = vectors.response.receipt.pq_cosignature;
  assert.equal(vectors.signing_input_utf8, `${DOMAIN_PREFIX}${vectors.payload_digest}`);
  assert.equal(sha256(vectors.classical_message), vectors.payload_digest);
  assert.equal(verifyPqCosignature(c, vectors.payload_digest, { trustedKeyIds: [vectors.key_id] }).valid, true);
  assert.equal(verifyPqCosignature(vectors.negative[0].pq_cosignature, vectors.payload_digest).code, 'PQ_DIGEST_BINDING_MISMATCH');
  const v = await verifyReceipt(vectors.response, { pqKeyIds: [vectors.key_id] });
  assert.equal(v.valid, true);
  assert.equal(v.signer, vectors.expected.classical_signer);
});
