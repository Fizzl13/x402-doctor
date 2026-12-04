// The Bazaar index keeps each origin once and a route as its path under that origin (lib/bazaar-index.js, 4 Dec 2026):
// the answers stay as before.
const test = require('node:test');
const assert = require('node:assert');
const { createBazaarIndex } = require('../lib/bazaar-index');

const item = (resource, payTo, extra = {}) => ({ resource, accepts: [{ payTo }], quality: { l30DaysTotalCalls: 3, l30DaysUniquePayers: 2, lastCalledAt: new Date().toISOString() }, ...extra });
const fake = (items) => async () => ({ ok: true, json: async () => ({ items }) });

test('lookup, listings, siteListing and size answer as with the old store', async () => {
  const items = [
    item('https://api.seller.ai/v1/price/', '0xABC'),
    item('https://api.seller.ai/v1/price/:pair', '0xabc'),
    item('https://api.seller.ai/v1/other?x=1', '0xabc'),
    item('https://old.seller.ai/v1/price', '0xAbC'),
    item('https://farm.example/a', '0xdef'),
    item('not a url', '0xdef'),
  ];
  const bz = createBazaarIndex({ fetchImpl: fake(items) });
  await bz.refresh();
  assert.equal(bz.size(), 5);
  assert.deepEqual(await bz.lookup('https://api.seller.ai/v1/price'), { resource: true, origin: true });
  assert.deepEqual(await bz.lookup('https://api.seller.ai/v1/price/?q=1'), { resource: true, origin: true });
  assert.deepEqual(await bz.lookup('https://api.seller.ai/v1/nope'), { resource: false, origin: true });
  assert.deepEqual(await bz.lookup('https://unknown.example/v1/price'), { resource: false, origin: false });
  const l = await bz.listings('https://api.seller.ai/v1/price/BTC', ['0xABC']);
  assert.equal(l.here, true);
  assert.deepEqual(l.elsewhere, []);
  const moved = await bz.listings('https://api.seller.ai/v1/price', ['0xabc']);
  assert.deepEqual(moved.elsewhere, ['https://old.seller.ai']);
  assert.ok(moved.last_settled);
  assert.equal((await bz.siteListing('api.seller.ai')).routes, 4);
  assert.deepEqual(bz.siteCalls().top.map((r) => r.route).sort(), ['https://api.seller.ai/v1/other', 'https://api.seller.ai/v1/price', 'https://api.seller.ai/v1/price/:pair', 'https://farm.example/a', 'https://old.seller.ai/v1/price']);
});
