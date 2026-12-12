'use strict';

// lib/executive-guard.js: the owner's limits in front of a Metaplex executive's key.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPolicy, checkPayment, recordPayment } = require('../lib/executive-guard');

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ICHIMOKU = 'SellerOne1111111111111111111111111111111111';
const DOCTOR = 'SellerTwo1111111111111111111111111111111111';
const policy = createPolicy({ asset: USDC, maxPerPayment: 20_000, maxPerDay: 100_000, sellers: [ICHIMOKU, DOCTOR] });
const NOW = Date.UTC(2026, 11, 12, 21, 0);
const req = (over = {}) => ({ scheme: 'exact', asset: USDC, payTo: ICHIMOKU, amount: '20000', ...over });

test('a payment within the limits to a listed seller passes', () => {
  const r = checkPayment(policy, req(), {}, NOW);
  assert.equal(r.ok, true);
  assert.equal(r.day, '2026-12-12');
  assert.equal(r.spentAfter, 20_000n);
});

test('a seller that is not on the list is refused', () => {
  assert.equal(checkPayment(policy, req({ payTo: 'Stranger111111111111111111111111111111111111' }), {}, NOW).reason, 'seller_not_allowed');
});

test('another token is refused', () => {
  assert.equal(checkPayment(policy, req({ asset: 'So11111111111111111111111111111111111111112' }), {}, NOW).reason, 'wrong_asset');
});

test('a price above the per-payment limit is refused', () => {
  const r = checkPayment(policy, req({ amount: '20001' }), {}, NOW);
  assert.equal(r.reason, 'over_payment_limit');
  assert.equal(r.limit, 20_000n);
});

test('the day limit counts what was already paid that UTC day', () => {
  let spent = {};
  for (let i = 0; i < 5; i++) {
    const r = checkPayment(policy, req(), spent, NOW);
    assert.equal(r.ok, true, `payment ${i + 1}`);
    spent = recordPayment(spent, r.day, r.amount);
  }
  assert.equal(spent['2026-12-12'], '100000');
  assert.equal(checkPayment(policy, req({ amount: '1' }), spent, NOW).reason, 'over_day_limit');
  // The next UTC day starts from zero.
  assert.equal(checkPayment(policy, req(), spent, Date.UTC(2026, 11, 13, 0, 1)).ok, true);
});

test('bad amounts are refused, not thrown', () => {
  for (const amount of [undefined, '', '-1', '1.5', '0x10', '0']) {
    assert.equal(checkPayment(policy, req({ amount }), {}, NOW).reason, 'bad_amount', String(amount));
  }
});

test('the ledger drops days older than a week', () => {
  const spent = recordPayment({ '2026-12-01': '5', '2026-12-10': '7' }, '2026-12-12', 3n);
  assert.deepEqual(spent, { '2026-12-10': '7', '2026-12-12': '3' });
});

test('a policy needs a token, sellers and consistent limits', () => {
  assert.throws(() => createPolicy({ maxPerPayment: 1, maxPerDay: 1, sellers: [ICHIMOKU] }), /asset/);
  assert.throws(() => createPolicy({ asset: USDC, maxPerPayment: 1, maxPerDay: 1, sellers: [] }), /seller/);
  assert.throws(() => createPolicy({ asset: USDC, maxPerPayment: 2, maxPerDay: 1, sellers: [ICHIMOKU] }), /above/);
  assert.throws(() => createPolicy({ asset: USDC, maxPerPayment: 0.5, maxPerDay: 1, sellers: [ICHIMOKU] }), /whole/);
});
