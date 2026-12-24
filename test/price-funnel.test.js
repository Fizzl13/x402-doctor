'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { visitorsOf, parseKnownAgents, kindOf, summarizeFunnel } = require('../lib/price-funnel');

const known = parseKnownAgents(JSON.stringify({ monitor_agents: 'crawl|monitor|probe', test_agents: 'harness' }));

test('price funnel: kinds of caller', () => {
  assert.equal(kindOf('crawler', known), 'checker');
  assert.equal(kindOf('x402-test-harness/1', known), 'checker');
  assert.equal(kindOf('browser', known), 'browser', 'the log writes browsers as "browser"');
  assert.equal(kindOf('Mozilla/5.0 (iPhone)', known), 'browser');
  assert.equal(kindOf('python-httpx/0.28.1', known), 'client');
  assert.equal(kindOf('x402-doctor-buy-check/1', known), 'own');
  assert.equal(kindOf('fizzl-monitor/smoke', known), 'own');
  assert.equal(kindOf('', known), 'client');
});

test('price funnel: one row per visitor with quotes (count included) and payments; other calls are ignored', () => {
  const s = visitorsOf([
    { visitor: 'a', agent: 'python-httpx/0.28', service: 'doctor', route: 'preflight', quote: true, status: 402 },
    { visitor: 'a', agent: 'python-httpx/0.28', service: 'doctor', route: 'preflight', paid: true, status: 200 },
    { visitor: 'b', agent: 'crawler', service: 'presign', route: 'token', quote: true, count: 7, status: 402 },
    { visitor: 'c', agent: 'node', service: 'ichimoku', route: 'signal', status: 200 }, // free call: not in the funnel
    { agent: 'node', quote: true }, // no visitor: skipped
  ]);
  assert.deepEqual(Object.keys(s.v).sort(), ['a', 'b']);
  assert.deepEqual(s.v.a.slice(0, 2), [1, 1]);
  assert.deepEqual(s.v.b.slice(0, 2), [7, 0]);
  assert.equal(s.agents[s.v.b[2]], 'crawler');
  assert.equal(s.routes[s.v.b[2]]['presign token'], 7);
});

test('price funnel: visitors are merged across files and split by kind, with the share that paid', () => {
  const day1 = visitorsOf([
    { visitor: 'a', agent: 'python-httpx/0.28', service: 'doctor', route: 'preflight', quote: true },
    { visitor: 'b', agent: 'crawler', service: 'presign', route: 'token', quote: true, count: 5 },
    { visitor: 'c', agent: 'browser', service: 'ichimoku', route: 'signal', quote: true },
    { visitor: 'o', agent: 'x402-doctor-buy-check/1', service: 'buy', route: 'buy', quote: true },
  ]);
  const day2 = visitorsOf([
    { visitor: 'a', agent: 'python-httpx/0.28', service: 'doctor', route: 'preflight', paid: true },
    { visitor: 'd', agent: 'node', service: 'doctor', route: 'diagnose', quote: true, count: 3 },
    { visitor: 'e', agent: 'paid-without-quote', service: 'doctor', route: 'diagnose', paid: true },
  ]);
  const old = visitorsOf([{ visitor: 'z', agent: 'node', service: 'doctor', route: 'diagnose', quote: true }]);
  const f = summarizeFunnel([
    { service: 'doctor', date: '2026-10-01', summary: old }, // before the range
    { service: 'doctor', date: '2026-11-03', summary: day1 },
    { service: 'doctor', date: '2026-11-04', summary: day2 },
  ], { known, fromIso: '2026-11-03T00:00:00Z' });
  assert.deepEqual(f.kinds.client, { visitors: 2, quotes: 4, paid_visitors: 1, paid_pct: 50 });
  assert.deepEqual(f.kinds.checker, { visitors: 1, quotes: 5, paid_visitors: 0, paid_pct: 0 });
  assert.deepEqual(f.kinds.browser, { visitors: 1, quotes: 1, paid_visitors: 0, paid_pct: 0 });
  assert.equal(f.own_left_out, 1);
  assert.deepEqual(f.lookers.map((l) => l.agent), ['crawler', 'node', 'browser'], 'never-paid callers, most 402s first');
  assert.deepEqual(f.lookers[1].services, ['doctor']);
  assert.deepEqual(f.client_routes, [{ route: 'doctor preflight', quotes: 1 }, { route: 'doctor diagnose', quotes: 3 }].sort((a, b) => b.quotes - a.quotes));
});

test('price funnel: a visitor that paid from one of our own wallets is ours, whatever its agent is called', () => {
  const ours = parseKnownAgents(JSON.stringify({ own_wallets: ['0x6B0F4651eD42893ab58139938175E4a69f175F25'] }));
  const f = summarizeFunnel([{ service: 'doctor', date: '2026-11-03', summary: visitorsOf([
    { visitor: 'a', agent: 'node', service: 'doctor', route: 'preflight', quote: true },
    { visitor: 'a', agent: 'node', service: 'doctor', route: 'preflight', paid: true, payer: '0x4998D0F55E97598E1711faC4EB196EC318d8e08c' }, // Fizzl Buy's wallet (lib/own-payers.js)
    { visitor: 'b', agent: 'node', service: 'doctor', route: 'preflight', quote: true },
    { visitor: 'b', agent: 'node', service: 'doctor', route: 'preflight', paid: true, payer: '0x6b0f4651ed42893ab58139938175e4a69f175f25' }, // a wallet of known.json
    { visitor: 'c', agent: 'node', service: 'doctor', route: 'preflight', quote: true },
    { visitor: 'c', agent: 'node', service: 'doctor', route: 'preflight', paid: true, payer: '0xabc' },
  ]) }], { known: ours, fromIso: '2026-11-03T00:00:00Z' });
  assert.deepEqual([f.kinds.client.visitors, f.kinds.client.paid_visitors, f.own_left_out], [1, 1, 2]);
});

test('price funnel: a visitor that paid from a known test payer is a checker, not a buyer', () => {
  const known = parseKnownAgents(JSON.stringify({ test_payers: { '0xTester': 'a tester' } })), event = { visitor: 'a', agent: 'node', service: 'doctor', route: 'preflight' };
  const f = summarizeFunnel([{ service: 'doctor', date: '2026-11-03', summary: visitorsOf([{ ...event, quote: true }, { ...event, paid: true, payer: '0xtester' }]) }], { known, fromIso: '2026-11-03T00:00:00Z' });
  assert.deepEqual([f.kinds.client.visitors, f.kinds.checker.paid_visitors], [0, 1]);
});

test('price funnel: an agent, a visitor or a route called "__proto__" is counted like any other and leaves nothing behind', () => {
  const odd = visitorsOf(['__proto__', 'constructor'].flatMap((name) => [{ visitor: name, agent: name, service: name, route: name, quote: true, count: 3 }]));
  const once = () => summarizeFunnel([{ service: 'doctor', date: '2026-11-03', summary: odd }], { known, fromIso: '2026-11-03T00:00:00Z' });
  const first = JSON.stringify(once());
  assert.equal(JSON.stringify(once()), first, 'the same the second time');
  assert.equal(Object.keys(Object.prototype).length, 0);
  assert.deepEqual([once().kinds.client, once().client_routes.length, once().lookers.map((l) => l.services)], [{ visitors: 2, quotes: 6, paid_visitors: 0, paid_pct: 0 }, 2, [['__proto__'], ['constructor']]]);
});
