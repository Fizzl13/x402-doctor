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

const { OFFER_RECEIPT, createReceiptEIP712 } = require('@x402/extensions/offer-receipt');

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
function declareReceipts(publicUrl) {
  return { [OFFER_RECEIPT]: { info: { receipt: { format: 'eip712', signer: `${didWeb(publicUrl)}#receipt-signer` } } } };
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
      const resourceUrl = resourceUrlOf(raw) || (publicUrl && context.transportContext && context.transportContext.request && context.transportContext.request.path ? resourceUrlOf(new URL(context.transportContext.request.path, publicUrl).href) : null);
      if (!resourceUrl) return undefined;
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
  return {
    '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/secp256k1recovery-2020/v2'],
    id,
    verificationMethod: methods,
    assertionMethod: methods.map((m) => m.id),
  };
}

module.exports = { OFFER_RECEIPT, enabled, declareReceipts, createReceiptExtension, didDocument, resourceUrlOf, didWeb };
