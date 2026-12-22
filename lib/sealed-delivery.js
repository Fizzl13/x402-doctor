// Sealed delivery (x402 extension "sealed-delivery", v1): the paid answer encrypted to a key only the buyer holds,
// with a post-quantum KEM. Spec: docs/sealed-delivery.md.
//
// Why: TLS protects the answer on the wire, but it ends at every proxy, CDN, gateway and log on the way, and a TLS
// session recorded today with a classical key exchange can be decrypted later by whoever gets a quantum computer
// ("harvest now, decrypt later"). The buyer sends a fresh X-Wing public key (ML-KEM-768 + X25519, the CFRG draft
// draft-connolly-cfrg-xwing-kem) in the X-Sealed-Delivery request header; the seller encapsulates to it and encrypts
// the paid answer with AES-256-GCM under a key from HKDF-SHA256. Only the holder of the matching secret key can read
// the answer, as long as either ML-KEM-768 or X25519 holds.
//
// What it does not do: say who sealed it. The public key is in the request, so anyone could seal something to it.
// Who answered is what the receipt inside the answer says (lib/receipt.js; ?pq=1 adds the ML-DSA-65 cosignature):
// open first, then verify the receipt. Someone on the way who changes the request could also put a key of their own in
// it, read the answer and seal it again to the buyer's: so the signed answer names the key it was sealed to
// (sealed_to). Another key than the buyer's there means the answer was read on the way.
// Errors (4xx/5xx) and the 402 are not sealed: they carry no paid content.
//
// X-Wing comes from @noble/post-quantum (ml_kem768_x25519); its keygen, encapsulate and decapsulate match the three
// test vectors of the draft byte for byte (checked 18 Dec 2026).

const { createHash, createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } = require('node:crypto');
const { ml_kem768_x25519: xwing } = require('@noble/post-quantum/hybrid.js');

const EXTENSION = 'sealed-delivery';
const VERSION = 1;
const LABEL = 'x402-sealed-delivery:v1';
const HEADER = 'X-Sealed-Delivery';
const MEDIA_TYPE = 'application/x402-sealed+json';
const KEM = 'X-Wing';
const AEAD = 'AES-256-GCM';
const KDF = 'HKDF-SHA256';
const PUBLIC_KEY_BYTES = 1216;
const ENC_BYTES = 1120;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SPEC = 'https://github.com/Fizzl13/x402-doctor/blob/master/docs/sealed-delivery.md';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const B64U = /^[A-Za-z0-9_-]+$/;

function fromB64u(value, bytes, what) {
  const s = String(value || '');
  if (!B64U.test(s)) throw new Error(`${what} is not base64url`);
  const out = Buffer.from(s, 'base64url');
  if (bytes !== undefined && out.length !== bytes) throw new Error(`${what} must be ${bytes} bytes, got ${out.length}`);
  if (out.toString('base64url') !== s) throw new Error(`${what} is not canonical base64url (no padding)`);
  return out;
}

// The buyer's public key from the request header: 1216 bytes (ML-KEM-768 1184 + X25519 32), base64url, no padding. Not
// every 1216 bytes are a key: ML-KEM numbers above its modulus and an X25519 point of low order make the encapsulation
// fail, so they are refused here, before anyone pays. Checked apart from the encapsulation (~7 ms), because anyone can
// send a key without paying: FIPS 203's modulus check, and one X25519 with a key of our own (native, ~0.1 ms).
const ML_KEM_Q = 3329;
const ML_KEM_KEY_BYTES = 1184;
const ML_KEM_NUMBERS_BYTES = 1152; // 768 numbers of 12 bits; the 32 bytes after them are a seed
const probe = generateKeyPairSync('x25519').privateKey;
function isXWingKey(pk) {
  for (let i = 0; i < ML_KEM_NUMBERS_BYTES; i += 3) {
    if ((pk[i] | ((pk[i + 1] & 15) << 8)) >= ML_KEM_Q || ((pk[i + 1] >> 4) | (pk[i + 2] << 4)) >= ML_KEM_Q) return false;
  }
  try {
    diffieHellman({ privateKey: probe, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64u(pk.subarray(ML_KEM_KEY_BYTES)) }, format: 'jwk' }) });
    return true;
  } catch { return false; }
}
function parsePublicKey(value) {
  const pk = fromB64u(value, PUBLIC_KEY_BYTES, `${HEADER} public key`);
  if (!isXWingKey(pk)) throw new Error(`${HEADER} public key has the right length but is not an X-Wing key`);
  return pk;
}

// What the AEAD binds the answer to, as both sides know it: the method, the request target as sent (path and
// query, not the host: a service can sit behind several names) and the SHA-256 of the x402 payment header as sent
// (PAYMENT-SIGNATURE, else X-PAYMENT; "-" when the call was paid another way). A sealed answer moved to another
// request or another payment does not open.
// paymentSha256 instead of paymentHeader: from a service in between that paid the seller itself (Fizzl Pay) and says
// which payment header the seller saw.
const paymentHash = (paymentHeader) => (paymentHeader ? sha256(Buffer.from(String(paymentHeader), 'utf8')) : '-');
function aadOf({ method, target, paymentHeader, paymentSha256 }) {
  const pay = paymentSha256 ?? paymentHash(paymentHeader);
  return Buffer.from(`${LABEL}\n${String(method).toUpperCase()}\n${String(target)}\n${pay}`, 'utf8');
}

