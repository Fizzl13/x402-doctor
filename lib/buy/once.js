// One payment, one purchase. x402's "exact" flow verifies a payment before the handler runs and settles it after, so
// requests that carry the same payment at the same moment all pass verification and all run; only one of them then
// settles. On most routes that serves one answer twice. On the inkoper each run pays a seller, so the same $0.02
// sent ten times at once would buy ten answers with the inkoper's money. A payment already in use is refused until
// its request ends; after a settled purchase it stays refused (the facilitator would refuse it too); after a failed
// one (nothing was charged) it may be sent again. A request ends when its work does, not when its buyer hangs up: the
// purchase goes on without them. The HTTP route (createOncePerPayment, before the paywall) and the paid MCP tool
// (buy-server.js) take the lock that every service takes before it sends a payment (lib/payment-lock.js), only earlier: before
// a seller is paid. So a payment that is used, or used elsewhere, never pays a seller here.
// Neither does one that was sent before while nobody said how that ended: it may have landed, and then it pays for nothing any more.
// Over HTTP the same request with it gives the answer that was bought for it (lib/payment-retry.js, madeBefore); for any other
// request, and over MCP, it is refused.
'use strict';

const { createPaymentLock, keyOf, endOf } = require('../payment-lock');

const STUCK_MS = 15 * 60 * 1000; // a request that never ends: its payment counts as used from then on
const REFUSED = {
  in_use: 'This payment is already in use by another request. One payment buys one answer; wait for that request. Nothing was charged for this one.',
  used: 'This payment was already used for a purchase. Nothing was charged for this request. Sign a new payment only to buy again.',
  unsure: "This payment was sent before, and it isn't known whether it went through. No seller was paid for it again, and it was not sent for this request. Look it up in your wallet before you sign a new one: if it went through and you got no answer for it, write to frits@fizzl.eu with its transaction.",
  no_store: "This service can't look up right now whether this payment was sent before. No seller was paid, and nothing was charged for this request. Send the same request again in a few seconds, with this same payment.",
  ambiguous: 'This payment carries more than one authorization, or one that cannot be read, so it is not clear which one counts. Send one signed payment.',
};

// As lib/payment-retry.js says it on the other paid routes.
const CODES = { in_use: 'payment_in_use', used: 'payment_already_used', unsure: 'payment_unknown', no_store: 'payment_unknown', ambiguous: 'invalid_payload' };

// Over HTTP a lost answer can be fetched again (lib/payment-retry.js); the MCP tool has no such retry.
const RETRY_HINT = ' If that request carried a payment id (x402 payment-identifier) and you lost its answer, repeat it exactly, with the same id: its answer is kept for 24 hours.';

// The same from a payment header (PAYMENT-SIGNATURE in x402 v2, X-PAYMENT in v1).
function payloadOf(header) {
  try { return JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return null; }
}
const paymentKey = (header) => keyOf(payloadOf(header));

// Trimmed by hand: /\/+$/ takes seconds on a path of thousands of slashes that ends in something else.
function canonicalPath(p) {
  const path = String(p).toLowerCase();
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end) || '/';
}

// Why no seller may be paid for a payment that is let through by the lock, or null.
async function unsaid(unsure, payment) {
  const is = await unsure(payment);
  if (is === null) return { error: REFUSED.no_store, code: CODES.no_store, reason: 'no_store', retry_after: 10 };
  return is ? { error: REFUSED.unsure, code: CODES.unsure, reason: 'settlement_unclear' } : null;
}

// Express middleware for the paid HTTP route(s), before the paywall: a payment in use or used gets a 409.
// unsure(payment): whether it was sent before and nobody said how that ended; null when nobody can say now.
// retentionFor(payment): how long the service remembers (lib/payment-retry.js), for a refusal.
function createOncePerPayment({ paths, lock = createPaymentLock(), retentionFor = () => undefined, unsure = async () => false, stuckMs = STUCK_MS } = {}) {
  const guard = async (req, res, next) => {
    // As Express matches it: /v1/pay/ and /V1/PAY reach the same route.
    if (req.method !== 'POST' || !paths.includes(canonicalPath(req.path))) return next();
    const header = req.get('payment-signature') || req.get('x-payment');
    const payment = header ? payloadOf(header) : null;
    const key = keyOf(payment);
    if (!key) return next();
    const hold = await lock.take(key, { end: endOf(payment) });
    if (hold.refused) {
      res.locals.notSent = CODES[hold.refused]; // for the usage log
      if (hold.refused === 'in_use') res.set('Retry-After', '10');
      return res.status(409).json({ error: REFUSED[hold.refused] + (hold.refused === 'ambiguous' ? '' : RETRY_HINT), code: CODES[hold.refused], retention: retentionFor(payment) });
    }
    // Asked with the lock on it: who sent it wrote that down before letting go.
    const no = res.locals.madeBefore === undefined ? await unsaid(unsure, payment) : null;
    if (no) {
      hold.done(false);
      res.locals.notSent = no.code;
      if (no.retry_after) res.set('Retry-After', String(no.retry_after));
      return res.status(409).json({ ...no, retry_after: undefined, retention: retentionFor(payment) });
    }
    // Before the paywall, so this end is the one it calls once the payment has settled (or was let go). 'close' would
    // come too early for a buyer that hung up: the purchase is still running then, and its status is not known. Whoever settles
    // the payment (lib/payment-retry.js) may have said how it ended before: the first word counts.
    const stuck = setTimeout(() => hold.done(true), stuckMs);
    stuck.unref?.();
    const { end } = res;
    res.end = function (...args) {
      clearTimeout(stuck);
      hold.done(res.statusCode >= 200 && res.statusCode < 300);
      return end.apply(this, args);
    };
    return lock.within(hold, next);
  };
  return (req, res, next) => guard(req, res, next).catch(next);
}

module.exports = { createOncePerPayment, unsaid, canonicalPath, paymentKey, payloadOf, keyOf, endOf, REFUSED, CODES };
