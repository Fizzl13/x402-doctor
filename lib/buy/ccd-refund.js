// Fizzl Pay: send a CCD payment back when the endpoint did not deliver (30 Nov 2026, Frits: "Apart terugstort-account").
// With CCD the buyer's wallet sends the transfer itself (the facilitator's sponsor-first flow) before the endpoint
// answers, so when the endpoint then fails the CCD is already with Fizzl Pay. Fizzl Pay's CCD option is paid into a
// refund account (FIZZL_PAY_CCD_PAY_TO) whose key lives only on our Concordium facilitator, and this asks that
// facilitator to send the payment back (POST /refund/send, x402-examples concordium-facilitator src/refund-send.js):
// in full, to the account that paid, with the refund memo, the fee sponsored. The facilitator checks the payment on
// chain itself, refunds it once, and marks it used, so it can't also buy something.
//
// Environment: FIZZL_PAY_REFUND_SECRET (the facilitator's REFUND_SECRET) and CONCORDIUM_FACILITATOR_URL. Without the
// secret nothing is refunded automatically and the answer says the CCD is refunded by hand.
'use strict';

const CONCORDIUM_MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';

// The CCD sponsor-first payment this request carried, or null: { requirements, payment, submitted }.
function ccdPaymentOf(req) {
  const header = req.headers?.['payment-signature'] || req.headers?.['x-payment'];
  if (!header) return null;
  let p;
  try { p = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return null; }
  const a = p?.accepted;
  const s = p?.payload?.submittedTransaction;
  if (!a || a.network !== CONCORDIUM_MAINNET || String(a.asset).toUpperCase() !== 'CCD') return null;
  if (!s || !/^[0-9a-f]{64}$/.test(String(s.hash))) return null;
  return { requirements: a, payment: p, submitted: s };
}

function createCcdRefund(env = process.env, { fetch: fetchImpl = globalThis.fetch, timeoutMs = 90_000, log = console } = {}) {
  const secret = String(env.FIZZL_PAY_REFUND_SECRET || '').trim();
  const base = String(env.CONCORDIUM_FACILITATOR_URL || '').trim().replace(/\/+$/, '');
  const enabled = secret.length >= 24 && /^https?:\/\//.test(base);

  // For a failed paid call: null when it wasn't paid in CCD; else { refunded, already?, refund_tx?, explorer?, payment_tx,
  // note }. already: the facilitator had sent it back at an earlier request.
  async function refund(req, reason, resource) {
    const c = ccdPaymentOf(req);
    if (!c) return null;
    const payment_tx = c.submitted.hash;
    const byHand = (why) => ({ refunded: false, payment_tx, note: `Your ${Number(c.requirements.amount) / 1e6} CCD payment (${payment_tx}) is on chain, but it could not be sent back automatically${why ? ` (${why})` : ''}. Fizzl refunds it by hand; keep this transaction id.` });
    // It may still arrive: nobody should send it by hand before looking (tx: the refund's transaction, when it is known).
    const notSure = (tx) => ({ refunded: false, payment_tx, ...(tx ? { refund_tx: tx } : {}), note: `Sending your ${Number(c.requirements.amount) / 1e6} CCD payment (${payment_tx}) back was started${tx ? ` (${tx})` : ''}, but it is not confirmed. If the CCD do not arrive, Fizzl refunds them by hand; keep this transaction id.` });
    if (!enabled) return byHand('');
    try {
      const res = await fetchImpl(`${base}/refund/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify({ paymentRequirements: c.requirements, paymentPayload: c.payment, resource: c.submitted.resource || resource, reason: String(reason || '').slice(0, 300) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.refunded) {
        // "refunded" is said to the buyer only with a transaction and the account it went to. A facilitator from before
        // 22 Dec 2026 also answers "already" when that earlier refund failed, and then gives no account.
        if (!j.refund_tx || !j.to) {
          log.error?.(`[pay] CCD refund of ${payment_tx}: tried before, not confirmed (${j.refund_tx || 'no transaction'}): check it by hand`);
          return notSure(j.refund_tx);
        }
        return { refunded: true, ...(j.already ? { already: true } : {}), payment_tx, refund_tx: j.refund_tx, explorer: j.explorer, note: `Your ${Number(c.requirements.amount) / 1e6} CCD were sent back to ${j.to}: ${j.refund_tx}.` };
      }
      log.error?.(`[pay] CCD refund of ${payment_tx} ${j.pending ? 'not confirmed' : 'refused'}: ${res.status} ${j.error || ''}`);
      if (j.pending) return notSure(j.refund_tx);
      return byHand(j.error || `HTTP ${res.status}`);
    } catch (err) {
      log.error?.(`[pay] CCD refund of ${payment_tx} failed: ${err.message}`);
      return notSure(null); // the request may have got there, and only its answer was lost
    }
  }
  return { enabled, refund };
}

// The answer's message for a failed call paid in CCD: "Nothing was charged." is not true there (the CCD moved before
// the endpoint answered), so it says what happened to the CCD instead. What comes after it stays ("; try again …").
function withRefundNote(message, r) {
  if (!r) return message;
  const rest = String(message).replace(/\s*Nothing was charged(?:[;,] (?:and )?(\w)|\.|$)/g, (_, first) => (first ? ` ${first.toUpperCase()}` : ''));
  return `${rest.trim()} ${r.note}`.trim();
}

module.exports = { CONCORDIUM_MAINNET, ccdPaymentOf, createCcdRefund, withRefundNote };
