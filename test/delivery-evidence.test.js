const test = require('node:test');
const assert = require('node:assert/strict');
const { latestDelivery } = require('../lib/delivery-evidence');

const NOW = Date.parse('2026-11-29T12:00:00Z');

test('latestDelivery: the newest purchase of the last 30 days, from our checks, the spot-buy and other buyers', () => {
  assert.equal(latestDelivery({ now: NOW }), null);
  // Our delivery check: delivered, unless the answer check said it wasn't what was paid for.
  assert.equal(latestDelivery({ own: { date: '2026-11-20T10:00:00Z', result: 'delivered', answer: { delivered: { verdict: 'yes' } } }, now: NOW }).outcome, 'delivered');
  assert.equal(latestDelivery({ own: { date: '2026-11-20T10:00:00Z', result: 'delivered', answer: { delivered: { verdict: 'no' } } }, now: NOW }).outcome, 'not_delivered');
  assert.equal(latestDelivery({ own: { date: '2026-11-20T10:00:00Z', result: 'charged_not_delivered' }, now: NOW }).outcome, 'not_delivered');
  // Not paid (refused before paying): says nothing.
  assert.equal(latestDelivery({ own: { date: '2026-11-20T10:00:00Z', result: 'not_go' }, now: NOW }), null);
  // Older than 30 days: left out.
  assert.equal(latestDelivery({ own: { date: '2026-10-20T10:00:00Z', result: 'delivered' }, now: NOW }), null);
  // The spot-buy: a failure counts only with the seller's own example request.
  assert.equal(latestDelivery({ spot: { date: '2026-11-22', result: 'charged_not_delivered', request: 'plain' }, now: NOW }), null);
  assert.equal(latestDelivery({ spot: { date: '2026-11-22', result: 'charged_not_delivered', request: 'example' }, now: NOW }).outcome, 'not_delivered');
  assert.equal(latestDelivery({ spot: { date: '2026-11-22', result: 'delivered', request: 'plain', answer_check: { delivered: 'yes' } }, now: NOW }).source, 'x402 Doctor spot-buy');
  // Other buyers: listed purchases got an answer; failed did not; request_dependent and quality say nothing.
  const elsewhere = (status) => ({ sources: [{ source: 'OpenClaw', paid_on: '2026-11-25', status, listing: 'https://example.org/r' }] });
  assert.equal(latestDelivery({ elsewhere: elsewhere(null), now: NOW }).outcome, 'delivered');
  assert.equal(latestDelivery({ elsewhere: elsewhere('failing'), now: NOW }).outcome, 'delivered');
  assert.equal(latestDelivery({ elsewhere: elsewhere('failed'), now: NOW }).outcome, 'not_delivered');
  assert.equal(latestDelivery({ elsewhere: elsewhere('request_dependent'), now: NOW }), null);
  assert.equal(latestDelivery({ elsewhere: elsewhere('quality'), now: NOW }), null);
  // The newest wins: a later delivery after an earlier failure.
  const both = latestDelivery({ own: { date: '2026-11-20T10:00:00Z', result: 'charged_not_delivered' }, elsewhere: elsewhere(null), now: NOW });
  assert.deepEqual(both, { outcome: 'delivered', day: '2026-11-25', source: 'OpenClaw', link: 'https://example.org/r' });
  // Same day: our own purchase wins over another buyer's.
  assert.equal(latestDelivery({ own: { date: '2026-11-25T08:00:00Z', result: 'charged_not_delivered' }, elsewhere: elsewhere(null), now: NOW }).source, 'x402 Doctor delivery check');
});