// The request target of a URL as fetch sends it: path and query, also a query that is only "?" (Node 24 sends it, Node
// 22 leaves it out).
function requestTarget(url) {
  const u = new URL(url);
  u.hash = '';
  return `${u.pathname}${u.search || (u.href.endsWith('?') ? '?' : '')}`;
}

const keyOf = (sharedSecret) => Buffer.from(hkdfSync('sha256', Buffer.from(sharedSecret), Buffer.alloc(0), Buffer.from(`${LABEL} ${AEAD}`, 'utf8'), 32));

// Seals plaintext bytes to a public key. `rand` (tests and vectors only) fixes the encapsulation seed and nonce.
function seal(plaintext, publicKey, { aad, contentType = 'application/json', rand = {} } = {}) {
  const pk = Buffer.isBuffer(publicKey) || publicKey instanceof Uint8Array ? Buffer.from(publicKey) : fromB64u(publicKey, PUBLIC_KEY_BYTES, 'public key');
  if (pk.length !== PUBLIC_KEY_BYTES) throw new Error(`public key must be ${PUBLIC_KEY_BYTES} bytes`);
  const { cipherText, sharedSecret } = rand.eseed ? xwing.encapsulate(pk, Uint8Array.from(rand.eseed)) : xwing.encapsulate(pk);
  const nonce = rand.nonce ? Buffer.from(rand.nonce) : randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyOf(sharedSecret), nonce);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final(), cipher.getAuthTag()]);
  return { v: VERSION, kem: KEM, aead: AEAD, kdf: KDF, type: contentType, enc: b64u(cipherText), nonce: b64u(nonce), ct: b64u(ct) };
}

// Opens a sealed envelope ({ sealed: {...} } or the inner object) with the buyer's secret key. Throws on anything
// that does not open: wrong key, wrong request, changed bytes, unknown version or algorithms.
function open(envelope, secretKey, { aad } = {}) {
  const s = envelope && envelope.sealed ? envelope.sealed : envelope;
  if (!s || s.v !== VERSION || s.kem !== KEM || s.aead !== AEAD || s.kdf !== KDF) throw new Error('not a sealed-delivery v1 envelope (X-Wing, AES-256-GCM, HKDF-SHA256)');
  const enc = fromB64u(s.enc, ENC_BYTES, 'enc');
  const nonce = fromB64u(s.nonce, NONCE_BYTES, 'nonce');
  const ct = fromB64u(s.ct, undefined, 'ct');
  if (ct.length < TAG_BYTES) throw new Error('ct is shorter than the tag');
  const decipher = createDecipheriv('aes-256-gcm', keyOf(xwing.decapsulate(enc, Uint8Array.from(secretKey))), nonce);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(ct.subarray(ct.length - TAG_BYTES));
  return Buffer.concat([decipher.update(ct.subarray(0, ct.length - TAG_BYTES)), decipher.final()]);
}

// A buyer's key pair: secretKey is the 32-byte X-Wing seed. One per purchase; never reuse it across sellers.
function keyPair(seed) {
  const { publicKey, secretKey } = seed ? xwing.keygen(Uint8Array.from(seed)) : xwing.keygen();
  return { publicKey: Buffer.from(publicKey), secretKey: Buffer.from(secretKey), header: b64u(publicKey) };
}

// What a route declares in its 402 (extensions["sealed-delivery"]). Kept small (~0.4 kB base64): the 402 also
// travels in a header, ~11.7 kB with 14 options on 18 Dec 2026, and many clients stop at 16 kB of headers.
function declare() {
  return {
    [EXTENSION]: {
      info: { version: VERSION, kem: KEM, aead: AEAD, kdf: KDF, header: HEADER, spec: SPEC },
      schema: { type: 'object' },
    },
  };
}

// Whether a 402 says the seller seals answers in the way this file opens them.
function declares(challenge) {
  const info = challenge?.extensions?.[EXTENSION]?.info;
  return Boolean(info) && info.version === VERSION && info.kem === KEM && info.aead === AEAD && info.kdf === KDF && String(info.header ?? '').toLowerCase() === HEADER.toLowerCase();
}

// A sealed envelope by its shape ({ sealed: {...} }), without opening it: what a service in between can check. Nothing
// may stand next to the sealed part: that would be in the clear.
const ENVELOPE = ['aead', 'ct', 'enc', 'kdf', 'kem', 'nonce', 'type', 'v'];
function isSealed(body) {
  const s = body?.sealed;
  try {
    return Boolean(s) && Object.keys(body).length === 1 && Object.keys(s).sort().join() === ENVELOPE.join() && typeof s.type === 'string' && s.type.length <= 200 && s.v === VERSION && s.kem === KEM && s.aead === AEAD && s.kdf === KDF
      && fromB64u(s.enc, ENC_BYTES, 'enc').length === ENC_BYTES && fromB64u(s.nonce, NONCE_BYTES, 'nonce').length === NONCE_BYTES && fromB64u(s.ct, undefined, 'ct').length >= TAG_BYTES;
  } catch { return false; }
}

