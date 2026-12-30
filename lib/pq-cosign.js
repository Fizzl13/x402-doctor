// Post-quantum cosignatures on receipts (Frits, 17 Dec 2026: "Begin nu maar"; plan in fizzl-brain
// drafts/pq-attestations-plan.md). A receipt keeps its EIP-191 signature (secp256k1). On request (header
// `X-Fizzl-PQ: 1` or `?pq=1`) it also gets `receipt.pq_cosignature`: an ML-DSA-65 (NIST FIPS 204) signature over the
// same bytes, in Agent OS pq-hybrid-v1 form, so a verifier can still prove which verdict Fizzl gave after elliptic-curve
// keys can be broken ("harvest now, forge later").
//
// What is signed: payload_digest = SHA-256 of the exact message the EIP-191 signature covers (canonical JSON of the
// body with the receipt minus its signature and pq_cosignature). The ML-DSA signature is over the UTF-8 string
// "agent-os-pq-attestation-v1:<payload_digest>" (Agent OS computePqArtifactSigningBytes, attestation-artifact
// domain), so Agent OS verifyPqArtifactCosignature(payload_digest, "agent-os-pq-attestation-v1:", envelope) checks it.
//
// Key: PQ_SIGNER_SEED (64 hex = 32 bytes, a Render secret Frits sets). The ML-DSA-65 key pair is
// keygen(SHA-256("<label> pq signer v1:" + seed)), so one seed never gives two services the same key. Without the seed
// nothing changes: no cosignature, and the key file says so. The public key is published at
// /.well-known/fizzl-pq-keys.json and /.well-known/jwks.json (kty "ML-DSA"); key_id = SHA-256 of the public key.
const { createHash } = require('node:crypto');
const { ml_dsa65 } = require('@noble/post-quantum/ml-dsa.js');

const DOMAIN_PREFIX = 'agent-os-pq-attestation-v1:';
const ALGORITHM = 'ML-DSA-65';
const NIST_FIPS = 'FIPS-204';
const FORMAT = 'agent-os pq-hybrid-v1 (attestation artifact)';

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const signingBytes = (digest) => Buffer.from(`${DOMAIN_PREFIX}${String(digest).trim().toLowerCase()}`, 'utf8');
const keyId = (publicKeyB64u) => sha256Hex(Buffer.from(publicKeyB64u, 'base64url'));

// The opt-in: a header or ?pq=1 (also "true"); MCP passes { pq: true }.
function wantsPq(req) {
  const h = String((req && req.headers && req.headers['x-fizzl-pq']) || '').trim().toLowerCase();
  const q = req && req.query && req.query.pq !== undefined ? String(req.query.pq).trim().toLowerCase() : '';
  return h === '1' || h === 'true' || q === '1' || q === 'true';
}

function createPqSigner(env = process.env, { label = 'x402-doctor', seedName = 'PQ_SIGNER_SEED' } = {}) {
  const seedHex = String(env[seedName] || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(seedHex)) {
    if (seedHex) console.warn(`${seedName} ignored: it must be 64 hex characters (32 bytes)`);
    return null;
  }
  const seed = createHash('sha256').update(`${label} pq signer v1:`).update(Buffer.from(seedHex, 'hex')).digest();
  const { publicKey, secretKey } = ml_dsa65.keygen(new Uint8Array(seed));
  const publicKeyBase64Url = b64u(publicKey);
  const kid = keyId(publicKeyBase64Url);
  return {
    algorithm: ALGORITHM,
    publicKeyBase64Url,
    keyId: kid,
    // The envelope for a payload digest (64 hex). Signing is hedged (random) as FIPS 204 recommends; `deterministic`
    // is for test vectors only.
    cosign(payloadDigest, { signedAt = new Date().toISOString(), deterministic = false } = {}) {
      const digest = String(payloadDigest).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('payload digest must be 64 hex characters');
      const sig = ml_dsa65.sign(signingBytes(digest), secretKey, deterministic ? { extraEntropy: false } : {});
      return { algorithm: ALGORITHM, nistFips: NIST_FIPS, domainPrefix: DOMAIN_PREFIX, classicalPayloadDigest: digest, publicKeyBase64Url, signatureBase64Url: b64u(sig), signedAt };
    },
    // /.well-known/fizzl-pq-keys.json and the JWKS entry.
    keyFile(service) {
      return { service, format: FORMAT, keys: [{ kid, algorithm: ALGORITHM, nistFips: NIST_FIPS, domainPrefix: DOMAIN_PREFIX, publicKeyBase64Url, status: 'current' }] };
    },
    jwk() {
      return { kty: 'ML-DSA', alg: ALGORITHM, use: 'sig', kid, pub: publicKeyBase64Url };
    },
  };
}

