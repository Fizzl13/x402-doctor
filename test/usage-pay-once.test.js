// The payment check for other shops on the owner's usage page: lib/usage-pay-once.js puts the usage log (looks, prices, payments)
// next to the orders as they stand (book() in lib/pay-once-orders.js).
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { payOnceOf, summarizePayOnce } = require('../lib/usage-pay-once');
const { parseKnown } = require('../lib/usage-payments');
const { createPayOnceOrders } = require('../lib/pay-once-orders');
const { createDeliveryResults } = require('../lib/delivery-results');
const { memoryStore } = require('../lib/delivery-checks');

const NOW = Date.parse('2026-12-28T12:00:00Z'), ago = (hours) => new Date(NOW - hours * 3600e3).toISOString(), FROM = ago(48);
const known = parseKnown(JSON.stringify({ own_wallets: ['0xOurs'], test_payers: { '0xTest': 'a tester' } }));
const look = (t, url, result) => ({ t, route: 'payment check look', status: 200, input: { url }, result });
const paid = (t, id, { usd = 1.01, payer = '0xBuyer', url = 'https://a.example/x' } = {}) => ({ t, route: 'payment check', status: 200, paid: true, usd, payer, network: 'base', input: { url }, result: { status: 'awaiting_payment', id } });
const sum = (events, book) => summarizePayOnce([{ summary: payOnceOf(events, { service: 'doctor' }) }], { book, known, fromIso: FROM, now: NOW });
const book = (orders, more = {}) => ({ open: true, daily_max: 10, complete: true, orders, ...more });
const done = (id, t, result) => ({ id, url: 'https://a.example/x', queued_at: t, state: 'done', result: { id, price_usd: 0.01, ...result } });

test('looks per shop, the prices shown (a bot counts per hour) and the requests refused before paying', () => {
  const events = [
    look(ago(5), 'https://a.example/x', { ready: false, missing: 'no_file' }), look(ago(2), 'https://a.example/y', { ready: true }), look(ago(3), 'not a url', { error: 'url is not a valid URL' }),
    look(ago(60), 'https://old.example/', { ready: true }),
    { t: ago(4), route: 'payment check', status: 402, quote: true, count: 7 }, { t: ago(4), route: 'payment check', status: 402, quote: true, input: {} },
    { t: ago(4), route: 'payment check', status: 400, input: { url: 'https://a.example/x' }, result: { error: 'no' } },
    { t: ago(4), route: 'delivery check', status: 200, paid: true, usd: 0.25 },
  ];
  const s = sum(events, book([]));
  assert.deepEqual([s.looks, s.prices, s.refused, s.orders.total], [{ total: 3, ready: 1, shops: 2 }, 8, 1, 0]);
  assert.deepEqual(s.lookers.map((x) => [x.host, x.looks, x.ready, x.missing]), [['a.example', 2, true, null], [null, 1, false, 'url is not a valid URL']], 'the newest look says how a shop stands');
  assert.deepEqual(payOnceOf(events, { service: 'presign' }), []);
});

test('orders: what came in and from whom, what the shops charged, and the results', () => {
  const s = sum([paid(ago(5), 'a1'), paid(ago(4), 'b2', { payer: '0xOurs' }), paid(ago(3), 'c3', { payer: '0xTest', usd: 1.1 }), paid(ago(2), 'd4'), paid(ago(1), 'e5')], book([
    { id: 'e5', url: 'https://a.example/x', queued_at: ago(1), state: 'queued', result: null },
    done('d4', ago(2), { result: 'not_run', reason: 'answers 404' }),
    done('c3', ago(3), { result: 'incomplete', charged_times: null }),
    done('b2', ago(4), { result: 'fail', charged_times: 2, steps: [{ step: 'again', ok: false }, { step: 'used', ok: null }], transactions: ['0x1', '0x2'] }),
    done('a1', ago(5), { result: 'pass', charged_times: 1, steps: [{ step: 'again', ok: true }] }),
  ]));
  assert.deepEqual(s.orders, { total: 5, today: 5, going: 1, results: { pass: 1, fail: 1, incomplete: 1, not_run: 1 } });
  assert.deepEqual([s.income, s.cost, s.attention], [{ outside: 3.03, all: 5.14 }, { usd: 0.03, unknown: 1 }, 0]);
  assert.deepEqual(s.list.map((o) => [o.id, o.who, o.result, o.charged_times, o.cost_usd, o.wrong.join()]), [['e5', 'outside', null, null, 0, ''], ['d4', 'outside', 'not_run', null, 0, ''], ['c3', 'test', 'incomplete', null, null, ''], ['b2', 'own', 'fail', 2, 0.02, 'again'], ['a1', 'outside', 'pass', 1, 0.01, '']]);
});

