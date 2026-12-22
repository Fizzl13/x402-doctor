'use strict';

// lib/seller-list.js: who is on the live seller list, when a seller drops, how it comes back, and the Merkle root the
// fizzl-limits program checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { getAddressDecoder } = require('@solana/kit');
const { buildSellerList, proofFor, standing, step, tokenAccountOf, rootOf, proofOf, leafOf, nodeOf, endpointsOf, retestVerdict, byFingerprint, SOLANA } = require('../lib/seller-list');

const dec = getAddressDecoder();
const addr = (n) => dec.decode(crypto.createHash('sha256').update(`seller ${n}`).digest());
const fp = (a) => crypto.createHash('sha256').update(a).digest('hex').slice(0, 10);
const dayNo = (i) => new Date(Date.UTC(2026, 10, 23 + i)).toISOString().slice(0, 10);
const DAYS = Array.from({ length: 30 }, (_, i) => dayNo(i));
const BASE = 'eip155:8453';
const TWINS = ['4DL8tK5D94ZJSi6mqRkgwmqxcc9irejkg64d7rX2MRr3', 'GQfMiTbGgS2WQHgsfrPDmdLoeiwXYD55XxM9s8S2R2zu'];
// One endpoint of the index. h: its last letters; sol: 'ok' payable on Solana today, 'bad' offered but not payable, 'none'.
const entry = (payTo, h, { host = `s${fp(payTo)}.example`, path = 'a', sol = 'ok', s = DAYS[0], c = null } = {}) => {
  const up = /[gc]$/.test(h);
  return {
    url: `https://${host}/${path}`, m: 'GET', h: h.padStart(30, '-').slice(-30),
    last: { verdict: up ? 'go' : 'no_go', codes: [], networks: up ? [BASE, ...(sol === 'ok' ? [SOLANA] : [])] : [], ...(sol === 'bad' ? { unpayable: { [SOLANA]: 'no token account' } } : {}) },
    pt: { a: { [BASE]: '0123456789', [SOLANA]: fp(payTo) }, s, ...(c ? { c } : {}) },
  };
};
const build = (entries, { addresses = [], ...opts } = {}) => buildSellerList({ entries, days: DAYS, payTos: Object.fromEntries(addresses.map((a) => [a, DAYS[29]])), screen: () => false, now: new Date('2026-12-22T06:00:00Z'), ...opts });
const reasonOf = (list, a) => (list.sellers.some((s) => s.pay_to === a) ? 'on' : list.off.find((s) => s.pay_to === a)?.reason);
const walk = (h) => h.replaceAll('g', '+').replaceAll('n', '-').replaceAll('.', ' ');
const G = 'g'.repeat(30);

// The list day after day, as the workflow builds it: `day(i)` gives that day's entries and addresses.
async function run(from, to, day, previous = null) {
  const out = {};
  for (let i = from; i <= to; i++) {
    const days = Array.from({ length: 30 }, (_, k) => dayNo(i - 29 + k));
    const { entries, addresses } = day(i);
    previous = await buildSellerList({ entries, days, payTos: Object.fromEntries(addresses.map((a) => [a, dayNo(i)])), previous, screen: () => false });
    out[i] = JSON.parse(JSON.stringify(previous)); // as read back from the file
    previous = out[i];
  }
  return out;
}

test('a seller joins after seven good days, survives two failed days, drops at the third, and one good test brings it back', () => {
  const at = (h) => standing(walk(h));
  assert.equal(at('gggggg').reason, 'too_new');
  assert.equal(at('ggggggg').on, true);
  assert.equal(at('gggggggnn').on, true, 'two bad days are no reason to drop');
  assert.equal(at('gggggggnnn').on, false);
  assert.equal(at('gggggggnnn').reason, 'failing');
  assert.equal(at('gggggggnnng').on, true, 'repaired: the first good test is enough, no new waiting time');
  assert.equal(at('gggggggnnngn').on, true, 'and the count of failed days started again');
  assert.equal(at('gggggggnn.n').on, false, 'an untested day in between neither counts nor resets');
});

test('entry needs a good record, and a seller nobody could test lately is off without blame', () => {
  assert.equal(standing(walk('ngngngngngngng')).on, false, 'seven good days, but half of the tests failed');
  assert.equal(standing(walk('nnnnnnnnn')).reason, 'failing_before_entry');
  assert.equal(standing(walk('ggggggg......')).on, true, 'six untested days');
  assert.equal(standing(walk('ggggggg.......')).reason, 'not_tested_lately');
  assert.equal(standing(walk('ggggggg.......g')).on, true);
  assert.equal(standing('').reason, 'not_tested');
});

