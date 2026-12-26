// The payment check for other shops on the owner's usage page: lib/usage-pay-once.js puts the usage log (looks, prices, payments)
// next to the orders as they stand (book() in lib/pay-once-orders.js).
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { payOnceOf, summarizePayOnce, MAX_SHOPS_PER_FILE } = require('../lib/usage-pay-once');
const { parseKnown } = require('../lib/usage-payments');
const { createPayOnceOrders } = require('../lib/pay-once-orders');
const { createDeliveryResults } = require('../lib/delivery-results');
const { memoryStore } = require('../lib/delivery-checks');
const { describeDoctorCall } = require('../server');

const NOW = Date.parse('2026-12-28T12:00:00Z'), ago = (hours) => new Date(NOW - hours * 3600e3).toISOString(), FROM = ago(48);
const known = parseKnown(JSON.stringify({ own_wallets: ['0xOurs'], test_payers: { '0xTest': 'a tester' } }));
const look = (t, url, result) => ({ t, route: 'payment check look', status: 200, input: { url }, result });
const paid = (t, id, { usd = 1.01, payer = '0xBuyer', url = 'https://a.example/x', tx = `tx-${t}`, sealed = false } = {}) => ({ t, route: 'payment check', status: 200, paid: true, usd, payer, tx, network: 'base', input: { url }, result: sealed ? { status: 200 } : { status: 'awaiting_payment', id } });
// The reader hands over only what is in the range (exact).
const sum = (events, book) => summarizePayOnce([{ summary: payOnceOf(events.filter((e) => e.t >= FROM), { service: 'doctor' }) }], { book, known, fromIso: FROM, now: NOW });
const book = (orders, more = {}) => ({ open: true, daily_max: 10, taken_today: 3, complete: true, orders, ...more });
const done = (id, t, result) => ({ id, url: 'https://a.example/x', queued_at: t, state: 'done', result: { id, price_usd: 0.01, ...result } });

test('looks per shop; the prices shown (a bot counts per hour), the payments that failed, and the requests refused before paying', () => {
  const quote = (more) => ({ t: ago(4), route: 'payment check', status: 402, quote: true, ...more }), refused = (status) => ({ t: ago(4), route: 'payment check', status, input: { url: 'https://a.example/x' }, result: { error: 'no' } });
  const events = [
    look(ago(5), 'https://a.example/x', { ready: false, missing: 'no_file' }), look(ago(2), 'https://a.example/y', { ready: true }), look(ago(3), 'not a url', { error: 'url is not a valid URL' }),
    // An answer that isn't about the shop says nothing about it: asked too often, or the shop couldn't be looked at.
    { ...look(ago(1), 'https://a.example/x', { error: 'at most 20 of these an hour' }), status: 429 }, { ...look(ago(1.5), 'https://a.example/x', { error: 'timeout' }), status: 502 },
    { ...look(ago(1), 'https://b.example/x', { error: 'timeout' }), status: 502 },
    look(ago(60), 'https://old.example/', { ready: true }),
    quote({ count: 7 }), quote({ input: {} }), quote({ payment_failed: true, reason: 'insufficient_funds' }),
    refused(400), refused(503), refused(404), // 404: closed
    { t: ago(4), route: 'delivery check', status: 200, paid: true, usd: 0.25 },
  ];
  const s = sum(events, book([]));
  assert.deepEqual([s.looks, s.prices, s.failed, s.refused, s.orders.total], [{ total: 5, ready: 1, shops: 2 }, 8, 1, 2, 0]);
  assert.deepEqual(s.lookers.map((x) => [x.host, x.looks, x.ready, x.missing, x.last]), [['b.example', 1, null, null, ago(1)], ['a.example', 3, true, null, ago(1.5)]]);
  assert.equal(payOnceOf(events, { service: 'presign' }).looks, 0);
  // Over files, whichever comes first, the newest look at the shop counts.
  const files = [[events[0]], [events[1]]].map((e) => ({ summary: payOnceOf(e) }));
  for (const list of [files, [...files].reverse()]) assert.deepEqual(summarizePayOnce(list, { book: null, known, fromIso: FROM, now: NOW }).lookers.map((x) => [x.looks, x.ready, x.missing, x.last]), [[2, true, null, ago(2)]]);
});

test('a flood of looks hides no payment and is not kept', () => {
  const flood = Array.from({ length: 3000 }, (_, i) => look(ago(3), `https://h${i}.example/`, { ready: false, missing: 'no_file' }));
  const summary = payOnceOf([...flood, paid(ago(2), 'a1')]);
  assert.deepEqual([summary.looks, summary.shops.length, summary.paid.length], [3000, MAX_SHOPS_PER_FILE, 1]);
});