test('what needs a look: an order that stands still, and a payment without an order', () => {
  const o = (id, state, hours, since) => ({ id, url: 'https://a.example/x', queued_at: ago(hours), state, ...(since && { since: ago(since) }), result: null });
  const s = sum([paid(ago(1), 'gone')], book([o('q1', 'queued', 4), o('q2', 'queued', 2), o('r1', 'running', 9, 4), o('r2', 'running', 9, 1), o('w1', 'waiting', 20, 20)]));
  assert.deepEqual(s.list.filter((x) => x.late || x.state === 'lost').map((x) => x.id), ['gone', 'q1', 'r1']);
  assert.equal(s.attention, 3);
  // Paid a moment ago, or the orders can't be read: then it isn't called lost.
  assert.equal(sum([paid(ago(0.05), 'new')], book([])).attention, 0);
  for (const away of [book([], { complete: false }), { error: 'down' }, null, undefined]) {
    const r = sum([paid(ago(1), 'x1')], away);
    assert.deepEqual([r.attention, r.complete, r.list[0].state, r.income.outside], [0, false, 'unknown', 1.01]);
  }
  // Ordered just before the range, paid in it; and an older one that is over.
  assert.deepEqual(sum([paid(ago(47.9), 'edge')], book([o('edge', 'waiting', 48.1), done('older', ago(70), { result: 'pass', charged_times: 1 })])).list.map((x) => x.id), ['edge']);
});

test('the book of orders: Redis and the results branch together, unpaid ones left out', async () => {
  const store = memoryStore(), at = ago(1), index = { results: { d: { id: 'd', url: 'https://a.example/d', queued_at: ago(3), result: 'pass' } }, started: { d: ago(3), r: ago(0.5) }, waiting: { w: ago(0.2) }, unready: { w: ago(9) } };
  let file = async () => Response.json(index);
  const make = (st = store) => createPayOnceOrders({ express, store: st, results: createDeliveryResults({ url: 'https://results', fetchImpl: () => file() }), open: true }).book();
  for (const id of ['d', 'r', 'w', 'q']) await store.add({ id, url: `https://a.example/${id}`, queued_at: id === 'd' ? ago(3) : at, settled: true });
  await store.add({ id: 'unpaid', url: 'https://a.example/u', queued_at: at, settled: false });
  const b = await make();
  assert.deepEqual([b.open, b.daily_max, b.complete], [true, 10, true]);
  assert.deepEqual(Object.fromEntries(b.orders.map((o) => [o.id, [o.state, o.since ?? null]])), { d: ['done', null], r: ['running', index.started.r], w: ['waiting', index.unready.w], q: ['queued', null] });
  file = async () => new Response('', { status: 404 }); // no order was ever done
  assert.deepEqual([(await make()).complete, (await make()).orders.map((o) => o.state)], [true, ['queued', 'queued', 'queued', 'queued']]);
  file = async () => new Response('', { status: 500 });
  assert.equal((await make()).complete, false);
  file = async () => Response.json(index);
  const away = await make({ ready: false });
  assert.deepEqual([away.complete, away.orders.map((o) => o.id)], [false, ['d']]);
});
