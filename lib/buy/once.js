// One payment, one purchase. x402's "exact" flow verifies a payment before the handler runs and settles it after, so
// requests that carry the same payment at the same moment all pass verification and all run; only one of them then
// settles. On most routes that serves one answer twice. On the inkoper each run pays a seller, so the same $0.02
// sent ten times at once would buy ten answers with the inkoper's money. A payment already in use is refused until
// its request ends; after a settled purchase it stays refused (the facilitator would refuse it too); after a failed
// one (nothing was charged) it may be sent again. A request ends when its work does, not when its buyer hangs up: the
// purchase goes on without them. The HTTP route (createOncePerPayment, before the paywall) and the
// paid MCP tool (buy-server.js) share one set of locks, so a payment can't be used once over each either.
'use strict';

const crypto = require('node:crypto');

const KEEP_MS = 60 * 60 * 1000;
const STUCK_MS = 15 * 60 * 1000; // a request that never ends: its payment counts as used from then on
const sha = (s) => crypto.createHash('sha256').update(Buffer.isBuffer(s) ? s : String(s)).digest('hex');
const REFUSED = {
  in_use: 'This payment is already in use by another request. One payment buys one answer; wait for that request.',
  used: 'This payment was already used for a purchase. Sign a new payment.',
  ambiguous: 'This payment carries more than one authorization, or one that cannot be read, so it is not clear which one counts. Send one signed payment.',
};

// Over HTTP a lost answer can be fetched again (lib/payment-retry.js); the MCP tool has no such retry.
const RETRY_HINT = ' If that request carried a payment id (x402 payment-identifier) and you lost its answer, repeat it exactly, with the same id: its answer is kept for 24 hours.';

// What makes a payment payload unique (the decoded PAYMENT-SIGNATURE / X-PAYMENT, or MCP's _meta["x402/payment"]),
// or null when it can't be read (the paywall refuses those). Read per network from the part that is signed or on chain,
// never from what a sender can add or rewrite around it: with another field, another spelling or a rewritten wrapper it
// is still the same payment. EVM: the payer and the authorization's nonce; Solana: the message (the fee payer's empty
// signature slot isn't signed yet); Algorand: the payer's own transaction in the group; Stellar: the nonce in the signed
// authorization; XRPL: the signed blob; Concordium: the sender and nonce of the signed transaction, or the hash of one
// already sent. Anything else: the whole payload. AMBIGUOUS: more than one candidate, where which one counts is the
// facilitator's choice; no client sends that, and such a payment is refused.
const AMBIGUOUS = 'ambiguous';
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
// could be added by anyone, so those are refused. null: not readable (the facilitator refuses it).
function stellarNonce(b64) {
  try {
    const { xdr } = require('@stellar/stellar-sdk');
    const auth = xdr.TransactionEnvelope.fromXDR(String(b64), 'base64').v1.tx.operations.flatMap((o) => o.body.invokeHostFunctionOp?.auth ?? []);
    if (auth.length > 1) return AMBIGUOUS;
    const c = auth[0].credentials.value;
    const signer = c.addressCredentials ?? c;
    return `${signer.address.toXDR('hex')}:${signer.nonce}`;
  } catch { return null; }
}
// Concordium: the transaction as our facilitator reads it, an object or the JSON of one, by sender and nonce.
function concordiumPart(payload) {
  const forms = [payload.submittedTransaction, payload.signedTransaction, payload.transaction].filter((v) => v !== undefined && v !== null);
  if (forms.length !== 1) return AMBIGUOUS;
  if (payload.submittedTransaction) return /^[0-9a-f]{64}$/i.test(payload.submittedTransaction.hash) ? `tx:${payload.submittedTransaction.hash.toLowerCase()}` : AMBIGUOUS;
  try {
    const { sender, nonce } = (typeof forms[0] === 'string' ? JSON.parse(forms[0]) : forms[0]).header;
    return typeof sender === 'string' && sender ? `${sender}:${BigInt(nonce)}` : AMBIGUOUS;
  } catch { return AMBIGUOUS; }
}
function signedPart(network, payload) {
  const family = network.split(':')[0];
  if (family === 'solana' && typeof payload.transaction === 'string') return `tx:${sha(solanaMessage(payload.transaction) ?? bytes(payload.transaction) ?? payload.transaction)}`;
  if (family === 'stellar' && typeof payload.transaction === 'string') {
    const nonce = stellarNonce(payload.transaction);
    return nonce === AMBIGUOUS ? AMBIGUOUS : `tx:${sha(nonce ?? bytes(payload.transaction) ?? payload.transaction)}`;
  }
  if (family === 'algorand' && Array.isArray(payload.paymentGroup)) { const own = bytes(payload.paymentGroup[payload.paymentIndex] ?? ''); return own ? `tx:${sha(own)}` : null; }
  if (family === 'xrpl' && typeof payload.signedTxBlob === 'string') return `tx:${sha(payload.signedTxBlob.trim().toUpperCase())}`;
  if (family === 'near' && payload.signedDelegateAction) return `tx:${sha(typeof payload.signedDelegateAction === 'string' ? bytes(payload.signedDelegateAction) ?? payload.signedDelegateAction : JSON.stringify(payload.signedDelegateAction))}`;
  if (family === 'ccd') return concordiumPart(payload);
  return null;
}
function keyOf(p) {
  const payload = p && p.payload;
  if (!payload || typeof payload !== 'object') return null;
  const network = (p.accepted && p.accepted.network) || p.network || '';
  const signed = signedPart(String(network), payload);
  if (signed) return `${network}:${signed}`;
  if (payload.authorization && payload.permit2Authorization) return `${network}:${AMBIGUOUS}`;
  const auth = payload.permit2Authorization || payload.authorization;
  if (auth && auth.nonce) {
    // As a number: a Permit2 nonce is a decimal string, and facilitators read "07" as 7.
    let nonce;
    try { nonce = BigInt(auth.nonce); } catch { return `${network}:${AMBIGUOUS}`; }
    return `${network}:${String(auth.from || '').toLowerCase()}:${payload.permit2Authorization ? 'permit2:' : ''}${nonce}`;
  }
  if (typeof payload.transaction === 'string') return `${network}:tx:${sha(payload.transaction)}`;
  return `${network}:${sha(JSON.stringify(payload))}`;
}

