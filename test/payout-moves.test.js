// The count of payout addresses that change (scripts/payout-moves.js), on small day files made up here.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main } = require('../scripts/payout-moves');

const B = 'eip155:8453', P = 'eip155:137';
const folder = (days) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-moves-'));
  for (const [day, rows] of Object.entries(days)) fs.writeFileSync(path.join(dir, `trust-records-${day}.ndjson.gz`), zlib.gzipSync(rows.map(([u, pt]) => JSON.stringify([u, pt ? { h: 'g', v: 'go', c: [], pt } : { h: '-', v: 'error' }])).join('\n') + '\n'));
  return dir;
};
const d = (n) => new Date(Date.UTC(2026, 10, 10 + n)).toISOString().slice(0, 10);

test('payout moves: what is a move and what is not', async () => {
  const dir = folder({
    [d(1)]: [['https://a.com/1', { [B]: 'x1' }], ['https://a.com/2', { [B]: 'x1' }], ['https://b.com/1', { [B]: 'y1' }], ['https://c.com/1', { [B]: 'z1' }]],
    [d(2)]: [['https://a.com/1', { [B]: 'x2' }], ['https://a.com/2', { [B]: 'x2', [P]: 'x9' }], ['https://b.com/1', null], ['https://c.com/1', { [P]: 'z2' }]], // a moves as a whole, a new network is no move, b is away, c left Base
    [d(3)]: [['https://a.com/1', { [B]: 'x2' }], ['https://a.com/2', { [B]: 'x2', [P]: 'x9' }], ['https://b.com/1', { [B]: 'y2' }], ['https://c.com/1', { [B]: 'z1', [P]: 'z2' }]], // b came back with another address
  });
  const r = await main([dir]);
  assert.deepEqual([r.from, r.to, r.days, r.endpoints, r.sites], [d(1), d(3), 3, 4, 3]);
  assert.deepEqual([r.same_address, r.moved, r.new_address_often, r.moves, r.moved_once], [1, 2, 0, 2, 2]);
  assert.deepEqual(r.sites_with_several_endpoints, { moves: 1, all_at_once: 1, a_part: 0, one_alone: 0, one_alone_three_or_more_stayed: 0 });
  assert.equal(r.most_endpoints_in_one_move, 2);
  // a and c: two site-days each, b one; two moves
  assert.equal(r.per_1000_site_weeks.all, 2800);
  const part = await main([dir, d(1), d(2)]); assert.deepEqual([part.days, part.moves], [2, 1]);
});

test('payout moves: one alone, a part, a new site, and a seller that gives a new address every day', async () => {
  const days = {};
  for (let n = 1; n <= 30; n++) {
    const rows = [['https://pay.often.com/1', { [B]: `o${n}` }]];
    for (let i = 1; i <= 4; i++) rows.push([`https://shop.com/${i}`, { [B]: i === 1 && n >= 5 ? 's2' : i <= 2 && n >= 9 ? 's3' : 's1' }]);
    if (n >= 10) rows.push(['https://late.com/1', { [B]: n >= 15 ? 'l2' : 'l1' }]);
    if (n === 20) rows[1] = ['https://shop.com/1', { [B]: 's4' }], rows[2] = ['https://shop.com/2', { [B]: 's4' }];
    if (n > 20) rows[1] = ['https://shop.com/1', { [B]: 's4' }], rows[2] = ['https://shop.com/2', { [B]: 's4' }];
    days[d(n)] = rows;
  }
  const r = await main([folder(days)]);
  assert.deepEqual([r.sites, r.same_address, r.moved, r.new_address_often], [3, 0, 2, 1]);
  assert.deepEqual(r.sites_with_several_endpoints, { moves: 3, all_at_once: 0, a_part: 1, one_alone: 2, one_alone_three_or_more_stayed: 2 });
  assert.deepEqual(r.seen_the_whole_time, { sites: 2, moved: 1, new_address_often: 1 });
  assert.equal(r.per_1000_site_weeks.there_since_the_first_day, 724.1); // three moves of shop.com in 29 days; the seller that always moves is left out
  assert.equal(r.per_1000_site_weeks.first_week_of_a_later_site, 1000); // one move of late.com in its first seven days
});

test('payout moves: it says what it needs', async () => {
  await assert.rejects(main([]), /usage: node scripts\/payout-moves\.js/);
  await assert.rejects(main([folder({})]), /no day files/);
});
