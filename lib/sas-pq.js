'use strict';

// Post-quantum binding for Fizzl's x402-purchase attestations on the Solana Attestation Service (SAS).
//
// A SAS attestation is written by an Ed25519 key, like everything on Solana. A large quantum computer could forge
// Ed25519, and then nobody could tell a real purchase record from a forged one. Schema "x402-purchase" v2 therefore
// adds two fields to the v1 record:
//   pq_key_id  SHA-256 (hex) of the ML-DSA-65 public key that signed the record (as /.well-known/fizzl-pq-keys.json
//              publishes it)
//   pq         SHA-256 (hex) of the record digest (32 bytes) followed by the ML-DSA-65 signature bytes: the same
//              binding as the daily Concordium anchor lines (lib/pq-cosign.js pqBinding)
// The record digest is SHA-256 of the v1 fields in their borsh layout (the bytes a v1 attestation holds). The
// ML-DSA-65 envelope itself (3,309-byte signature, public key) is too large to keep on chain cheaply, so it is
// published next to the attestation; the attestation commits to exactly that signature. A verifier recomputes the
// digest from the on-chain fields, checks the ML-DSA-65 signature over it (FIPS 204, no Ed25519 involved), and checks
// that the on-chain pq field equals the binding of that signature: then the record holds even if Ed25519 falls.
const crypto = require('node:crypto');
const { pqBinding, verifyPqCosignature } = require('./pq-cosign');

// The v1 fields in order ([name, type]); the same list as lib/sas-reputation.js and scripts/metaplex-devnet/sas.mjs.
const FIELDS_V1 = [
  ['payment_tx', 'string'], ['network', 'string'], ['agent_wallet', 'string'], ['seller', 'string'], ['mint', 'string'],
  ['amount', 'u64'], ['resource', 'string'], ['delivered', 'bool'], ['http_status', 'u16'], ['response_sha256', 'string'],
  ['checked_at', 'i64'],
];
const PQ_FIELDS = [['pq_key_id', 'string'], ['pq', 'string']];
const FIELDS_V2 = [...FIELDS_V1, ...PQ_FIELDS];

// Borsh in field order: string = u32 length + UTF-8, u64/i64 little endian, u16, bool as one byte.
function serializeFields(record, fields) {
  const parts = [];
  for (const [name, type] of fields) {
    const v = record[name];
    if (type === 'string') {
      const b = Buffer.from(String(v ?? ''), 'utf8');
      const len = Buffer.alloc(4); len.writeUInt32LE(b.length); parts.push(len, b);
    } else if (type === 'u64') { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); parts.push(b); }
    else if (type === 'i64') { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); parts.push(b); }
    else if (type === 'u16') { const b = Buffer.alloc(2); b.writeUInt16LE(Number(v)); parts.push(b); }
    else if (type === 'bool') parts.push(Buffer.from([v ? 1 : 0]));
    else throw new Error(`unknown field type ${type}`);
  }
  return Buffer.concat(parts);
}

// SHA-256 (hex) of a purchase's v1 fields: what the ML-DSA-65 signature covers.
const recordDigest = (record) => crypto.createHash('sha256').update(serializeFields(record, FIELDS_V1)).digest('hex');

// The two v2 fields for a purchase, and the envelope to publish next to the attestation.
function pqFieldsFor(record, signer, opts = {}) {
  const digest = recordDigest(record);
  const envelope = signer.cosign(digest, opts);
  return { fields: { pq_key_id: signer.keyId, pq: pqBinding(digest, envelope.signatureBase64Url) }, envelope, digest };
}

// Does a v2 record (as decoded from the chain) hold with this envelope? Fail closed: the ML-DSA-65 signature must
// verify over the digest of the record's own v1 fields, by the key the record names, and the record's pq field must be
// the binding of exactly that signature. trustedKeyIds is required: the key ids (SHA-256 of the ML-DSA-65 public key)
// the verifier trusts, as the issuer publishes them; anyone can make a key and sign a forged record with it, so a
// valid signature by an unlisted key proves nothing. nonceFor: give it (lib/sas-reputation.js nonceFor) when the
// record comes from the chain; the record's nonce must then be the one its payment gets, so a copy of a valid record
// under another nonce does not pass as a second purchase.
function verifyPqRecord(record, envelope, { trustedKeyIds, nonceFor = null } = {}) {
  const fail = (code, reason) => ({ valid: false, code, reason });
  if (!Array.isArray(trustedKeyIds) || !trustedKeyIds.length) return fail('PQ_NO_TRUSTED_KEYS', 'no trusted PQ key ids given: a signature alone proves nothing');
  if (!record || typeof record.pq !== 'string' || typeof record.pq_key_id !== 'string') return fail('PQ_FIELDS_MISSING', 'not an x402-purchase v2 record');
  if (nonceFor && record.nonce !== nonceFor(record.payment_tx)) return fail('PQ_NONCE_MISMATCH', 'the record is not at its payment\'s nonce (a copy)');
  const digest = recordDigest(record);
  const v = verifyPqCosignature(envelope, digest, { trustedKeyIds });
  if (!v.valid) return v;
  if (record.pq_key_id.toLowerCase() !== v.key_id) return { ...fail('PQ_KEY_MISMATCH', 'the record names another PQ key than the one that signed'), key_id: v.key_id };
  if (record.pq.toLowerCase() !== pqBinding(digest, envelope.signatureBase64Url)) return { ...fail('PQ_BINDING_MISMATCH', 'the record commits to another signature'), key_id: v.key_id };
  return { valid: true, algorithm: v.algorithm, key_id: v.key_id, digest };
}

module.exports = { FIELDS_V1, FIELDS_V2, PQ_FIELDS, serializeFields, recordDigest, pqFieldsFor, verifyPqRecord };
