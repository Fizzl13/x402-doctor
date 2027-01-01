// The count of payout addresses that change (scripts/payout-moves.js), on small day files made up here.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main } = require('../scripts/payout-moves');

const B = 'eip155:8453', P = 'eip155:137';
const d = (n) => new Date(Date.UTC(2026, 10, 10 + n)).toISOString().slice(0, 10);
const name = (day) => `trust-records-${day}.ndjson`;
// days: { day: [[endpoint, prints, last letter of h = 'g'], ...] }
const text = (rows) => rows.map(([u, pt, h = 'g']) => JSON.stringify([u, { h: `gg${h}`, v: 'go', c: [], ...(pt ? { pt } : {}) }])).join('\n') + '\n';
const folder = (days) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-moves-'));
  for (const [day, rows] of Object.entries(days)) fs.writeFileSync(path.join(dir, `${name(day)}.gz`), zlib.gzipSync(text(rows)));
  return dir;
};
// n days of the same rows, changed per day by a function
const run = (n, rows) => folder(Object.fromEntries(Array.from({ length: n }, (_, i) => [d(i + 1), rows(i + 1)])));

test('what is a move and what is not', async () => {
  const r = await main([folder({
    [d(1)]: [['https://a.com/1', { [B]: 'x1' }], ['https://a.com/2', { [B]: 'x1' }], ['https://b.com/1', { [B]: 'y1' }], ['https://c.com/1', { [B]: 'z1' }]],
    [d(2)]: [['https://a.com/1', { [B]: 'x2' }], ['https://a.com/2', { [B]: 'x2', [P]: 'x9' }], ['https://c.com/1', { [P]: 'z2' }]], // a moves as a whole, a new network is no move, b is away, c left Base
    [d(3)]: [['https://a.com/1', { [B]: 'x2' }], ['https://a.com/2', { [B]: 'x2', [P]: 'x9' }], ['https://b.com/1', { [B]: 'y2' }], ['https://c.com/1', { [B]: 'z1', [P]: 'z2' }]], // b came back with another address
  })]);
  assert.deepEqual([r.from, r.to, r.days, r.endpoints, r.sites], [d(1), d(3), 3, 4, 3]);
  assert.deepEqual([r.same_address, r.moved, r.new_address_often, r.moves, r.moved_once], [1, 2, 0, 2, 2]);
  assert.deepEqual([r.sites_with_several_endpoints.moves, r.sites_with_several_endpoints.all_at_once], [1, 1]);
  assert.equal(r.per_1000_site_weeks.all, 2800); // a and c were there three days, b two: five days to compare, two moves
});

test('a fingerprint of ten characters and the longer one of the same address are one address', async () => {
  const [a, b] = ['a'.repeat(32), `${'a'.repeat(10)}${'b'.repeat(22)}`], c = 'c'.repeat(32), old = (x) => x.slice(0, 10), row = (x) => [['https://a.com/1', { [B]: x }]];
  const same = await main([folder({ [d(1)]: row(old(a)), [d(2)]: row(a), [d(3)]: row(a) })]);
  assert.deepEqual([same.same_address, same.moves], [1, 0]);
  const back = await main([folder({ [d(1)]: row(a), [d(2)]: row(c), [d(3)]: row(a) })]);
  assert.deepEqual([back.moves, back.moves_to_an_address_the_site_already_had], [2, 1]);
  const other = await main([folder({ [d(1)]: row(old(a)), [d(2)]: row(c), [d(3)]: row(a), [d(4)]: row(b) })]);
  assert.deepEqual([other.moves, other.moves_to_an_address_the_site_already_had], [3, 2], 'to c, back to a, and to one that only begins like a');
});

test('a day without a test says nothing: the record keeps the address of before', async () => {
  const untested = (h) => main([folder({
    [d(1)]: [['https://a.com/1', { [B]: 'x1' }]],
    [d(2)]: [['https://a.com/1', { [B]: 'x1' }, h], ['https://never.com/1', { [B]: 'n1' }, h]],
    [d(3)]: [['https://a.com/1', { [B]: 'x2' }, 'c']],
  })]);
  for (const h of ['-', 'n', 'x']) {
    const r = await untested(h);
    assert.deepEqual([r.sites, r.moves, r.seen_on_one_day], [1, 1, 0], h);
    assert.equal(r.per_1000_site_weeks.all, 7000, h); // one move on the one day that could be compared
  }
});

