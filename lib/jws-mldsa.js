// ML-DSA-65 JWS (RFC 9964, "AKP" keys) for x402 Offer and Receipt receipts, as x402-foundation/x402#4599 proposes
// (specs/extensions/extension-offer-and-receipt.md §3.3.1, v0.7): pure ML-DSA-65 (FIPS 204) with an empty context over
// the JWS Signing Input (ASCII "<b64url header>.<b64url payload>"), the 3309-byte signature base64url-encoded; the
// payload is JCS (RFC 8785) JSON. The key's JWK: { kty: "AKP", alg: "ML-DSA-65", pub } (1952-byte public key).
//
// Key: derived from PQ_SIGNER_SEED (the same secret as the PQ cosignatures, lib/pq-cosign.js) with its own label, so it
// is a different key from the cosigning one. Signing is hedged (random) as FIPS 204 recommends; `deterministic` exists
// for the spec's Appendix A test vector only.
const { createHash } = require('node:crypto');
const { ml_dsa65 } = require('@noble/post-quantum/ml-dsa.js');

const ALG = 'ML-DSA-65';
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');

// RFC 8785 for the JSON our receipts and offers hold (objects, arrays, strings, finite numbers, booleans, null):
// object keys sorted by UTF-16 code units, no whitespace; ES number formatting is JSON.stringify's.
function jcs(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('JCS: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(value[k])}`).join(',')}}`;
}

// The key pair from a 32-byte seed (FIPS 204 ML-DSA.KeyGen_internal, what @noble's keygen(seed) does).
function keyPairFromSeed(seed) {
  const { publicKey, secretKey } = ml_dsa65.keygen(new Uint8Array(seed));
  return { publicKey, secretKey, jwk: { kty: 'AKP', alg: ALG, pub: b64u(publicKey) } };
}

function signJws(payload, { secretKey, kid, deterministic = false }) {
  const header = b64u(Buffer.from(jcs({ alg: ALG, kid }), 'utf8'));
  const body = b64u(Buffer.from(jcs(payload), 'utf8'));
  const input = Buffer.from(`${header}.${body}`, 'ascii');
  const sig = ml_dsa65.sign(new Uint8Array(input), secretKey, deterministic ? { extraEntropy: false } : {});
  return `${header}.${body}.${b64u(sig)}`;
}

// Fail closed: { valid: true, header, payload } only when the header's alg is ML-DSA-65, the key's alg is the same (the
// spec's MUST), kid matches when `kid` is given, and the signature verifies over the signing input.
function verifyJws(compact, jwk, { kid = null } = {}) {
  const fail = (reason) => ({ valid: false, reason });
  const parts = String(compact || '').split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return fail('not a JWS compact serialization');
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { return fail('header or payload is not JSON'); }
  if (header.alg !== ALG) return fail(`alg ${String(header.alg)}, expected ${ALG}`);
  if (!jwk || jwk.kty !== 'AKP' || jwk.alg !== ALG || typeof jwk.pub !== 'string') return fail('the key is not an ML-DSA-65 AKP key');
  if (kid && header.kid !== kid) return fail(`kid ${String(header.kid)}, expected ${kid}`);
  const pub = Buffer.from(jwk.pub, 'base64url');
  const sig = Buffer.from(parts[2], 'base64url');
  if (pub.length !== 1952 || sig.length !== 3309) return fail('wrong key or signature length');
  let ok = false;
  try { ok = ml_dsa65.verify(new Uint8Array(sig), new Uint8Array(Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii')), new Uint8Array(pub)); } catch { ok = false; }
  return ok ? { valid: true, header, payload } : fail('the signature does not verify');
}

// The receipt signer for one service: null without PQ_SIGNER_SEED (64 hex).
function createJwsSigner(env = process.env, { label = 'x402-doctor' } = {}) {
  const seedHex = String(env.PQ_SIGNER_SEED || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(seedHex)) return null;
  const seed = createHash('sha256').update(`${label} receipt jws ml-dsa-65 v1:`).update(Buffer.from(seedHex, 'hex')).digest();
  const { secretKey, jwk } = keyPairFromSeed(seed);
  return { alg: ALG, jwk, sign: (payload, { kid }) => signJws(payload, { secretKey, kid }) };
}

module.exports = { ALG, jcs, keyPairFromSeed, signJws, verifyJws, createJwsSigner };
