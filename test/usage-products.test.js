const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { productsOf, productCalls } = require('../lib/usage-products');
const { setupsFunnel } = require('../lib/usage-funnel');

const at = (h, m = 0) => new Date(Date.UTC(2026, 11, 1, h, m)).toISOString();
const file = (...events) => ({ service: events[0].service, date: '2026-12-01', summary: productsOf(events) });

test('product calls: what the Products and Packages parts show, and nothing of the crowd', () => {
  const keep = [
    { t: at(1), service: 'buy', route: 'x402_buy', status: 200, paid: true, usd: 0.02 },
    { t: at(2), service: 'buy', route: 'pick', status: 200 },
    { t: at(3), service: 'exam', route: 'page', status: 200, input: { page: 'home' } },
    { t: at(4), service: 'wallet', route: 'signin', status: 200 },
    { t: at(5), service: 'presign', route: 'token', status: 402, quote: true, agent: 'x402-safe-fetch/0.21.0' },
    { t: at(6), service: 'doctor', route: 'outcome', status: 200 },
  ];
  const leave = [
    { t: at(7), service: 'buy', route: 'buy', status: 402, quote: true, agent: 'node' },
    { t: at(7), service: 'buy', route: 'agent card', status: 200, agent: 'node' },
    { t: at(7), service: 'wallet', route: 'page', status: 200 },
    { t: at(7), service: 'doctor', route: 'diagnose', status: 200, agent: 'presign-guard-other/1' },
    { t: at(7), service: 'ichimoku', route: 'trend', status: 200 },
    null, {}, 5,
  ];
  const { events, all } = productCalls([{ summary: productsOf([...leave, ...keep]) }], { fromIso: at(2) });
  assert.deepEqual(events, keep.slice(1).reverse(), 'newest first, from the start of the range');
  assert.equal(all.length, events.length);
});

test('product calls: the setups funnel counts the same as from every call', () => {
  const setups = (h, m, visitor, more = { status: 402, quote: true, agent: 'node' }) => ({ t: at(h, m), service: 'ichimoku', route: 'setups', visitor, ...more });
  const preview = (h, m, visitor) => ({ t: at(h, m), service: 'ichimoku', route: 'setups_preview', status: 200, visitor, via: 'web' });
  const files = [
    [setups(1, 1, 'a'), preview(1, 10, 'a'), setups(1, 20, 'a'), setups(1, 30, 'b'), preview(1, 40, 'b'), setups(1, 5, 'scan'), setups(1, 6, 'scan'), setups(1, 7, 'scan')],
    [preview(2, 0, 'c'), setups(2, 5, 'c', { status: 200, paid: true, usd: 0.03, agent: 'node' }), setups(2, 6, 'd', { status: 200, paid: true, usd: 0.03 })],
  ];
  const { all, events } = productCalls(files.map((f) => file(...f)), { fromIso: at(0) });
  const funnel = setupsFunnel(all);
  assert.deepEqual(funnel, setupsFunnel(files.flat()));
  assert.deepEqual([funnel.preview_visitors, funnel.saw_price, funnel.paid, funnel.paid_calls_without_preview], [3, 1, 1, 1]);
  assert.equal(all.filter((e) => e.visitor === 'scan').length, 2, 'a scanner takes two lines a file, however often it asks');
  assert.ok(events.every((e) => !e.quote), 'the page gets the calls, not those');
});

test('product calls: the packages are the ones the page knows', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'admin', 'usage.html'), 'utf8');
  const names = /const PACKAGES = \[([^\]]+)\]/.exec(page)[1].match(/[\w-]+/g);
  assert.ok(names.length >= 10);
  for (const n of names) assert.equal(productsOf([{ t: at(1), service: 'doctor', route: 'trust lookup', agent: `${n}/1.0.0` }]).length, 1, n);
});