test('endpoints count per site, and the one that moves alone is told apart', async () => {
  // shop.com: three endpoints on two hosts and one without https:// in front; they are one seller
  const shop = (one, two, three, four) => [['https://api.shop.com/1', { [B]: one }], ['https://www.shop.com/2', { [B]: two }], ['shop.com/3', { [B]: three }], ['https://shop.com/4', { [B]: four }]];
  const r = await main([run(6, (n) => [
    ...(n === 1 ? shop('a', 'a', 'b', 'a') : n === 2 ? shop('b', 'a', 'b', 'a') : n === 3 ? shop('b', 'NEW', 'b', 'a') : n === 4 ? shop('b', 'NEW', 'c', 'c') : shop('e', 'e', 'e', 'e')),
    ['https://three.com/1', { [B]: n < 3 ? 't' : 'u' }], ['https://three.com/2', { [B]: 't' }], ['https://three.com/3', { [B]: 't' }], // one of three: two stayed
  ])]);
  assert.deepEqual([r.sites, r.endpoints, r.moved, r.moves], [2, 7, 2, 5]);
  assert.deepEqual(r.sites_with_several_endpoints, {
    moves: 5, all_at_once: 1, a_part: 1, one_alone: 3, one_alone_three_or_more_stayed: 2,
    one_alone_to_an_address_new_to_the_site: 2, one_alone_to_a_new_address_three_or_more_stayed: 1, // on day 2 it went to an address shop.com had already
  });
  assert.equal(r.moves_to_an_address_the_site_already_had, 1);
  assert.equal(r.most_endpoints_in_one_move, 4);
});

test('an endpoint that is new that day did not stay', async () => {
  const r = await main([folder({
    [d(1)]: [1, 2, 3].map((i) => [`https://a.com/${i}`, { [B]: 'x1' }]),
    [d(2)]: [1, 2, 3, 4].map((i) => [`https://a.com/${i}`, { [B]: i === 1 ? 'x2' : 'x1' }]), // two stayed, the fourth is new
  })]);
  assert.deepEqual([r.sites_with_several_endpoints.one_alone, r.sites_with_several_endpoints.one_alone_three_or_more_stayed, r.most_endpoints_in_one_move], [1, 0, 1]);
});

test('a seller that gives a new address on 20 days or more is counted apart, with its network', async () => {
  const moving = (times) => run(30, (n) => [['https://pay.often.com/1', { [B]: `o${Math.min(n, times + 1)}`, [P]: 'same' }]]);
  const often = await main([await moving(20)]);
  assert.deepEqual([often.new_address_often, often.moved, often.moves, often.per_1000_site_weeks.all], [1, 0, 0, null]);
  assert.deepEqual(often.often, [{ days_with_a_move: 20, of_days: 29, moves_per_network: { [B]: 20 } }]);
  const less = await main([await moving(19)]);
  assert.deepEqual([less.new_address_often, less.moved, less.moves, less.moved_once], [0, 1, 19, 0]);
});

test('new sellers, sellers of the first day, and who was there the whole time', async () => {
  const dir = run(30, (n) => [
    ['https://first.com/1', { [B]: n >= 15 ? 'f2' : 'f1' }],
    ...(n >= 10 ? [['https://late.com/1', { [B]: n >= 18 ? 'l3' : n >= 17 ? 'l2' : 'l1' }]] : []), // moves on its 7th and 8th day after the first
    ...(n >= 3 ? [['https://almost.com/1', { [B]: 'a' }]] : []), // 28 of the 30 days
    ...(n >= 4 ? [['https://short.com/1', { [B]: 's' }]] : []), // 27
    ...(n === 30 ? [['https://today.com/1', { [B]: 't' }]] : []),
  ]);
  const r = await main([dir]);
  assert.deepEqual(r.seen_the_whole_time, { sites: 2, same_address: 1, moved: 1, new_address_often: 0 });
  assert.equal(r.seen_on_one_day, 1);
  assert.equal(r.per_1000_site_weeks.there_since_the_first_day, 241.4); // one move in 29 days
  assert.equal(r.per_1000_site_weeks.first_week_of_a_later_site, 333.3); // one of late.com's two moves, in three times seven days
  // from and to: the days outside are not read
  const part = await main([dir, d(16), d(17)]);
  assert.deepEqual([part.from, part.to, part.days, part.moves], [d(16), d(17), 2, 1]);
});

test('a day that is there packed and unpacked counts once, and it says what is wrong', async () => {
  const dir = folder({ [d(1)]: [['https://a.com/1', { [B]: 'x1' }]], [d(2)]: [['https://a.com/1', { [B]: 'x2' }]] });
  fs.writeFileSync(path.join(dir, name(d(2))), text([['https://a.com/1', { [B]: 'x2' }]]));
  const r = await main([dir]);
  assert.deepEqual([r.days, r.moves, r.per_1000_site_weeks.all], [2, 1, 7000]);
  fs.writeFileSync(path.join(dir, name(d(3))), '["https://a.com/1", {"h":\n');
  await assert.rejects(main([dir]), /trust-records-2026-11-13\.ndjson has a line that is no JSON/);
  await assert.rejects(main([]), /usage: node scripts\/payout-moves\.js/);
  await assert.rejects(main([folder({})]), /no day files/);
});
