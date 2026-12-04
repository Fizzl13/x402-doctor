// Solana "exact" payments with splits (x402 scheme_exact_svm §5; @x402/svm 2.33.0, 1 Dec 2026).
//
// A Solana accepts[] entry may carry extra.splits: up to 8 more recipients, each with its own fixed amount, paid in the
// same transaction as the seller. payTo gets what is left of `amount`. So payTo is no longer the only place the money
// goes: a check that only looks at payTo (Doctor's payee check, an agent's allow-list) can pass while most of the
// payment goes elsewhere. This module reads the legs with the same rules the reference implementation enforces
// (parsePaymentLegs), so Doctor can say who gets what, and which 402s every facilitator will refuse.

'use strict';

const { isSolanaAddress } = require('./networks');

const MAX_SPLITS = 8;
const MAX_SPLIT_MEMO_BYTES = 566;
const U64_MAX = (1n << 64n) - 1n;
const CANONICAL_AMOUNT = /^[1-9][0-9]*$/;

class SplitsError extends Error {}

function parseAmount(value, field) {
  if (typeof value !== 'string' || !CANONICAL_AMOUNT.test(value)) throw new SplitsError(`${field} must be a positive integer string`);
  const amount = BigInt(value);
  if (amount > U64_MAX) throw new SplitsError(`${field} exceeds u64`);
  return amount;
}

// The payment legs of a Solana accepts[] entry: the seller's remainder first, then one per split, in order.
// Throws SplitsError with the reason when the entry breaks a split rule (every facilitator refuses it then).
function paymentLegs(option) {
  if (!isSolanaAddress(option?.payTo)) throw new SplitsError('payTo is not a valid address');
  const extra = option.extra ?? {};
  const raw = extra.splits ?? [];
  if (!Array.isArray(raw)) throw new SplitsError('extra.splits must be an array');
  if (raw.length > MAX_SPLITS) throw new SplitsError(`extra.splits allows at most ${MAX_SPLITS}`);
  if (extra.ataCreationRequired !== undefined && typeof extra.ataCreationRequired !== 'boolean') throw new SplitsError('extra.ataCreationRequired must be a boolean');
  const total = parseAmount(option.amount, 'amount');
  const seen = new Set([option.payTo]);
  const legs = [];
  let splitTotal = 0n;
  raw.forEach((split, i) => {
    const field = `extra.splits[${i}]`;
    if (typeof split !== 'object' || split === null) throw new SplitsError(`${field} must be an object`);
    if (!isSolanaAddress(split.payTo)) throw new SplitsError(`${field}.payTo is not a valid address`);
    if (seen.has(split.payTo)) throw new SplitsError(`${field}.payTo duplicates another recipient`);
    seen.add(split.payTo);
    const amount = parseAmount(split.amount, `${field}.amount`);
    if (split.memo !== undefined) {
      if (typeof split.memo !== 'string') throw new SplitsError(`${field}.memo must be a string`);
      if (Buffer.byteLength(split.memo, 'utf8') > MAX_SPLIT_MEMO_BYTES) throw new SplitsError(`${field}.memo exceeds ${MAX_SPLIT_MEMO_BYTES} bytes`);
    }
    if (split.ataCreationRequired !== undefined && typeof split.ataCreationRequired !== 'boolean') throw new SplitsError(`${field}.ataCreationRequired must be a boolean`);
    splitTotal += amount;
    legs.push({ owner: split.payTo, amount, primary: false });
  });
  if (splitTotal >= total) throw new SplitsError('the splits take the whole amount or more, so nothing is left for payTo');
  return [{ owner: option.payTo, amount: total - splitTotal, primary: true }, ...legs];
}

// Does this accepts[] entry declare splits at all (even malformed ones)?
const hasSplits = (option) => option?.extra?.splits !== undefined;

// Share of the amount that goes to the splits, 0..1.
function splitShare(legs) {
  const total = legs.reduce((s, l) => s + l.amount, 0n);
  if (total === 0n) return 0;
  const toSplits = legs.filter((l) => !l.primary).reduce((s, l) => s + l.amount, 0n);
  return Number((toSplits * 10000n) / total) / 10000;
}

module.exports = { paymentLegs, hasSplits, splitShare, SplitsError, MAX_SPLITS };
