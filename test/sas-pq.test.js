'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FIELDS_V1, FIELDS_V2, serializeFields, recordDigest, pqFieldsFor, verifyPqRecord } = require('../lib/sas-pq');
const { createPqSigner, pqBinding } = require('../lib/pq-cosign');
const { decodeData, FIELDS } = require('../lib/sas-reputation');
const { serialize } = require('../lib/sas-attester');

// A fixed test seed: test vectors only, never a real key.
const signer = createPqSigner({ PQ_SIGNER_SEED: '11'.repeat(32) }, { label: 'fizzl-sas-test' });
const other = createPqSigner({ PQ_SIGNER_SEED: '22'.repeat(32) }, { label: 'fizzl-sas-test' });
const purchase = {
  payment_tx: '5xTestPaymentSignature111111111111111111111111111111111111111111111111111111111111111',
  network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', agent_wallet: 'FPhKw8XEexample1111111111111111111111111An7W',
  seller: 'ichimoku-signal.fizzl.eu', mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', amount: '10000',
  resource: 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', delivered: true, http_status: 200,
  response_sha256: 'ab'.repeat(32), checked_at: 1797600000,
};

test('the v1 field list is the one the reader and the attester use, and v2 only appends the two pq fields', () => {
  assert.deepEqual(FIELDS_V1, FIELDS);
  assert.deepEqual(FIELDS_V2.slice(0, FIELDS_V1.length), FIELDS_V1);
  assert.deepEqual(FIELDS_V2.slice(FIELDS_V1.length).map(([n]) => n), ['pq_key_id', 'pq']);
  assert.ok(serializeFields(purchase, FIELDS_V1).equals(serialize(purchase)), 'the digest covers exactly the bytes a v1 attestation holds');
});

test('a v2 record binds the ML-DSA-65 signature over its own v1 fields; it decodes and verifies', () => {
  const { fields, envelope, digest } = pqFieldsFor(purchase, signer, { deterministic: true, signedAt: '2026-12-18T00:00:00.000Z' });
  assert.equal(digest, recordDigest(purchase));
  assert.equal(fields.pq_key_id, signer.keyId);
  assert.equal(fields.pq, pqBinding(digest, envelope.signatureBase64Url));
  const onChain = decodeData(serializeFields({ ...purchase, ...fields }, FIELDS_V2), FIELDS_V2);
  assert.equal(onChain.pq, fields.pq);
  assert.deepEqual(verifyPqRecord(onChain, envelope, { trustedKeyIds: [signer.keyId] }), { valid: true, algorithm: 'ML-DSA-65', key_id: signer.keyId, digest });
});

test('fail closed: a changed record, another signature, another key, an untrusted key, a v1 record', () => {
  const { fields, envelope } = pqFieldsFor(purchase, signer);
  const record = { ...purchase, ...fields };
  assert.equal(verifyPqRecord({ ...record, amount: '20000' }, envelope).code, 'PQ_DIGEST_BINDING_MISMATCH', 'the signature is over the original amount');
  const second = pqFieldsFor(purchase, signer).envelope; // hedged signing: a valid but different signature
  assert.equal(verifyPqRecord(record, second).code, 'PQ_BINDING_MISMATCH', 'the record commits to the first signature only');
  const byOther = pqFieldsFor(purchase, other);
  assert.equal(verifyPqRecord(record, byOther.envelope).code, 'PQ_KEY_MISMATCH');
  assert.equal(verifyPqRecord({ ...purchase, ...byOther.fields }, byOther.envelope, { trustedKeyIds: [signer.keyId] }).code, 'UNTRUSTED_PQ_SIGNER');
  const forged = { ...envelope, signatureBase64Url: Buffer.from('x'.repeat(3309)).toString('base64url') };
  assert.equal(verifyPqRecord({ ...record, pq: pqBinding(recordDigest(purchase), forged.signatureBase64Url) }, forged).code, 'PQ_COSIGNATURE_INVALID');
  assert.equal(verifyPqRecord(purchase, envelope).code, 'PQ_FIELDS_MISSING');
});

test('the reader decodes a v2 account and counts post-quantum bound records per seller', () => {
  const { decodeAttestation, aggregate, FIELDS: V1 } = require('../lib/sas-reputation');
  const { FIELDS_V2: V2 } = require('../lib/sas-pq');
  const { getAddressEncoder } = require('@solana/kit');
  const enc = getAddressEncoder();
  const k = (a) => Buffer.from(enc.encode(a));
  const A = '11111111111111111111111111111111';
  const account = (record, fields) => {
    const data = serializeFields(record, fields);
    const len = Buffer.alloc(4); len.writeUInt32LE(data.length);
    return Buffer.concat([Buffer.from([2]), k(A), k(A), k(A), len, data, k(A), Buffer.alloc(8), k(A)]).toString('base64');
  };
  const { fields } = pqFieldsFor(purchase, signer);
  const v2 = decodeAttestation('PQ1', account({ ...purchase, ...fields }, V2), V2);
  assert.equal(v2.pq, fields.pq);
  assert.equal(decodeAttestation('PQ1', account({ ...purchase, ...fields }, V2), V1), null, 'a v2 account does not pass as v1');
  const v1 = decodeAttestation('V1', account(purchase, V1));
  const [row] = aggregate([v1, v2]);
  assert.equal(row.purchases, 2);
  assert.equal(row.pq_bound, 1);
  assert.equal(row.latest.filter((x) => x.pq).length, 1);
});