// The same from a payment header (PAYMENT-SIGNATURE in x402 v2, X-PAYMENT in v1).
function payloadOf(header) {
  try { return JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return null; }
}
const paymentKey = (header) => keyOf(payloadOf(header));

// take(key): null when the payment may be used now (it is then in use), else 'in_use', 'used' or 'ambiguous'.
// done(key, settled): the request ended; a settled payment stays refused for keepMs.
function createPaymentLocks({ keepMs = KEEP_MS, now = () => Date.now() } = {}) {
  const used = new Map(); // key -> Infinity while in flight, else the time it may be forgotten
  const sweep = () => { const t = now(); for (const [k, until] of used) if (until <= t) used.delete(k); };
  return {
    take(key) {
      if (key.endsWith(`:${AMBIGUOUS}`)) return 'ambiguous';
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

// Trimmed by hand: /\/+$/ takes seconds on a path of thousands of slashes that ends in something else.
function canonicalPath(p) {
  const path = String(p).toLowerCase();
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end) || '/';
}

// Express middleware for the paid HTTP route(s), before the paywall: a payment in use or used gets a 409.
function createOncePerPayment({ paths, locks = createPaymentLocks(), stuckMs = STUCK_MS } = {}) {
  return (req, res, next) => {
    // As Express matches it: /v1/pay/ and /V1/PAY reach the same route.
    if (req.method !== 'POST' || !paths.includes(canonicalPath(req.path))) return next();
    const header = req.get('payment-signature') || req.get('x-payment');
    const key = header ? paymentKey(header) : null;
    if (!key) return next();
    const refused = locks.take(key);
    if (refused) return res.status(409).json({ error: REFUSED[refused] + (refused === 'ambiguous' ? '' : RETRY_HINT) });
    // Before the paywall, so this end is the one it calls once the payment has settled (or was let go). 'close' would
    // come too early for a buyer that hung up: the purchase is still running then, and its status is not known.
    let over = false;
    const done = (settled) => { if (!over) { over = true; clearTimeout(stuck); locks.done(key, settled); } };
    const stuck = setTimeout(done, stuckMs, true);
    stuck.unref?.();
    const { end } = res;
    res.end = function (...args) {
      done(res.statusCode >= 200 && res.statusCode < 300);
      return end.apply(this, args);
    };
    next();
  };
}

module.exports = { createOncePerPayment, canonicalPath, createPaymentLocks, paymentKey, payloadOf, keyOf, REFUSED, KEEP_MS };
