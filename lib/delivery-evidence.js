// Did paying this endpoint get an answer? The newest real purchase we know of, from three places:
// - x402 Doctor's own paid delivery checks (lib/delivery-checks.js; results via lib/delivery-results.js), bought by a
//   seller or an agent for that endpoint;
// - x402 Doctor's weekly spot-buy (lib/spot-results.js);
// - other buyers who publish what they bought (lib/delivery-elsewhere.js: nohumans.directory, PayAPI Market, OpenClaw,
//   ARP).
// The daily scan sees whether an agent can pay; this says whether someone paid and an answer came. Only purchases of
// the last MAX_AGE_DAYS count. A purchase that proves little about the endpoint itself is left out, in line with the
// preflight's own reading: a spot-buy failure with our plain request instead of the seller's example, and another
// buyer's own request failing ("request_dependent") or an answer judged off-promise ("quality").
// Used by the badge (lib/badge.js) and /api/trust.

const MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// Our own purchase (a delivery check or a spot-buy): delivered, not delivered, or null when it says nothing.
function ownOutcome(r, { failuresNeedExample = false } = {}) {
  if (!r) return null;
  const wrongAnswer = (r.answer?.delivered?.verdict ?? r.answer_check?.delivered) === 'no';
  if (r.result === 'delivered' || r.result === 'off_schema') return wrongAnswer ? 'not_delivered' : 'delivered';
  if (r.result === 'charged_not_delivered') return failuresNeedExample && (r.request?.source ?? r.request) !== 'example' ? null : 'not_delivered';
  return null; // not paid: refused before paying, over the cap, …
}

function elsewhereOutcome(h) {
  if (!h || !h.status) return 'delivered'; // nohumans.directory and PayAPI Market list only purchases that got an answer
  if (h.status === 'failed') return 'not_delivered';
  if (h.status === 'request_dependent' || h.status === 'quality') return null;
  return 'delivered'; // "failing" means it failed the directory's checks since; the purchase itself got an answer
}

// { outcome: 'delivered' | 'not_delivered', day, source, link } for the newest purchase of the last 30 days, or null.
function latestDelivery({ own = null, spot = null, elsewhere = null, now = Date.now() } = {}) {
  const found = [];
  const push = (outcome, day, source, link) => {
    if (!outcome || !/^\d{4}-\d{2}-\d{2}/.test(String(day || ''))) return;
    const d = String(day).slice(0, 10);
    if (now - Date.parse(`${d}T00:00:00Z`) > MAX_AGE_DAYS * DAY_MS) return;
    found.push({ outcome, day: d, source, link: link || null });
  };
  push(ownOutcome(own), own?.date, 'x402 Doctor delivery check', own?.explorer);
  push(ownOutcome(spot, { failuresNeedExample: true }), spot?.date, 'x402 Doctor spot-buy', spot?.explorer);
  for (const h of elsewhere ? elsewhere.sources || [elsewhere] : []) push(elsewhereOutcome(h), h.paid_on, h.source, h.listing);
  if (!found.length) return null;
  // The newest day wins; on the same day our own purchase (listed first) wins over another buyer's.
  return found.reduce((best, f) => (f.day > best.day ? f : best));
}

module.exports = { latestDelivery, ownOutcome, elsewhereOutcome, MAX_AGE_DAYS };