test('an admitted seller stays admitted however long ago that was', () => {
  // Every third day fails: never three in a row. The window alone would call it 'too new' once its first week is gone.
  const uneven = walk(`ggggggg${'ngg'.repeat(30)}`);
  for (let i = 7; i <= uneven.length; i++) assert.equal(standing(uneven.slice(0, i)).on, true, `day ${i}`);
  // Broken for 40 days, then repaired.
  assert.equal(standing(walk(`ggggggg${'n'.repeat(40)}g`)).on, true);
  assert.equal(step({ on: false, been: true, h: '-'.repeat(30) }, '+').on, true);
});

test('only the Solana option counts', async () => {
  const [fine, noAccount, withdrawn] = [1, 2, 3].map(addr);
  const day = (i) => ({ addresses: [fine, noAccount], entries: [entry(fine, G), entry(noAccount, G, { sol: 'bad' }), entry(withdrawn, G, { sol: i >= 32 ? 'none' : 'ok' })] });
  const first = await build([entry(fine, G), entry(noAccount, G, { sol: 'bad' })], { addresses: [fine, noAccount] });
  assert.equal(reasonOf(first, fine), 'on');
  assert.notEqual(reasonOf(first, noAccount), 'on', 'payable on Base for 30 days, but its Solana option cannot be paid');
  const out = await run(29, 35, (i) => ({ ...day(i), addresses: [fine, noAccount, withdrawn] }));
  assert.equal(reasonOf(out[31], withdrawn), 'on');
  assert.equal(reasonOf(out[33], withdrawn), 'on');
  assert.equal(reasonOf(out[34], withdrawn), 'failing', 'the third day without the Solana option');
});

test('a new payout address starts from zero, also at a proven seller, and also when it is the first Solana option', async () => {
  const [old, hijacker] = [5, 6].map(addr);
  const out = await run(29, 40, (i) => (i < 32
    ? { addresses: [old], entries: [entry(old, G, { host: 'shop.example' })] }
    : { addresses: [old, hijacker], entries: [entry(hijacker, G, { host: 'shop.example' }), entry(hijacker, G, { host: 'base-only-until-now.example' })] }));
  assert.equal(reasonOf(out[31], old), 'on');
  assert.equal(reasonOf(out[32], hijacker), 'too_new');
  assert.equal(reasonOf(out[37], hijacker), 'too_new');
  assert.equal(reasonOf(out[38], hijacker), 'on', 'seven good days of its own');
  assert.equal(reasonOf(out[34], old), 'failing', 'nobody uses the old address any more: off after three days');
  // The first list dates a change of the Solana address itself, and leaves a change on Base alone.
  const start = await build([entry(old, G, { s: DAYS[27], c: [BASE] }), entry(hijacker, G, { s: DAYS[27], c: [SOLANA] })], { addresses: [old, hijacker] });
  assert.equal(reasonOf(start, old), 'on');
  assert.equal(reasonOf(start, hijacker), 'too_new');
});

test('endpoints of strangers that name a seller\'s address do not push it off', async () => {
  const victim = addr(9);
  const theirs = (h, extra) => Array.from({ length: 5 }, (_, i) => entry(victim, h, { host: 'stranger.example', path: String(i), ...extra }));
  // dead endpoints next to the seller's own good one
  const good = await run(29, 36, (i) => ({ addresses: [victim], entries: [entry(victim, G), ...theirs(i > 30 ? `g${'n'.repeat(i - 30)}` : 'g')] }));
  assert.equal(reasonOf(good[36], victim), 'on');
  // the seller's own host was rate limited for some days: that is no failed day, whatever the stranger's host does
  const limited = await run(29, 34, (i) => ({ addresses: [victim], entries: [entry(victim, i > 30 ? G.slice(0, 30 - (i - 30)) + '-'.repeat(i - 30) : G), ...theirs('gnnn')] }));
  assert.equal(reasonOf(limited[34], victim), 'on');
  // and when the seller itself is down, it is down
  const down = await run(29, 33, (i) => ({ addresses: [victim], entries: [entry(victim, i > 30 ? G.slice(i - 30) + 'n'.repeat(i - 30) : G), ...theirs('gnnn')] }));
  assert.equal(reasonOf(down[33], victim), 'failing');
});

test('one dead endpoint among good ones on a host changes nothing', async () => {
  const mixed = addr(2);
  const list = await build([entry(mixed, G, { path: '1' }), entry(mixed, G, { path: '2' }), entry(mixed, 'n'.repeat(30), { path: '3' })], { addresses: [mixed] });
  assert.equal(reasonOf(list, mixed), 'on');
});

test('the sanctions check looks at the address itself, every time, and there is no list without it', async () => {
  const [bad, fine] = [7, 8].map(addr);
  const entries = [entry(bad, G), entry(fine, G)];
  entries[1].last.codes = ['payto_sanctioned']; // another payout address of that endpoint, not this one
  const list = await build(entries, { addresses: [bad, fine], screen: (a) => a === bad });
  assert.equal(reasonOf(list, bad), 'payto_sanctioned');
  assert.equal(reasonOf(list, fine), 'on');
  await assert.rejects(build(entries, { addresses: [bad, fine], screen: undefined }), /no sanctions check/);
  const none = await build([entry(bad, G)], { addresses: [bad], screen: () => true });
  assert.equal(none.root, '0'.repeat(64)); // the program reads an empty list as paused
});

