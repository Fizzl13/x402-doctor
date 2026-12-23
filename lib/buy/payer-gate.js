// The buyer's side of a purchase that is paid before it is charged. x402 "exact" checks a payment before the handler
// runs and settles it after, and in between the inkoper pays a seller. So one balance could stand behind several
// signed payments at once, and a payment could fail after the seller was paid. Per wallet that signed:
//   - one purchase at a time: until its payment has settled (or was let go), another one from that wallet is refused;
//   - a wallet whose payment did not settle after the seller was paid is refused for a day.
// New wallets are free, so over all wallets together: what sellers were paid for purchases that are still open, or whose
// payment did not settle today, stays under a cap (the hold a caller of enter passes; kept when the payment fails).
// The wallet is the one the facilitator names when it verifies the payment, on every network. What happened to the
// payment comes from x402's own settlement hooks, not from the response: a buyer that hangs up changes nothing.
'use strict';

const { createStrikes } = require('./strikes');
const { keyOf } = require('./once');

const DAY_MS = 24 * 60 * 60 * 1000;
const REFUSED = {
  busy: 'Another purchase from this wallet is still being settled. Nothing was charged; send this one when that one has its answer.',
  unpaid: 'An earlier payment from this wallet did not settle after the endpoint was paid; its payments are not taken for 24 hours. Nothing was charged.',
  paused: 'Too many purchases are waiting for their buyers\' payments right now, or had one that did not settle today. Nothing was charged; try again in a minute, or after midnight UTC.',
};
// Reasons that say the facilitator or the chain had trouble, not that this buyer could not pay.
const TROUBLE = /unexpected|pending|time[_ ]?d?[_ ]?out|unavailable|internal|rpc|rate[_ ]?limit|congest|simulation_failed|transaction_failed|expired|valid_before/i;
// Reasons that are the facilitator's own whatever the buyer does: its day's limit, its price for the seller, its OFAC list.
const NOT_THE_BUYER = /facilitator|sanctions_screen/i;
const wallet = (v) => (/^0x[0-9a-f]{40}$/i.test(v) ? v.toLowerCase() : String(v));

// stuckMs: a purchase never stays open longer than this, whatever happens to its request.
function createPayerGate({ holdMs = DAY_MS, stuckMs = 15 * 60 * 1000, max = 5000, now = () => Date.now() } = {}) {
  const verified = new Map(); // payment key -> the wallet the facilitator named
  const open = new Map(); // wallet -> { key, until, onUnpaid }
  const unpaid = createStrikes({ holdMs, now });
  const unclear = createStrikes({ holdMs, now });

  function close(payload) {
    const key = keyOf(payload);
    const payer = verified.get(key);
    verified.delete(key);
    const purchase = open.get(payer);
    if (!purchase || purchase.key !== key) return null;
    open.delete(payer);
    return { payer, ...purchase };
  }

  return {
    // The hooks of the x402 resource server the paywall and the MCP tool use.
    attach(resourceServer) {
      resourceServer.onAfterVerify(async ({ paymentPayload, result }) => {
        if (!result?.isValid) return;
        if (verified.size >= max) verified.delete(verified.keys().next().value);
        // A facilitator that names no payer: the payment stands for its wallet, so it is still followed to its end.
        verified.set(keyOf(paymentPayload), result.payer ? wallet(result.payer) : `payment ${keyOf(paymentPayload)}`);
      });
      resourceServer.onAfterSettle(async ({ paymentPayload }) => { close(paymentPayload)?.held?.release(); });
      resourceServer.onVerifiedPaymentCanceled(async ({ paymentPayload, reason }) => {
        const was = close(paymentPayload);
        // Stopped after the seller was paid, just before this payment was sent (lib/payment-retry.js: another process is being
        // paid for this id, or it can't be read): what the seller got stays held. That can happen to an honest buyer while a
        // new version starts; a second time it counts.
        if (reason !== 'settlement_preflight_failed') return void was?.held?.release();
        if (was && unclear.has(was.payer)) unpaid.add(was.payer);
        else if (was) unclear.add(was.payer);
      });
      resourceServer.onSettleFailure(async ({ paymentPayload, result, error }) => {
        const was = close(paymentPayload);
        const answered = result ?? (error?.errorReason ? error : null);
        if (!was || !answered) return; // no answer from the facilitator: not the buyer's doing
        const why = String(answered.errorReason ?? '');
        if (NOT_THE_BUYER.test(why)) return;
        if (TROUBLE.test(why) && !unclear.has(was.payer)) return void unclear.add(was.payer);
        unpaid.add(was.payer);
        was.onUnpaid?.();
      });
    },
    // Called once the payment is verified, before a seller is paid: null, or why not. onUnpaid: called when the
    // seller was paid and this payment then did not settle. hold: reserves the seller's price while the purchase is open,
    // { release } or null when it doesn't fit; released when the payment settles or no seller was paid.
    enter(payload, { onUnpaid, hold } = {}) {
      const key = keyOf(payload);
      const payer = verified.get(key);
      if (!payer) return null;
      // A Concordium transfer the buyer's wallet already sent is on chain: it can't fail any more.
      if (/^ccd:/.test(String(payload.accepted?.network)) && payload.payload.submittedTransaction) return null;
      if (unpaid.has(payer)) return 'unpaid';
      const other = open.get(payer);
      if (other && other.until > now()) return 'busy';
      const held = hold ? hold() : undefined;
      if (held === null) return 'paused';
      open.set(payer, { key, until: now() + stuckMs, onUnpaid, held });
      return null;
    },
  };
}

module.exports = { createPayerGate, REFUSED };
