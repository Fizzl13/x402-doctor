'use strict';

// lib/seller-list.js: who is on the live seller list, when a seller drops, how it comes back, and the Merkle root the
// fizzl-limits program checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { getAddressDecoder } = require('@solana/kit');
const { buildSellerList, proofFor, standing, tokenAccountOf, rootOf, proofOf, leafOf, nodeOf, endpointsOf, retestVerdict, SOLANA } = require('../lib/seller-list');

const dec = getAddressDecoder();
const addr = (n) => dec.decode(crypto.createHash('sha256').update(`seller ${n}`).digest());
const fp = (a) => crypto.createHash('sha256').update(a).digest('hex').slice(0, 10);
const DAYS = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 10, 23 + i)).toISOString().slice(0, 10));
const entry = (payTo, h, extra = {}) => ({ url: `https://${extra.host || `s${fp(payTo)}.example`}/${extra.path || 'a'}`, m: 'GET', h: h.padStart(30, '-'), last: { verdict: 'go', codes: extra.codes || [] }, pt: { a: { [SOLANA]: fp(payTo) }, s: extra.s || DAYS[0], ...(extra.c ? { c: extra.c } : {}) } });
const build = (entries, opts = {}) => buildSellerList({ entries, days: DAYS, payTos: Object.fromEntries((opts.addresses || []).map((a) => [a, DAYS[29]])), now: new Date('2026-12-22T06:00:00Z'), ...opts });
const reasonOf = (list, a) => (list.sellers.some((s) => s.pay_to === a) ? 'on' : list.off.find((s) => s.pay_to === a)?.reason);
const walk = (h) => [...h].map((c) => (c === 'g' ? '+' : c === 'n' ? '-' : ' '));

test('a seller joins after seven good days, survives two failed tests, drops at the third, and one good test brings it back', () => {
  const at = (h) => standing(walk(h));
  assert.equal(at('gggggg').on, false);
  assert.equal(at('gggggg').reason, 'too_new');
  assert.equal(at('ggggggg').on, true);
  assert.equal(at('gggggggn').on, true, 'one bad day is no reason to drop');
  assert.equal(at('gggggggnn').on, true, 'nor two');
  assert.equal(at('gggggggnnn').on, false);
  assert.equal(at('gggggggnnn').reason, 'failing');
  assert.equal(at('gggggggnnng').on, true, 'repaired: the first good test is enough, no new waiting time');
  assert.equal(at('gggggggnnngn').on, true, 'and the count of failed days started again');
  assert.equal(at('gggggggnn.n'.replace('.', '-')).on, false, 'an untested day in between neither counts nor resets');
});

test('entry needs a good record, and a seller nobody could test lately is off without blame', () => {
  assert.equal(standing(walk('ngngngngngngng')).on, false, 'seven good days, but half of the tests failed');
  assert.equal(standing(walk('nnnnnnnnn')).reason, 'failing_before_entry');
  assert.equal(standing(walk('ggggggg------')).on, true, 'six untested days');
  const lost = standing(walk('ggggggg-------'));
  assert.equal(lost.on, false);
  assert.equal(lost.reason, 'not_tested_lately');
  assert.equal(standing(walk('ggggggg-------g')).on, true);
  assert.equal(standing([]).reason, 'not_tested');
});

test('buildSellerList: endpoints of one address count together, and a new payout address starts from zero', async () => {
  const [good, mixed, moved, broken] = [1, 2, 3, 4].map(addr);
  const list = await build([
    entry(good, 'g'.repeat(30)),
    // three endpoints: one has been dead for weeks, the seller is fine
    entry(mixed, 'g'.repeat(20), { path: '1' }), entry(mixed, 'g'.repeat(20), { path: '2' }), entry(mixed, 'n'.repeat(20), { path: '3' }),
    // payable all month, but since three days to another address
    entry(moved, 'g'.repeat(30), { s: DAYS[27], c: [SOLANA] }),
    entry(broken, `${'g'.repeat(20)}nnn`),
  ], { addresses: [good, mixed, moved, broken] });
  assert.equal(reasonOf(list, good), 'on');
  assert.equal(reasonOf(list, mixed), 'on');
  assert.equal(reasonOf(list, moved), 'too_new');
  assert.equal(reasonOf(list, broken), 'failing');
  assert.match(list.off.find((s) => s.pay_to === broken).how_back, /first good test/);
  assert.equal(list.total, 2);
  assert.equal(list.root, rootOf(list.sellers.map((s) => s.token_account)).toString('hex'));
  // A retest after the repair puts the broken one back today; a failed retest never drops a seller by itself.
  const again = await build([entry(good, 'g'.repeat(30)), entry(broken, `${'g'.repeat(20)}nnn`)], { addresses: [good, broken], retests: { [broken]: true, [good]: false } });
  assert.equal(reasonOf(again, broken), 'on');
  assert.equal(reasonOf(again, good), 'on');
});