test('a seller down for longer than the published addresses are kept comes back at once', async () => {
  const a = addr(11);
  const out = await run(29, 60, (i) => (i <= 30 || i >= 60
    ? { addresses: [a], entries: [entry(a, G)] }
    : { addresses: i < 44 ? [a] : [], entries: i < 58 ? [entry(a, 'n'.repeat(30))] : [] }));
  assert.equal(reasonOf(out[59], a), 'failing');
  assert.equal(reasonOf(out[60], a), 'on');
});

test('a look-alike fingerprint does not take a known seller off the list', async () => {
  const { map, ambiguous } = byFingerprint({ [addr(1)]: 'x', [addr(2)]: 'x' }, { [addr(1)]: { first: DAYS[0] } });
  assert.equal(map.size, 2);
  assert.deepEqual(ambiguous, []);
  // Two real addresses with one 40-bit fingerprint, found by trying (about 1.5 million keys).
  const [x, y] = TWINS;
  assert.equal(fp(x), fp(y));
  assert.equal(byFingerprint({ [x]: 1, [y]: 1 }, { [y]: { first: DAYS[0] } }).map.get(fp(x)), y, 'the known one keeps it');
  assert.equal(byFingerprint({ [x]: 1, [y]: 1 }).map.get(fp(x)), null, 'both new: neither');
  const list = await build([entry(x, G)], { addresses: [x, y] });
  assert.equal(reasonOf(list, x), 'ambiguous_address');
  assert.equal(list.total, 0);
});

test('building a day twice gives the same list, a skipped day counts for nothing, and an older index is refused', async () => {
  const [a, b] = [12, 13].map(addr);
  const at = (i) => ({ addresses: [a, b], entries: [entry(a, G), entry(b, i > 30 ? G.slice(i - 30) + 'n'.repeat(i - 30) : G)] });
  const once = await run(29, 32, at);
  const twice = await run(32, 32, at, once[32]);
  assert.deepEqual({ ...twice[32], built: null }, { ...once[32], built: null });
  assert.equal(reasonOf(once[32], b), 'on', 'two failed days');
  const gap = await run(34, 34, at, once[32]);
  assert.equal(gap[34].state[b].h.slice(-4), '-- -');
  assert.equal(reasonOf(gap[34], b), 'failing');
  await assert.rejects(run(31, 31, at, once[32]), /newer than the index/);
  await assert.rejects(build([], { previous: { index_day: DAYS[28] } }), /no state/);
});

test('a retest after a repair counts today, survives a rebuild of the day, and a failed retest changes nothing', async () => {
  const a = addr(14);
  const at = (i) => ({ addresses: [a], entries: [entry(a, i > 29 ? G.slice(i - 29) + 'n'.repeat(i - 29) : G)] });
  const out = await run(29, 32, at);
  assert.equal(reasonOf(out[32], a), 'failing');
  assert.match(out[32].off[0].how_back, /first good test/);
  const days = Array.from({ length: 30 }, (_, k) => dayNo(3 + k));
  const args = { ...at(32), days, payTos: { [a]: 1 }, screen: () => false };
  const back = await buildSellerList({ ...args, previous: out[32], retested: [a] });
  assert.equal(reasonOf(back, a), 'on');
  assert.equal(reasonOf(await buildSellerList({ ...args, previous: back }), a), 'on');
  assert.equal(reasonOf((await run(33, 33, at, back))[33], a), 'on', 'the next failed day is the first one again');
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

test('a retest asks the failed endpoints first and only counts ones that still pay this address on Solana', () => {
  const [a, b] = [1, 2].map(addr);
  const entries = [entry(a, G, { path: 'fine' }), entry(a, 'gnnn', { path: 'broken' }), entry(b, G)];
  assert.deepEqual(endpointsOf(entries, { [a]: 1, [b]: 1 }, a).map((r) => r.url.split('/').pop()), ['broken', 'fine']);
  assert.deepEqual(endpointsOf(entries, {}, a), []);
  assert.equal(endpointsOf(entries, {}, a, { state: { [a]: { first: DAYS[0] } } }).length, 2);
  const ok = { url: 'https://x.example/1', verdict: 'go', networks: [SOLANA], sol_pay_tos: [a] };
  assert.deepEqual(retestVerdict([ok, { url: 'https://x.example/2', verdict: 'no_go' }], a), { good: 1, tested: 2, ok: true });
  assert.equal(retestVerdict([{ ...ok, sol_pay_tos: [b] }], a).ok, false, 'pays someone else now');
  assert.equal(retestVerdict([{ ...ok, networks: [BASE] }], a).ok, false, 'payable on Base only');
  assert.equal(retestVerdict([{ url: 'https://x.example/1', verdict: 'rate_limited' }], a).ok, false);
});
