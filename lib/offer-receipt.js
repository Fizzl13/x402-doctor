// x402 Offer and Receipt extension (x402-foundation/x402 specs/extensions/extension-offer-and-receipt.md, v0.6):
// after a settled payment the PAYMENT-RESPONSE carries extensions["offer-receipt"].info.receipt, a receipt in the
// standard shape (EIP-712, domain "x402 receipt" v1 chainId 1: version, network, resourceUrl, payer, issuedAt,
// transaction) that any x402 client can verify with @x402/extensions/offer-receipt, signed by the same key that
// signs our own receipts (lib/receipt.js, RECEIPT_SIGNER_SECRET). It sits next to Fizzl's own receipt in the body,
// which signs the whole answer; the standard receipt has no field for what was delivered.
//
// Receipts only, no signed offers: an offer per accepts entry would add ~0.5 kB each to a 402 header that is
// already ~14.6 kB with 14 options (18 Dec 2026). The signer is published as did:web (GET /.well-known/did.json),
// one of the spec's signer-authorization routes (§4.5.1), next to the certificate by the payout wallet in
// /.well-known/x402-doctor-signer.json. OFFER_RECEIPT=off turns it off.
//
// Post-quantum receipts (x402-foundation/x402#4599, spec v0.7 §3.3.1): a client that asks for them (header
// X-Fizzl-PQ: 1 or ?pq=1, the same opt-in as our own PQ cosignatures) gets the receipt as format "jws" signed with
// ML-DSA-65 (RFC 9964) instead of EIP-712, when PQ_SIGNER_SEED is set (lib/jws-mldsa.js). Its key is in did.json as an
// AKP JWK (#receipt-signer-pq). Same payload fields; JCS-encoded.

const { OFFER_RECEIPT, createReceiptEIP712 } = require('@x402/extensions/offer-receipt');
const { ALG: PQ_ALG } = require('./jws-mldsa');
const { onHostingAddress } = require('./public-host');

const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

// The paid resource without its query: a receipt travels (reviews, disputes), and the query says what was checked.
function resourceUrlOf(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

const hostOf = (publicUrl) => new URL(publicUrl).host;
const didWeb = (publicUrl) => `did:web:${hostOf(publicUrl).replace(/:/g, '%3A')}`;

// What a route declares (copied into its 402 as extensions["offer-receipt"]): receipts come after payment, here is
// where the signer is published. No `offers`: clients that look for signed offers find none.
// pq: also say how to get the ML-DSA-65 JWS receipt (an extra field the spec leaves room for; clients that don't know it
// keep the EIP-712 one).
function declareReceipts(publicUrl, { pq = false } = {}) {
  const receipt = { format: 'eip712', signer: `${didWeb(publicUrl)}#receipt-signer` };
  if (pq) receipt.alternatives = [{ format: 'jws', alg: PQ_ALG, signer: `${didWeb(publicUrl)}#receipt-signer-pq`, request: 'header X-Fizzl-PQ: 1 or ?pq=1' }];
  return { [OFFER_RECEIPT]: { info: { receipt } } };
}
const pqOn = (env) => /^[0-9a-f]{64}$/i.test(String((env && env.PQ_SIGNER_SEED) || '').trim());

// The request asked for post-quantum: X-Fizzl-PQ: 1|true or ?pq=1|true (lib/pq-cosign.js wantsPq, on the adapter).
function asksPq(adapter, raw) {
  const h = adapter && typeof adapter.getHeader === 'function' ? String(adapter.getHeader('x-fizzl-pq') || '').trim().toLowerCase() : '';
  let q = '';
  try { q = String(new URL(String(raw)).searchParams.get('pq') || '').trim().toLowerCase(); } catch { q = ''; }
  return h === '1' || h === 'true' || q === '1' || q === 'true';
}

const enabled = (env, signer) => Boolean(signer && typeof signer.signTypedData === 'function' && String(env.OFFER_RECEIPT || '').toLowerCase() !== 'off');

// The resource-server extension: only enrichSettlementResponse. The transaction is included (the spec's MAY):
// our receipts already name the payment, and with it a verifier can look the amount up on chain.
function createReceiptExtension(signer, { publicUrl } = {}) {
  return {
    key: OFFER_RECEIPT,
    enrichSettlementResponse: async (_declaration, context) => {
      const result = context && context.result;
      if (!result || !result.success || !result.payer || !result.network || !CAIP2.test(String(result.network))) return undefined;
      const adapter = context.transportContext && context.transportContext.request && context.transportContext.request.adapter;
      const raw = adapter && typeof adapter.getUrl === 'function' ? adapter.getUrl() : null;
      // On a hosting address (…onrender.com / …up.railway.app) the receipt names the public URL, as the 402 does:
      // settlement runs after onPublicHost has put the hosting address back. Any other host keeps its own name.
      const fromAdapter = resourceUrlOf(raw);
      const onPublic = fromAdapter && publicUrl && onHostingAddress(new URL(fromAdapter).host) ? resourceUrlOf(new URL(new URL(fromAdapter).pathname, publicUrl).href) : null;
      const resourceUrl = onPublic || fromAdapter || (publicUrl && context.transportContext && context.transportContext.request && context.transportContext.request.path ? resourceUrlOf(new URL(context.transportContext.request.path, publicUrl).href) : null);
      if (!resourceUrl) return undefined;
      if (signer.jws && publicUrl && asksPq(adapter, raw)) {
        const payload = { version: 1, network: String(result.network), resourceUrl, payer: String(result.payer), issuedAt: Math.floor(Date.now() / 1000) };
        if (typeof result.transaction === 'string' && result.transaction) payload.transaction = result.transaction;
        return { info: { receipt: { format: 'jws', signature: signer.jws.sign(payload, { kid: `${didWeb(publicUrl)}#receipt-signer-pq` }) } } };
      }
      const receipt = await createReceiptEIP712({
        resourceUrl,
        payer: String(result.payer),
        network: String(result.network),
        transaction: typeof result.transaction === 'string' && result.transaction ? result.transaction : undefined,
      }, (args) => signer.signTypedData(args));
      return { info: { receipt } };
    },
  };
}

// did:web document (W3C DID Core) naming the receipt signers as EIP-155 accounts, so a verifier following §4.5.1
// can tie a recovered EIP-712 signer to this host. Retired signers stay listed for receipts they signed.
function didDocument(publicUrl, signer) {
  const id = didWeb(publicUrl);
  const methods = (signer ? signer.signers : []).map((s, i) => ({
    id: `${id}#${s.status === 'current' ? 'receipt-signer' : `receipt-signer-retired-${i}`}`,
    type: 'EcdsaSecp256k1RecoveryMethod2020',
    controller: id,
    blockchainAccountId: `eip155:1:${s.address}`,
  }));
  // The ML-DSA-65 receipt key (AKP JWK, RFC 9964) for format "jws" receipts.
  if (signer && signer.jws) methods.push({ id: `${id}#receipt-signer-pq`, type: 'JsonWebKey2020', controller: id, publicKeyJwk: signer.jws.jwk });
  return {
    '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/secp256k1recovery-2020/v2', ...(signer && signer.jws ? ['https://w3id.org/security/suites/jws-2020/v1'] : [])],
    id,
    verificationMethod: methods,
    assertionMethod: methods.map((m) => m.id),
  };
}

module.exports = { OFFER_RECEIPT, enabled, declareReceipts, pqOn, asksPq, createReceiptExtension, didDocument, resourceUrlOf, didWeb };
