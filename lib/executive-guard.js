'use strict';

// The owner's limits for a Metaplex executive (mpl-agent-tools DelegateExecutionV1).
//
// A delegated executive can make the agent's asset signer do anything through Core ExecuteV1: the delegation itself
// has no amount, seller or day limit. So the limits live here, in front of the executive's key: a payment is signed
// only when this check passes. On chain, the owner keeps two backstops: the asset signer holds only a small float,
// and RevokeExecutionV1 ends the delegation at once.
//
// Amounts are in the token's base units (USDC: 6 decimals). The day is the UTC date.

function toUnits(value, name) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new Error(`${name} must be a whole number of base units`);
}

function createPolicy({ asset, maxPerPayment, maxPerDay, sellers }) {
  if (typeof asset !== 'string' || !asset) throw new Error('asset (the mint) is required');
  if (!Array.isArray(sellers) || sellers.length === 0) throw new Error('at least one seller (payTo) is required');
  const policy = {
    asset,
    maxPerPayment: toUnits(maxPerPayment, 'maxPerPayment'),
    maxPerDay: toUnits(maxPerDay, 'maxPerDay'),
    sellers: new Set(sellers.map(String)),
  };
  if (policy.maxPerPayment > policy.maxPerDay) throw new Error('maxPerPayment is above maxPerDay');
  return policy;
}

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

// spent: { [utcDay]: total base units already paid that day } (the executive's own ledger of settled payments).
function checkPayment(policy, requirements, spent = {}, now = Date.now()) {
  const day = dayOf(now);
  const already = toUnits(spent[day] ?? 0, 'spent');
  let amount;
  try {
    amount = toUnits(requirements?.amount, 'amount');
  } catch {
    return { ok: false, reason: 'bad_amount', day };
  }
  if (requirements?.asset !== policy.asset) return { ok: false, reason: 'wrong_asset', day };
  if (!policy.sellers.has(String(requirements?.payTo))) return { ok: false, reason: 'seller_not_allowed', day };
  if (amount === 0n) return { ok: false, reason: 'bad_amount', day };
  if (amount > policy.maxPerPayment) return { ok: false, reason: 'over_payment_limit', day, amount, limit: policy.maxPerPayment };
  if (already + amount > policy.maxPerDay) {
    return { ok: false, reason: 'over_day_limit', day, amount, spent: already, limit: policy.maxPerDay };
  }
  return { ok: true, day, amount, spentAfter: already + amount };
}

// Record a settled payment. Returns a new ledger; days older than `keepDays` are dropped.
function recordPayment(spent, day, amount, keepDays = 7) {
  const next = { ...spent, [day]: String(toUnits(spent[day] ?? 0, 'spent') + toUnits(amount, 'amount')) };
  const cutoff = new Date(Date.parse(`${day}T00:00:00Z`) - keepDays * 86400_000).toISOString().slice(0, 10);
  for (const d of Object.keys(next)) if (d < cutoff) delete next[d];
  return next;
}

module.exports = { createPolicy, checkPayment, recordPayment };