test('buildSellerList: seen keeps an address that a proven seller added later from borrowing its old days', async () => {
  const [old, fresh] = [5, 6].map(addr);
  const entries = [entry(old, 'g'.repeat(30)), entry(fresh, 'g'.repeat(30))]; // the index dates no change for `fresh`
  const list = await build(entries, { addresses: [old, fresh], seen: { [old]: DAYS[0] } });
  assert.equal(reasonOf(list, old), 'on');
  assert.equal(reasonOf(list, fresh), 'too_new');
  assert.equal(list.seen[fresh], DAYS[29]);
  assert.equal(list.seen[old], DAYS[0]);
});

test('buildSellerList: a sanctioned or burn address is off at once; an address outside the published list never appears', async () => {
  const [bad, unknown] = [7, 8].map(addr);
  const list = await build([entry(bad, 'g'.repeat(30), { codes: ['payto_sanctioned'] }), entry(unknown, 'g'.repeat(30))], { addresses: [bad] });
  assert.equal(reasonOf(list, bad), 'payto_sanctioned');
  assert.equal(reasonOf(list, unknown), undefined);
  assert.equal(list.total, 0);
  assert.equal(list.root, '0'.repeat(64)); // the program reads this as paused
});

test('the root does not depend on the order of the index, and every seller has a proof that folds to it', async () => {
  const all = Array.from({ length: 37 }, (_, i) => addr(100 + i));
  const entries = all.map((a) => entry(a, 'g'.repeat(30)));
  const list = await build(entries, { addresses: all });
  assert.equal(list.root, (await build([...entries].reverse(), { addresses: [...all].reverse() })).root);
  for (const s of list.sellers) {
    const p = proofFor(list, s.pay_to);
    let h = leafOf(s.token_account);
    for (const x of p.proof) h = nodeOf(h, Buffer.from(x, 'hex'));
    assert.equal(h.toString('hex'), list.root);
  }
  assert.equal(proofFor(list, addr(1)), null);
  assert.equal(proofOf([], 0), null);
});

test('the token account is the seller\'s associated USDC account', async () => {
  // Against @solana-program/token's own derivation.
  const { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } = require('@solana-program/token');
  const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const [ata] = await findAssociatedTokenPda({ owner: addr(1), mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  assert.equal(await tokenAccountOf(addr(1)), String(ata));
});

test('a retest asks the failed endpoints first and only counts ones that still pay this address', () => {
  const [a, b] = [1, 2].map(addr);
  const entries = [entry(a, 'g'.repeat(30), { path: 'fine' }), entry(a, 'gnnn', { path: 'broken' }), entry(b, 'g')];
  const picked = endpointsOf(entries, { [a]: DAYS[29], [b]: DAYS[29] }, a);
  assert.deepEqual(picked.map((r) => r.url.split('/').pop()), ['broken', 'fine']);
  assert.deepEqual(endpointsOf(entries, {}, a), []);
  assert.deepEqual(retestVerdict([{ verdict: 'go', sol_pay_tos: [a] }, { verdict: 'no_go' }], a), { good: 1, tested: 2, ok: true });
  assert.equal(retestVerdict([{ verdict: 'go', sol_pay_tos: [b] }], a).ok, false, 'pays someone else now');
  assert.equal(retestVerdict([{ verdict: 'rate_limited' }], a).ok, null);
});