const isAnswer = (res, body) => res.statusCode >= 200 && res.statusCode < 300 && Boolean(body) && typeof body === 'object';
const enabled = (env) => String(env.SEALED_DELIVERY || '').toLowerCase() !== 'off';
const paymentHeaderOf = (req) => req.get('payment-signature') || req.get('x-payment') || null;
const routeOf = (req) => `${req.method} ${req.baseUrl}${req.path}`;

// Before any payment: a malformed key, or one sent while sealing is off, is a 400, so nobody pays for an answer they
// could not open (or would get unsealed). A good key is kept for sealPaidResponses.
function checkKey(paidRoutes, { on = true } = {}) {
  const paid = new Set(paidRoutes);
  return (req, res, next) => {
    const value = req.get(HEADER);
    if (value === undefined || !paid.has(routeOf(req))) return next();
    if (!on) return res.status(400).json({ error: 'sealed_delivery_off', message: `This service does not seal answers right now; send the request without ${HEADER}.` });
    try {
      res.locals.sealedKey = parsePublicKey(value.trim());
    } catch (err) {
      return res.status(400).json({ error: 'invalid_sealed_delivery_key', message: `${err.message}. Expected a fresh X-Wing public key (${PUBLIC_KEY_BYTES} bytes), base64url without padding.`, spec: SPEC });
    }
    next();
  };
}

// After the paywall and before the receipt signer, so the signed answer (receipt included) is what gets sealed:
// the signer's res.json calls this one. Every 2xx JSON object (what is paid for); if sealing fails the answer is a 500 and x402 does
// not settle (it settles below 400 only), so nobody pays for an answer they cannot read.
function sealPaidResponses(paidRoutes) {
  const paid = new Set(paidRoutes);
  return (req, res, next) => {
    if (!res.locals.sealedKey || !paid.has(routeOf(req))) return next();
    res.vary(HEADER);
    const json = res.json.bind(res);
    res.json = (body) => {
      if (!isAnswer(res, body)) return json(body);
      let sealed;
      try {
        sealed = seal(Buffer.from(JSON.stringify(body), 'utf8'), res.locals.sealedKey, { aad: aadOf({ method: req.method, target: req.originalUrl, paymentHeader: paymentHeaderOf(req) }) });
      } catch (err) {
        console.warn(`sealed delivery failed on ${routeOf(req)}: ${err.message}`);
        res.status(500);
        return json({ error: 'sealing_failed', message: 'The answer could not be sealed to your key.' });
      }
      res.set('Content-Type', MEDIA_TYPE);
      res.set('Cache-Control', 'no-store');
      return json({ sealed });
    };
    next();
  };
}

// Mounted after the receipt signer: the answer names the key it is about to be sealed to, and the signer signs that too.
function nameKey(paidRoutes) {
  const paid = new Set(paidRoutes);
  return (req, res, next) => {
    if (!res.locals.sealedKey || !paid.has(routeOf(req))) return next();
    const json = res.json.bind(res);
    res.json = (body) => json(isAnswer(res, body) && !Array.isArray(body) ? { ...body, sealed_to: sha256(res.locals.sealedKey) } : body);
    next();
  };
}

// For buyers: make a key, send its header, open the answer. `target` is the path and query exactly as requested
// (requestTarget(url)). `redirected`: the call was redirected, which can turn it into a GET (a POST by a
// 302 or 303, any method by a 303).
// An answer that says it was sealed to another key throws: verify the receipt for who says so (it signs sealed_to).
function createSealedRequest(seed) {
  const keys = keyPair(seed);
  return {
    headers: { [HEADER]: keys.header },
    sealedTo: sha256(keys.publicKey),
    open: (body, { method = 'GET', target, paymentHeader = null, paymentSha256, redirected = false }) => {
      const as = (m) => open(body, keys.secretKey, { aad: aadOf({ method: m, target, paymentHeader, paymentSha256 }) });
      let bytes;
      try { bytes = as(method); } catch (err) {
        if (!redirected || String(method).toUpperCase() === 'GET') throw err;
        bytes = as('GET');
      }
      const answer = JSON.parse(bytes.toString('utf8'));
      if (answer?.sealed_to !== undefined && answer.sealed_to !== sha256(keys.publicKey)) throw new Error('the seller sealed this answer to another key: it was read on the way');
      return answer;
    },
  };
}

module.exports = { EXTENSION, VERSION, LABEL, HEADER, MEDIA_TYPE, KEM, AEAD, KDF, PUBLIC_KEY_BYTES, ENC_BYTES, SPEC, parsePublicKey, requestTarget, paymentHash, aadOf, seal, open, isSealed, keyPair, declare, declares, enabled, checkKey, sealPaidResponses, nameKey, createSealedRequest };
