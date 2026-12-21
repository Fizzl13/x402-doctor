// One payment, one purchase. x402's "exact" flow verifies a payment before the handler runs and settles it after, so
// requests that carry the same payment at the same moment all pass verification and all run; only one of them then
// settles. On most routes that serves one answer twice. On the inkoper each run pays a seller, so the same $0.02
// sent ten times at once would buy ten answers with the inkoper's money. A payment already in use is refused until
// its request ends; after a settled purchase it stays refused (the facilitator would refuse it too); after a failed
// one (nothing was charged) it may be sent again. The HTTP route (createOncePerPayment, before the paywall) and the
// paid MCP tool (buy-server.js) share one set of locks, so a payment can't be used once over each either.
'use strict';

const crypto = require('node:crypto');

const KEEP_MS = 60 * 60 * 1000;
const sha = (s) => crypto.createHash('sha256').update(Buffer.isBuffer(s) ? s : String(s)).digest('hex');
const REFUSED = {
  in_use: 'This payment is already in use by another request. One payment buys one answer; wait for that request.',
  used: 'This payment was already used for a purchase. Sign a new payment.',
};

// What makes a payment payload unique (the decoded PAYMENT-SIGNATURE / X-PAYMENT, or MCP's _meta["x402/payment"]),
// or null when it can't be read (the paywall refuses those). Read per network from the part that is signed or on chain,
// never from what a sender can add or rewrite around it: with another field, another spelling or a rewritten wrapper it
// is still the same payment. EVM: the payer and the authorization's nonce; Solana: the message (the fee payer's empty
// signature slot isn't signed yet); Algorand: the payer's own transaction in the group; Stellar: the nonce in the signed
// authorization; XRPL: the signed blob; Concordium: the transaction. Anything else: the whole payload.
const bytes = (b64) => { const b = Buffer.from(String(b64), 'base64'); return b.length ? b : null; };
function solanaMessage(b64) {
  const b = bytes(b64);
  if (!b) return null;
  let n = 0, at = 0;
  for (let shift = 0; at < 3; shift += 7) { const x = b[at++]; if (x === undefined) return null; n |= (x & 0x7f) << shift; if (!(x & 0x80)) break; }
  const message = b.subarray(at + 64 * n);
  return n && message.length ? message : null;
}
// The one signed authorization in a Stellar payment: who signs it and its nonce. Clients send exactly one; a second one
// could be added by anyone, so those all share one key. null: not readable (the facilitator refuses it).
function stellarNonce(b64) {
  try {
    const { xdr } = require('@stellar/stellar-sdk');
    const auth = xdr.TransactionEnvelope.fromXDR(String(b64), 'base64').v1.tx.operations.flatMap((o) => o.body.invokeHostFunctionOp?.auth ?? []);
    if (auth.length > 1) return 'ambiguous';
    const c = auth[0].credentials.value;
    const signer = c.addressCredentials ?? c;
    return `${signer.address.toXDR('hex')}:${signer.nonce}`;
  } catch { return null; }
}
function signedPart(network, payload) {
  const family = network.split(':')[0];
  if (family === 'solana' && typeof payload.transaction === 'string') return `tx:${sha(solanaMessage(payload.transaction) ?? bytes(payload.transaction) ?? payload.transaction)}`;
  if (family === 'stellar' && typeof payload.transaction === 'string') return `tx:${sha(stellarNonce(payload.transaction) ?? bytes(payload.transaction) ?? payload.transaction)}`;
  if (family === 'algorand' && Array.isArray(payload.paymentGroup)) { const own = bytes(payload.paymentGroup[payload.paymentIndex] ?? ''); return own ? `tx:${sha(own)}` : null; }
  if (family === 'xrpl' && typeof payload.signedTxBlob === 'string') return `tx:${sha(payload.signedTxBlob.trim().toUpperCase())}`;
  if (family === 'near' && payload.signedDelegateAction) return `tx:${sha(typeof payload.signedDelegateAction === 'string' ? bytes(payload.signedDelegateAction) ?? payload.signedDelegateAction : JSON.stringify(payload.signedDelegateAction))}`;
  if (family === 'ccd') {
    if (payload.submittedTransaction?.hash) return `tx:${String(payload.submittedTransaction.hash).toLowerCase()}`;
    const h = payload.transaction?.header;
    if (h?.sender && h.nonce !== undefined) return `${h.sender}:${h.nonce}`;
  }
  return null;
}
function keyOf(p) {
  const payload = p && p.payload;
  if (!payload || typeof payload !== 'object') return null;
  const network = (p.accepted && p.accepted.network) || p.network || '';
  const signed = signedPart(String(network), payload);
  if (signed) return `${network}:${signed}`;
  // No client sends both kinds, and which one counts is the facilitator's choice: those all share one key.
  if (payload.authorization && payload.permit2Authorization) return `${network}:ambiguous`;
  const auth = payload.permit2Authorization || payload.authorization;
  if (auth && auth.nonce) return `${network}:${String(auth.from || '').toLowerCase()}:${String(auth.nonce).toLowerCase()}`;
  if (typeof payload.transaction === 'string') return `${network}:tx:${sha(payload.transaction)}`;
  return `${network}:${sha(JSON.stringify(payload))}`;
}

// The same from a payment header (PAYMENT-SIGNATURE in x402 v2, X-PAYMENT in v1).
function paymentKey(header) {
  let p;
  try { p = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return null; }
  return keyOf(p);
}

// take(key): null when the payment may be used now (it is then in use), else 'in_use' or 'used'.
// done(key, settled): the request ended; a settled payment stays refused for keepMs.
function createPaymentLocks({ keepMs = KEEP_MS, now = () => Date.now() } = {}) {
  const used = new Map(); // key -> Infinity while in flight, else the time it may be forgotten
  const sweep = () => { const t = now(); for (const [k, until] of used) if (until <= t) used.delete(k); };
  return {
    take(key) {
      if (used.size > 1000) sweep();
      const until = used.get(key);
      if (until !== undefined && until > now()) return until === Infinity ? 'in_use' : 'used';
      used.set(key, Infinity);
      return null;
    },
    done(key, settled) {
      if (settled) used.set(key, now() + keepMs);
      else used.delete(key);
    },
  };
}

const canonicalPath = (p) => String(p).toLowerCase().replace(/\/+$/, '') || '/';

// Express middleware for the paid HTTP route(s), before the paywall: a payment in use or used gets a 409.
function createOncePerPayment({ paths, locks = createPaymentLocks() } = {}) {
  return (req, res, next) => {
    // As Express matches it: /v1/pay/ and /V1/PAY reach the same route.
    if (req.method !== 'POST' || !paths.includes(canonicalPath(req.path))) return next();
    const header = req.get('payment-signature') || req.get('x-payment');
    const key = header ? paymentKey(header) : null;
    if (!key) return next();
    const refused = locks.take(key);
    if (refused) return res.status(409).json({ error: REFUSED[refused] });
    res.once('close', () => locks.done(key, res.statusCode >= 200 && res.statusCode < 300));
    next();
  };
}

module.exports = { createOncePerPayment, canonicalPath, createPaymentLocks, paymentKey, keyOf, REFUSED, KEEP_MS };