test('orders: what came in and from whom, what the shops charged, and the results', () => {
  const s = sum([paid(ago(5), 'a1'), paid(ago(4), 'b2', { payer: '0xOurs' }), paid(ago(3), 'c3', { payer: '0xTest', usd: 1.1 }), paid(ago(2), 'd4'), paid(ago(1), 'e5')], book([
    { id: 'e5', url: 'https://a.example/x', queued_at: ago(1), state: 'queued', result: null },
    done('d4', ago(2), { result: 'not_run', reason: 'answers 404' }),
    done('c3', ago(3), { result: 'incomplete', charged_times: null }),
    done('b2', ago(4), { result: 'fail', charged_times: 2, steps: [{ step: 'again', ok: false }, { step: 'used', ok: null }], transactions: ['0x1', '0x2'] }),
    done('a1', ago(5), { result: 'pass', charged_times: 1, steps: [{ step: 'again', ok: true }] }),
  ]));
  assert.deepEqual(s.orders, { total: 5, earlier: 0, going: 1, results: { pass: 1, fail: 1, incomplete: 1, not_run: 1 } });
  assert.deepEqual([s.income, s.cost, s.attention, s.taken_today], [{ outside: 3.03, all: 5.14, unknown: 0 }, { usd: 0.03, unknown: 1 }, 0, 3]);
  assert.deepEqual(s.list.map((o) => [o.id, o.who, o.result, o.charged_times, o.cost_usd, o.wrong.join()]), [['e5', 'outside', null, null, 0, ''], ['d4', 'outside', 'not_run', null, 0, ''], ['c3', 'test', 'incomplete', null, null, ''], ['b2', 'own', 'fail', 2, 0.02, 'again'], ['a1', 'outside', 'pass', 1, 0.01, '']]);
});

test('one payment is one order: a sealed answer names no order, and an answer fetched again is logged as paid again', () => {
  const open = (id, tx) => ({ id, url: 'https://a.example/x', queued_at: ago(3), state: 'queued', payment_tx: tx, result: null });
  const s = sum([paid(ago(2.9), null, { tx: '0xs', sealed: true }), paid(ago(2), null, { tx: '0xs', sealed: true }), paid(ago(2.8), 'p1', { tx: '0xp' }), paid(ago(2), 'p1', { tx: '0xp' })], book([open('s1', '0xs'), open('p1', '0xp')]));
  assert.deepEqual([s.orders.total, s.income.all, s.attention, s.list.map((o) => o.paid_usd)], [2, 2.02, 0, [1.01, 1.01]]);
  // Whichever of the two names it, also when the order no longer knows its transaction.
  for (const ids of [['a1', null], [null, 'a1']]) {
    const r = sum(ids.map((id, i) => paid(ago(3 - i), id, { tx: '0xa', sealed: !id })), book([done('a1', ago(3), { result: 'pass', charged_times: 1 })]));
    assert.deepEqual([r.orders.total, r.income.all, r.attention], [1, 1.01, 0]);
  }
  // Not in the log (yet): said, not counted as nothing.
  assert.deepEqual(sum([], book([open('n1', '0xn')])).income, { outside: 0, all: 0, unknown: 1 });
});