// Fail-closed check of an envelope against the digest it must bind (the same rules as Agent OS
// verifyPqArtifactCosignature). trustedKeyIds: when given, the key must be one of them (SHA-256 hex of the public key).
function verifyPqCosignature(envelope, payloadDigest, { trustedKeyIds = null } = {}) {
  const fail = (code, reason) => ({ valid: false, code, reason });
  if (!envelope || typeof envelope !== 'object') return fail('PQ_COSIGNATURE_INVALID', 'no pq_cosignature');
  if (envelope.domainPrefix !== DOMAIN_PREFIX) return fail('PQ_COSIGNATURE_INVALID', `unexpected domainPrefix ${String(envelope.domainPrefix)}`);
  const digest = String(payloadDigest || '').trim().toLowerCase();
  if (String(envelope.classicalPayloadDigest || '').trim().toLowerCase() !== digest) return fail('PQ_DIGEST_BINDING_MISMATCH', 'the cosignature is for another payload digest');
  if (envelope.algorithm !== ALGORITHM || envelope.nistFips !== NIST_FIPS) return fail('PQ_COSIGNATURE_INVALID', `unsupported algorithm ${String(envelope.algorithm)} / ${String(envelope.nistFips)}`);
  if (typeof envelope.publicKeyBase64Url !== 'string' || !/^[A-Za-z0-9_-]+$/.test(envelope.publicKeyBase64Url)) return fail('PQ_COSIGNATURE_INVALID', 'publicKeyBase64Url is not base64url');
  if (typeof envelope.signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]+$/.test(envelope.signatureBase64Url)) return fail('PQ_COSIGNATURE_INVALID', 'signatureBase64Url is not base64url');
  const kid = keyId(envelope.publicKeyBase64Url);
  if (trustedKeyIds && trustedKeyIds.length && !trustedKeyIds.map((k) => String(k).toLowerCase()).includes(kid)) return { ...fail('UNTRUSTED_PQ_SIGNER', 'signed by a key that is not a published Fizzl PQ key'), key_id: kid };
  let ok = false;
  try {
    ok = ml_dsa65.verify(new Uint8Array(Buffer.from(envelope.signatureBase64Url, 'base64url')), signingBytes(digest), new Uint8Array(Buffer.from(envelope.publicKeyBase64Url, 'base64url')));
  } catch { ok = false; }
  if (!ok) return { ...fail('PQ_COSIGNATURE_INVALID', 'the ML-DSA-65 signature does not verify'), key_id: kid };
  return { valid: true, algorithm: ALGORITHM, key_id: kid };
}

// PQ step 2b (18 Dec 2026): the daily anchor line on Concordium (FZTI 4, FZDL 2) carries "pq": the SHA-256 of the
// day's root (32 raw bytes) followed by the ML-DSA-65 signature bytes, so the on-chain entry itself commits to the
// post-quantum signature kept next to it (anchors/<day>.json, /api/v1/anchor-pq).
function pqBinding(rootHex, signatureB64u) {
  if (!/^[0-9a-f]{64}$/.test(String(rootHex)) || typeof signatureB64u !== 'string' || !/^[A-Za-z0-9_-]+$/.test(signatureB64u)) return null;
  return sha256Hex(Buffer.concat([Buffer.from(rootHex, 'hex'), Buffer.from(signatureB64u, 'base64url')]));
}

module.exports = { pqBinding, DOMAIN_PREFIX, ALGORITHM, NIST_FIPS, FORMAT, createPqSigner, verifyPqCosignature, wantsPq, keyId, signingBytes, sha256Hex };