test('what needs a look: an order nobody works on, one that waits for us, and a payment without an order', () => {
  const o = (id, state, hours, since) => ({ id, url: 'https://a.example/x', queued_at: ago(hours), state, ...(since && { since: ago(since) }), result: null });
  const s = sum([paid(ago(1), 'gone')], book([o('q1', 'queued', 4), o('q2', 'queued', 2), o('r1', 'running', 9, 4), o('r2', 'running', 9, 1), o('w1', 'waiting', 20, 1), o('w2', 'waiting', 20, 5), o('u1', 'ours', 4), o('u2', 'ours', 1)]));
  assert.deepEqual(s.list.filter((x) => x.late || x.state === 'lost').map((x) => x.id).sort(), ['gone', 'q1', 'r1', 'u1', 'w2']);
  assert.deepEqual([s.attention, s.orders.going], [5, 8]);
  // Paid a moment ago, or the orders can't be read: then it isn't called lost.
  assert.equal(sum([paid(ago(0.05), 'new')], book([])).attention, 0);
  for (const away of [book([], { complete: false }), { error: 'down' }, null, undefined]) {
    const r = sum([paid(ago(1), 'x1')], away);
    assert.deepEqual([r.attention, r.complete, r.list[0].state, r.income.outside], [0, false, 'unknown', 1.01]);
  }
  // Redis keeps a transaction for 30 days: after that a payment that names no order proves nothing, and one that does still does.
  const old = (id) => summarizePayOnce([{ summary: payOnceOf([paid(ago(24 * 40), id)]) }], { book: book([]), known, fromIso: ago(24 * 90), now: NOW });
  assert.deepEqual([old(null).attention, old('x1').attention], [0, 1]);
  // Not done yet: shown also when it was ordered before the range, and first, however many newer ones there are.
  const many = Array.from({ length: 60 }, (_, i) => done(`n${i}`, ago(1), { result: 'pass', charged_times: 1 }));
  const long = sum([], book([...many, o('stuck', 'queued', 70), o('unread', 'unknown', 70)]));
  assert.deepEqual([long.list.length, long.list[0].id, long.attention, long.orders.total, long.orders.earlier, long.income.unknown], [50, 'stuck', 1, 61, 1, 60]);
  // How it stands couldn't be read: that is no reason for an alarm.
  assert.deepEqual([sum([], book([o('unread', 'unknown', 20)])).attention, sum([], book([o('unread', 'unknown', 20)])).orders.going], [0, 0]);
  // Ordered just before the range, paid in it; and an older one that is over.
  assert.deepEqual(sum([paid(ago(47.9), 'edge')], book([o('edge', 'waiting', 48.1), done('older', ago(70), { result: 'pass', charged_times: 1 })])).list.map((x) => x.id), ['edge']);
});

test('the book of orders: Redis and the results branch together, unpaid ones left out', async () => {
  const store = memoryStore(), at = ago(1), index = { results: { d: { id: 'd', url: 'https://a.example/d', queued_at: ago(3), result: 'pass' } }, started: { d: ago(3), r: ago(0.5) }, waiting: { w: ago(0.2), u: ago(0.1) }, unready: { w: ago(9) } };
  let file = async () => Response.json(index);
  const make = (st = store) => createPayOnceOrders({ express, store: st, results: createDeliveryResults({ url: 'https://results', fetchImpl: () => file() }), open: true }).book();
  for (const id of ['d', 'r', 'w', 'u', 'q']) await store.add({ id, payment_tx: `0x${id}`, url: `https://a.example/${id}`, queued_at: id === 'd' ? ago(3) : at, settled: true });
  await store.add({ id: 'unpaid', url: 'https://a.example/u', queued_at: at, settled: false });
  const b = await make();
  assert.deepEqual([b.open, b.daily_max, b.taken_today, b.complete], [true, 10, 6, true], 'an order whose payment is not settled holds a place too');
  assert.deepEqual(b.orders.map((o) => o.payment_tx).sort(), ['0xd', '0xq', '0xr', '0xu', '0xw']);
  assert.deepEqual(Object.fromEntries(b.orders.map((o) => [o.id, [o.state, o.since ?? null]])), { d: ['done', null], r: ['running', index.started.r], w: ['waiting', index.waiting.w], u: ['ours', null], q: ['queued', null] });
  file = async () => new Response('', { status: 404 }); // no order was ever done
  assert.deepEqual([(await make()).complete, (await make()).orders.map((o) => o.state)], [true, Array(5).fill('queued')]);
  file = async () => new Response('', { status: 500 });
  const unread = await make();
  assert.deepEqual([unread.complete, unread.orders.map((o) => o.state)], [false, Array(5).fill('unknown')], 'each may be done');
  file = async () => Response.json(index);
  const away = await make({ ready: false });
  assert.deepEqual([away.complete, away.orders.map((o) => o.id)], [false, ['d']]);
});

test('what the usage log keeps of these calls: what a shop is missing, and the order also when its answer is sealed', () => {
  const req = (path) => ({ method: 'GET', path, query: { url: 'https://a.example/x' }, headers: {} });
  const seen = describeDoctorCall(req('/api/v1/pay-once/look'), { statusCode: 200, locals: {} }, { ready: false, problems: [{ code: 'no_file', message: 'x' }, { code: 'other_price', message: 'y' }] });
  assert.deepEqual([seen.route, seen.result.ready, seen.result.missing], ['payment check look', false, 'no_file, other_price']);
  assert.equal(describeDoctorCall(req('/api/v1/pay-once'), { statusCode: 200, locals: { afterPaid: { payOnce: 'abcdefghij' } } }, { sealed: {} }).result.id, 'abcdefghij');
});
