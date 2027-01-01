// Spot-buy sample (lib/spot-buy.js): candidate selection, and a whole run against local sellers paid with the
// real x402 client (payments signed offline with a throwaway key; the "chain" is a counter). No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { wrapFetchWithPayment, x402Client } = require('@x402/fetch');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createSanctions } = require('../lib/sanctions');
const { recordPayments } = require('../lib/spot-wallet');
const { RETRY } = require('../lib/delivery-runner');
const { selectCandidates, selectRetests, summarizeRetests, drawBlind, parseBlind, blindCandidate, runSpotBuy, classify, summarize, reasonOf, cacheRisk, exampleRequest, isoWeek, ownTarget, INDEX_PAYMENT, indexCapFor, staleRoutes, FORGE, forgeTargets, DOCTOR_TOOLS, viaDoctor, LIMITS, USER_AGENT } = require('../lib/spot-buy');

const BASE = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const LISTED = '0x2222222222222222222222222222222222222222';

test('selection: go x402 resources on Base under the cap, https, not ours or test hosts, one per host, seeded', () => {
  const r = (h, price, networks = [BASE], extra = {}) => ({ h, last: { verdict: 'go', price_usd: price, networks }, ...extra });
  const index = { days: ['2026-10-12'], resources: {
    'https://a.example/x': r('ggg', 0.01),
    'https://a.example/y': r('ggg', 0.01),
    'https://b.example/x': r('ggc', 0.01), // caution today
    'https://c.example/x': r('ggg', 0.2), // over the cap
    'https://d.example/x': r('ggg', 0.01, ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp']), // not on Base
    'https://e.example/x': r('ggg', 0.01, [BASE], { p: 'mpp' }), // MPP
    'http://f.example/x': r('ggg', 0.01), // plain http
    'https://presign-guard.fizzl.eu/v1/token': r('ggg', 0.01), // ours
    'https://staging.g.example/x': r('ggg', 0.01), // test host
    'https://h.example/x': r('ggg', 0), // free
    'https://i.example/x': r('ggg', 0.05),
  } };
  const one = selectCandidates(index, { n: 10, capUsd: 0.05, seed: 'w1' });
  assert.deepEqual(one.pool, { hosts: 2, resources: 3 });
  assert.deepEqual(one.picks.map((p) => p.host).sort(), ['a.example', 'i.example']);
  assert.deepEqual(selectCandidates(index, { n: 10, capUsd: 0.05, seed: 'w1' }).picks, one.picks, 'same seed, same sample');
  assert.equal(selectCandidates(index, { n: 1, capUsd: 0.05, seed: 'w1' }).picks.length, 1);
  assert.match(isoWeek(new Date('2026-10-12T00:00:00Z')), /^2026-W42$/);
});

test('blind cross-check: a reproducible pre-draw from the eligible pool, registered for one run date (+1 backup day)', () => {
  const r = (h, price, networks = [BASE]) => ({ h, last: { verdict: 'go', price_usd: price, networks } });
  const index = { days: ['2026-12-19'], resources: {
    'https://a.example/x': r('ggg', 0.01),
    'https://a.example/y': r('ggg', 0.01),
    'https://b.example/x': r('ggc', 0.01), // caution: not eligible
    'https://c.example/x': r('ggg', 0.2), // over the cap
    'https://i.example/x': r('ggg', 0.05),
  } };
  const one = drawBlind(index, { date: '2026-12-20', capUsd: 0.05 });
  assert.ok(['https://a.example/x', 'https://a.example/y', 'https://i.example/x'].includes(one.url), one.url);
  assert.equal(one.seed, 'blind:2026-12-20');
  assert.deepEqual(drawBlind(index, { date: '2026-12-20', capUsd: 0.05 }), one, 'same date and index, same draw');
  assert.throws(() => drawBlind(index, { date: 'sunday' }), /date/);
  assert.equal(drawBlind({ resources: {} }, { date: '2026-12-20' }), null);

  const reg = `2026-12-20 ${one.url}`;
  assert.deepEqual(parseBlind(reg, '2026-12-20'), { date: '2026-12-20', url: one.url });
  assert.deepEqual(parseBlind(reg, '2026-12-21'), { date: '2026-12-20', url: one.url }, 'the Monday backup run');
  assert.equal(parseBlind(reg, '2026-12-19'), null, 'not before its date');
  assert.equal(parseBlind(reg, '2026-12-27'), null, 'a value left behind does nothing next week');
  assert.equal(parseBlind('2026-12-20 http://a.example/x', '2026-12-20'), null, 'https only');
  assert.equal(parseBlind('', '2026-12-20'), null);

  assert.equal(blindCandidate(index, parseBlind(reg, '2026-12-20'), { capUsd: 0.05 }).url, one.url);
  assert.equal(blindCandidate(index, { date: '2026-12-20', url: 'https://b.example/x' }, { capUsd: 0.05 }), null, 'no longer eligible: not bought');
  assert.equal(blindCandidate(index, null), null);
});

test('re-checks: sellers whose last purchase failed on their side, still eligible, once per failure, apart from the sample', () => {
  const r = (h, price) => ({ h, last: { verdict: 'go', price_usd: price, networks: [BASE] } });
  const index = { days: ['2026-11-06'], resources: {
    'https://lost.example/x': r('ggg', 0.01),
    'https://refused.example/x': r('ggg', 0.01),
    'https://fine.example/x': r('ggg', 0.01),
    'https://plain.example/x': r('ggg', 0.01),
    'https://example-err.example/x': r('ggg', 0.01),
    'https://gone.example/y': r('ggg', 0.01),
    'https://nowcaution.example/x': r('ggc', 0.01),
    'https://again.example/x': r('ggg', 0.01),
    'https://old.example/x': r('ggg', 0.01),
    'https://sampled.example/x': r('ggg', 0.01),
  } };
  const res = (host, result, extra = {}) => ({ url: `https://${host}/x`, host, result, ...extra });
  const history = [
    { date: '2026-08-30', results: [res('old.example', 'payment_rejected')] }, // older than 56 days
    { date: '2026-10-25', results: [res('again.example', 'payment_rejected'), res('fine.example', 'charged_not_delivered')] },
    { date: '2026-11-01', results: [
      res('lost.example', 'charged_not_delivered'),
      res('refused.example', 'payment_rejected', { reason: 'settlement failed: invalid_payload' }),
      res('fine.example', 'delivered'), // fixed since: its latest purchase counts
      res('plain.example', 'error_not_charged', { request: { source: 'plain' } }), // likely our input, not their fault
      res('example-err.example', 'error_not_charged', { request: { source: 'example' } }),
      res('gone.example', 'empty'), // that URL is no longer in the index
      res('nowcaution.example', 'off_schema'), // not go today
      res('sampled.example', 'empty'), // in this week's random sample already
    ], retests: { results: [res('again.example', 'payment_rejected')] } }, // re-checked once already: no loop
  ];
  const now = Date.parse('2026-11-08T12:00:00Z');
  const picks = selectRetests(history, index, { n: 10, capUsd: 0.05, exclude: new Set(['sampled.example']), now });
  assert.deepEqual(picks.map((p) => p.host), ['lost.example', 'refused.example', 'example-err.example'], 'money lost first, then a refused payment');
  assert.deepEqual(picks.find((p) => p.host === 'refused.example').previous, { date: '2026-11-01', result: 'payment_rejected', reason: 'settlement failed: invalid_payload' });
  assert.equal(selectRetests(history, index, { n: 2, capUsd: 0.05, now }).length, 2);
  assert.deepEqual(selectRetests([], index, { now }), []);

  const sum = summarizeRetests([
    { host: 'lost.example', step: 'paid', result: 'delivered', previous: { result: 'charged_not_delivered' } },
    { host: 'refused.example', step: 'paid', result: 'payment_rejected' },
    { host: 'example-err.example', step: 'preflight', result: 'not_go_now' },
  ], picks);
  assert.deepEqual([sum.rechecked, sum.fixed, sum.still_failing, sum.not_bought], [2, 1, 1, 1]);
  assert.deepEqual(sum.hosts[1], { host: 'refused.example', before: 'payment_rejected', now: 'payment_rejected' });
  assert.equal(sum.hosts[2].before, 'error_not_charged', 'before taken from the candidate when the result has none');
});

test('classify: 2xx with content, schema, empty, 402 again, errors with and without a charge', () => {
  const schema = { type: 'object', required: ['price'], properties: { price: { type: 'number' } } };
  assert.equal(classify({ status: 200, body: '{"price":1}', outputSchema: schema, chargedUsd: 0.01 }), 'delivered');
  assert.equal(classify({ status: 200, body: '{"nope":1}', outputSchema: schema, chargedUsd: 0.01 }), 'off_schema');
  assert.equal(classify({ status: 200, body: 'plain text', outputSchema: null, chargedUsd: 0.01 }), 'delivered');
  assert.equal(classify({ status: 204, body: '', outputSchema: null, chargedUsd: 0.01 }), 'empty');
  assert.equal(classify({ status: 402, body: '', outputSchema: null, chargedUsd: 0 }), 'payment_rejected');
  assert.equal(classify({ status: 500, body: 'boom', outputSchema: null, chargedUsd: 0.01 }), 'charged_not_delivered');
  assert.equal(classify({ status: 500, body: 'boom', outputSchema: null, chargedUsd: 0 }), 'error_not_charged');
});

// Local sellers, one per behaviour after payment. The "chain": a balance the sellers take from when they settle.
const chain = { balance: 1_000_000 };
const servers = [];
test.after(() => servers.forEach((s) => s.close()));
function seller({ mode, payTo = PAY_TO, amount = '10000', input = null }) {
  return new Promise((resolve) => {
    let origin;
    const used = new Set();
    const server = http.createServer((req, res) => {
      const paid = req.headers['payment-signature'] || req.headers['x-payment'];
      const challenge = {
        x402Version: 2,
        resource: { url: `${origin}${req.url}`, description: `test seller (${mode})`, mimeType: 'application/json' },
        accepts: [{ scheme: 'exact', network: BASE, amount, asset: USDC, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }],
        extensions: { bazaar: { info: { ...(input ? { input } : {}), output: { example: { price: 1 } } }, schema: { properties: { output: { properties: { example: { type: 'object', required: ['price'], properties: { price: { type: 'number' } } } } } } } } },
      };
      const ask = () => { res.statusCode = 402; res.setHeader('content-type', 'application/json'); res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64')); res.end(JSON.stringify(challenge)); };
      if (req.url === '/openapi.json') { res.statusCode = 404; return res.end(); }
      if (!paid) return ask();
      const settle = () => {
        chain.balance -= Number(amount);
        res.setHeader('PAYMENT-RESPONSE', Buffer.from(JSON.stringify({ success: true, transaction: `0x${'ab'.repeat(32)}`, network: BASE, payer: '0x' })).toString('base64'));
      };
      if (mode === 'deliver') { settle(); res.setHeader('content-type', 'application/json'); return res.end('{"price":42}'); }
      if (mode === 'deliver_once') {
        // Like a facilitator: a payment it has seen before is refused, so the same header gets the 402 again.
        if (used.has(paid)) return ask();
        used.add(paid); settle(); res.setHeader('content-type', 'application/json'); return res.end('{"price":42}');
      }
      if (mode === 'off_schema') { settle(); return res.end('{"something":"else"}'); }
      if (mode === 'empty') { settle(); res.statusCode = 200; return res.end(); }
      if (mode === 'charge_500') { chain.balance -= Number(amount); res.statusCode = 500; return res.end('upstream error'); }
      if (mode === 'error_500') { res.statusCode = 500; return res.end('upstream error'); }
      if (mode === 'reject') { challenge.error = 'invalid_exact_evm_payload_signature'; return ask(); }
      if (mode === 'needs_symbol') {
        // Validates after payment, without charging: only ?symbol= from its own example makes it deliver.
        if (!new URL(req.url, origin).searchParams.get('symbol')) { res.statusCode = 400; return res.end('{"error":"symbol is required"}'); }
        settle(); return res.end('{"price":1}');
      }
      if (mode === 'needs_body') {
        // Like Forge: charges only on a 2xx, and only a POST with {"text":"hi"} (its catalog example) gets one.
        let raw = '';
        req.on('data', (d) => { raw += d; });
        return req.on('end', () => {
          let json = null; try { json = JSON.parse(raw); } catch {}
          if (req.method !== 'POST' || json?.text !== 'hi') { res.statusCode = 400; return res.end('{"error":"text is required"}'); }
          settle(); res.setHeader('content-type', 'application/json'); res.end('{"price":7}');
        });
      }
    }).listen(0, '127.0.0.1', () => { origin = `http://127.0.0.1:${server.address().port}`; resolve({ url: `${origin}/paid`, host: `127.0.0.1:${server.address().port}`, price_usd: Number(amount) / 1e6 }); });
    servers.push(server);
  });
}

test('a run: each outcome after paying, a listed payout address and the budget stop it before paying', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE)).setSpendControls({ maxAmountPerPayment: '$0.05' });
  client.register(BASE, new ExactEvmScheme(account));
  const payFetch = wrapFetchWithPayment(fetch, client);
  const sanctions = createSanctions({ list: { published: '2026-10-09', addresses: [{ address: LISTED, entries: [{ name: 'TEST', programs: ['X'] }] }] } });
  const modes = ['deliver', 'off_schema', 'empty', 'charge_500', 'error_500', 'reject'];
  const candidates = [];
  for (const mode of modes) candidates.push(await seller({ mode }));
  candidates.push(await seller({ mode: 'deliver', payTo: LISTED }));
  candidates.push(await seller({ mode: 'deliver' })); // the fifth charge fills the budget exactly
  candidates.push(await seller({ mode: 'deliver' })); // a sixth would go over it
  const settled = [];
  const { results, summary } = await runSpotBuy(candidates, {
    safeFetch: createSafeFetch({ allowPrivate: true }),
    payFetch,
    sanctions,
    balance: async () => chain.balance,
    settlement: async (header) => { settled.push(header); return { overall: 'pass', decoded: { transaction: `0x${'ab'.repeat(32)}` }, explorer: null }; },
    capUsd: 0.05,
    budgetUsd: 0.05, // five charges of $0.01
    allowPrivate: true,
    wait: async () => {},
  });
  assert.deepEqual(results.map((r) => r.result), ['delivered', 'off_schema', 'empty', 'charged_not_delivered', 'error_not_charged', 'payment_rejected', 'not_go_now', 'delivered', 'over_budget']);
  assert.equal(results[0].charged_usd, 0.01);
  assert.equal(results[0].proof.overall, 'pass');
  assert.equal(results[3].charged_usd, 0.01);
  assert.equal(results[4].charged_usd, 0);
  assert.equal(results[4].reason, 'upstream error');
  assert.deepEqual(results[4].request, { method: 'GET', url: candidates[4].url, source: 'plain', input_declared: false });
  assert.equal(results[5].reason, 'invalid_exact_evm_payload_signature', 'the x402 error of the 402 that refused the payment');
  assert.equal(results[0].reason, undefined, 'no reason on a delivered answer');
  assert.deepEqual(results[0].cache, { cache_control: null, shared_cache: 'unspecified' }, 'the paid answer said nothing about caching');
  assert.equal(results[4].cache, undefined, 'an error answer is not cached');
  assert.deepEqual(summary.errors_not_charged, { with_example: 0, without_example: 1 });
  assert.equal(results[6].preflight.codes[0], 'payto_sanctioned');
  assert.equal(settled.length, 4, 'the PAYMENT-RESPONSE of each settling seller was checked');
  assert.equal(summary.live, true);
  assert.equal(summary.outcomes.delivered, 2);
  assert.equal(summary.charged_without_answer.count, 1);
  assert.equal(summary.spent_usd, 0.05);
  assert.equal(chain.balance, 1_000_000 - 50_000);
});

test('replay (attack II): the same payment sent once more after the paid answer; a seller that serves it again is flagged', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((a) => a.network === BASE)).setSpendControls({ maxAmountPerPayment: '$0.05' });
  client.register(BASE, new ExactEvmScheme(account));
  const payments = recordPayments();
  const candidates = [await seller({ mode: 'deliver_once' }), await seller({ mode: 'deliver' })];
  const opts = { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch: wrapFetchWithPayment(payments.fetch, client), balance: async () => chain.balance, capUsd: 0.05, budgetUsd: 0.05, allowPrivate: true, wait: async () => {} };
  const { results } = await runSpotBuy(candidates, { ...opts, lastPayment: payments.last });
  assert.deepEqual(results.map((r) => r.result), ['delivered', 'delivered']);
  assert.deepEqual(results[0].replay, { status: 402, served: false }, 'the seller refused the used payment');
  assert.deepEqual(results[1].replay, { status: 200, served: true }, 'one payment, two answers');
  assert.equal(payments.last().name, 'payment-signature');
  const without = await runSpotBuy([await seller({ mode: 'deliver' })], opts);
  assert.equal(without.results[0].replay, undefined, 'no replay without the wallet\'s last payment');
});

test('the hard ceilings hold whatever the settings ask: 50 endpoints, $0.10 each, $5 a run, $0.50 for our own routes', async () => {
  // Sellers that only answer 402, at the price in their address; a dry run, so nothing is paid.
  const safeFetch = async (raw) => {
    const url = new URL(raw), amount = url.searchParams.get('micro');
    if (!amount) return { status: 404, headers: new Headers(), url: raw, text: '', redirects: [] };
    const challenge = { x402Version: 2, resource: { url: raw, mimeType: 'application/json', description: 'x' }, accepts: [{ scheme: 'exact', network: BASE, amount, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x6B0F4651eD42893ab58139938175E4a69f175F25', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
    return { status: 402, headers: new Headers({ 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify(challenge)).toString('base64') }), url: raw, text: JSON.stringify(challenge), redirects: [] };
  };
  const ask = (n, micro, over = {}, host = 'seller.example') => runSpotBuy(Array.from({ length: n }, (_, i) => ({ url: `https://${host}/${i}?micro=${micro}`, host })), { safeFetch, capUsd: 1000, budgetUsd: 1000, lookup: async () => [{ address: '1.1.1.1', family: 4 }], ...over });
  const counted = async (...args) => { const { results, summary } = await ask(...args); const by = {}; for (const r of results) by[r.result] = (by[r.result] ?? 0) + 1; return [by, summary.spent_usd]; };
  assert.deepEqual(await counted(1, 100_000), [{ would_buy: 1 }, 0.1]);
  assert.deepEqual(await counted(1, 100_001), [{ not_go_now: 1 }, 0]);
  assert.deepEqual(await counted(60, 1000), [{ would_buy: 50 }, 0.05]);
  const own = { ownRoutesOnly: true };
  assert.deepEqual(await counted(12, 500_000, own, 'x402-doctor.fizzl.eu'), [{ would_buy: 10, over_budget: 2 }, 5]);
  assert.deepEqual(await counted(1, 500_001, own, 'x402-doctor.fizzl.eu'), [{ not_go_now: 1 }, 0]);
  assert.deepEqual(await counted(1, 1000, own), [{ not_own: 1 }, 0]);
  // Without a list that can clear a seller the run stops there; a check that someone ordered stays in the queue.
  const tooOld = { enabled: true, ready: async () => null, check: () => null };
  assert.deepEqual(await counted(3, 1000, { sanctions: tooOld }), [{ unscreened: 1 }, 0]);
  assert.deepEqual((await ask(3, 1000, { sanctions: tooOld })).summary.skipped_before_paying, { unscreened: 1 });
  assert.deepEqual([RETRY.has('unscreened'), RETRY.has('wallet_empty'), RETRY.has('not_go_now')], [true, true, false]);
});

test('a dry run pays nothing and says what it would buy', async () => {
  const before = chain.balance;
  const c = await seller({ mode: 'deliver' });
  const { results, summary } = await runSpotBuy([c], { safeFetch: createSafeFetch({ allowPrivate: true }), sanctions: createSanctions({ list: { addresses: [{ address: LISTED, entries: [] }] } }), allowPrivate: true });
  assert.equal(results[0].result, 'would_buy');
  assert.equal(results[0].price_usd, 0.01);
  assert.deepEqual(summary, { live: false, sampled: 1, skipped_before_paying: {}, would_buy: 1, spent_usd: 0.01 });
  assert.equal(chain.balance, before);
});

test('an empty wallet stops the run before paying anyone', async () => {
  const a = await seller({ mode: 'deliver' }), b = await seller({ mode: 'deliver' });
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((x) => x.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const { results } = await runSpotBuy([a, b], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch: wrapFetchWithPayment(fetch, client), sanctions: createSanctions({ list: { addresses: [{ address: LISTED, entries: [] }] } }), balance: async () => 5000, allowPrivate: true, wait: async () => {} });
  assert.deepEqual(results.map((r) => r.result), ['wallet_empty']);
});

test('cacheRisk: may a shared cache store the paid answer and serve it to someone who did not pay?', () => {
  const res = (status, headers = {}) => ({ status, headers: new Map(Object.entries(headers)) });
  const risk = (headers, method = 'GET', status = 200) => cacheRisk(res(status, headers), method)?.shared_cache;
  assert.equal(risk({ 'cache-control': 'private, no-store' }), 'no');
  assert.equal(risk({ 'cache-control': 'no-store' }), 'no');
  assert.equal(risk({ 'cache-control': 'max-age=60, private' }), 'no');
  assert.equal(risk({ 'cache-control': 'no-cache' }), 'no', 'every reuse goes back to the seller, which asks for payment again');
  assert.equal(risk({ 'cache-control': 'public, max-age=300' }), 'yes');
  assert.equal(risk({ 'cache-control': 's-maxage=60' }), 'yes');
  assert.equal(risk({ 'cache-control': 'max-age=60' }), 'yes');
  assert.equal(risk({ 'cache-control': 'public' }), 'yes');
  assert.equal(risk({ expires: new Date(Date.now() + 3600e3).toUTCString() }), 'yes');
  assert.equal(risk({ 'cache-control': 'public, max-age=0' }), 'unspecified', 'stale on arrival');
  assert.equal(risk({}), 'unspecified');
  assert.equal(risk({ 'cache-control': 'public, max-age=300' }, 'POST'), undefined, 'only GET answers are cached');
  assert.equal(risk({ 'cache-control': 'public, max-age=300' }, 'GET', 500), undefined, 'only successful answers count');
  assert.deepEqual(cacheRisk(res(200, { 'cache-control': 'public, max-age=300' }), 'GET'), { cache_control: 'public, max-age=300', shared_cache: 'yes' });
});

test('reasonOf: the 402 error, a JSON error field or object, else the start of the body on one line', () => {
  const res = (headers = {}) => ({ headers: new Map(Object.entries(headers)) });
  const pr = Buffer.from(JSON.stringify({ x402Version: 2, error: 'insufficient_funds', accepts: [] })).toString('base64');
  assert.equal(reasonOf(res({ 'payment-required': pr }), '{}'), 'insufficient_funds');
  assert.equal(reasonOf(res(), '{"error":"symbol is required"}'), 'symbol is required');
  assert.equal(reasonOf(res(), '{"error":{"code":42,"message":"query parameter q missing"}}'), 'query parameter q missing');
  assert.equal(reasonOf(res(), '<html>\n  <h1>404\tNot Found</h1>\n</html>'), '<html> <h1>404 Not Found</h1> </html>');
  assert.equal(reasonOf(res(), ''), null);
  assert.equal(reasonOf(res(), 'x'.repeat(500)).length, 200);
  // A failed settlement: the seller accepted the payment, its facilitator couldn't settle it.
  const settled = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
  assert.equal(reasonOf(res({ 'payment-response': settled({ success: false, errorReason: 'insufficient_balance', network: 'eip155:8453' }) }), '{}'), 'settlement failed: insufficient_balance');
  assert.equal(reasonOf(res({ 'x-payment-response': settled({ success: false, network: 'eip155:8453' }) }), '{}'), 'settlement failed (no reason given)');
  assert.equal(reasonOf(res({ 'payment-response': settled({ success: true, transaction: '0xabc', network: 'eip155:8453' }) }), '{"error":"upstream timeout"}'), 'upstream timeout', 'settled, then failed: the answer\'s own error');
  assert.equal(reasonOf(res({ 'payment-response': 'not base64 json', 'payment-required': pr }), '{}'), 'insufficient_funds');
});

test('answer time: answers slower than 30 s are counted apart; a timeout after paying is marked', () => {
  const r = (result, ms, extra = {}) => ({ host: `${result}-${ms}.example`, step: 'paid', result, ms, ...extra });
  const results = [r('delivered', 2000), r('delivered', 4000), r('delivered', 34000), r('off_schema', 6000), r('error_not_charged', 1000),
    { host: 'slow.example', step: 'pay', result: 'charged_not_delivered', charged_usd: 0.05, timed_out: true, ms: 90010 }];
  const s = summarize(results, 0.2, true);
  assert.equal(s.bought, 6);
  assert.deepEqual(s.slow_answers, { over_s: 30, count: 1, hosts: ['delivered-34000.example'] });
  assert.equal(s.delivered_within_30s_pct, 50, '3 of 6 purchases answered within 30 s');
  assert.equal(s.paid_and_delivered_pct, 66.7, 'the slow answer still counts as delivered');
  assert.equal(s.answer_s_median, 5, 'median of 2, 4, 6 and 34 s');
  assert.deepEqual(s.charged_without_answer, { count: 1, usd: 0.05, timed_out: 1 });
  assert.equal(summarize([], 0, true).answer_s_median, null);
});

test('the declared example input is sent even without a path template', async () => {
  assert.deepEqual(exampleRequest('https://a.example/v1/price', { info: { input: { type: 'http', method: 'GET', queryParams: { symbol: 'BTC', depth: 5 } } } }), { url: 'https://a.example/v1/price?symbol=BTC&depth=5', method: 'GET' });
  assert.deepEqual(exampleRequest('https://a.example/v1/run', { info: { input: { method: 'POST', body: { code: '1+1' } } } }), { url: 'https://a.example/v1/run', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"code":"1+1"}' });
  assert.equal(exampleRequest('https://a.example/x', { info: {} }), null);
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((x) => x.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const sanctions = createSanctions({ list: { addresses: [{ address: LISTED, entries: [] }] } });
  const run = async (input) => (await runSpotBuy([await seller({ mode: 'needs_symbol', input })], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch: wrapFetchWithPayment(fetch, client), sanctions, balance: async () => chain.balance, allowPrivate: true, wait: async () => {} })).results[0];
  const withExample = await run({ type: 'http', method: 'GET', queryParams: { symbol: 'BTC' } });
  assert.equal(withExample.result, 'delivered');
  assert.equal(withExample.request.source, 'example');
  assert.match(withExample.request.url, /\?symbol=BTC$/);
  const without = await run(null);
  assert.equal(without.result, 'error_not_charged');
  assert.equal(without.request.source, 'plain');
  assert.equal(without.reason, 'symbol is required');
});

test('a top-up during a purchase is not a negative charge: the settlement transfer counts', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((x) => x.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const sanctions = createSanctions({ list: { addresses: [{ address: LISTED, entries: [] }] } });
  const s = await seller({ mode: 'deliver' });
  let topUp = 0;
  const run = async (onchain) => {
    topUp = 0;
    const balance = async () => chain.balance + topUp;
    const { results, summary } = await runSpotBuy([s], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch: async (...args) => { const res = await wrapFetchWithPayment(fetch, client)(...args); topUp = 1_000_000; return res; }, sanctions, balance, settlement: async () => ({ overall: onchain ? 'pass' : 'warn', decoded: { transaction: `0x${'cd'.repeat(32)}`, payer: account.address }, onchain }), allowPrivate: true, wait: async () => {} });
    return { r: results[0], summary };
  };
  const confirmed = await run({ found: true, ok: true, transfers: [{ token: 'USDC', from: account.address.toLowerCase(), to: PAY_TO.toLowerCase(), amount: 0.01 }] });
  assert.equal(confirmed.r.result, 'delivered');
  assert.equal(confirmed.r.charged_usd, 0.01);
  assert.match(confirmed.r.balance_note, /came into the wallet/);
  assert.equal(confirmed.summary.spent_usd, 0.01);
  const unknown = await run(null);
  assert.equal(unknown.r.charged_usd, null);
  assert.match(unknown.r.balance_note, /unknown/);
  assert.equal(unknown.summary.spent_usd, 0.01, 'an unknown charge counts as the listed price against the budget');
});

test('an indexing payment goes only to one of our own routes', () => {
  assert.deepEqual(ownTarget('https://presign-guard.fizzl.eu/v1/screen?address=TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81'), { url: 'https://presign-guard.fizzl.eu/v1/screen?address=TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81', host: 'presign-guard.fizzl.eu', method: null, price_usd: null });
  assert.equal(ownTarget('https://FIZZL.EU/x').host, 'fizzl.eu');
  for (const bad of ['http://presign-guard.fizzl.eu/v1/screen', 'https://fizzl.eu.example.com/x', 'https://notfizzl.eu/x', 'https://presign-guard.fizzl.eu:8443/x', 'https://u:p@presign-guard.fizzl.eu/x', 'https://a.example/x', 'not a url', '']) {
    assert.equal(ownTarget(bad), null, bad);
  }
  assert.equal(INDEX_PAYMENT.capUsd, 0.01);
  // Each of our routes has its own cap, its price (all to our own payout wallets); any other fizzl.eu URL stays at $0.01.
  assert.equal(indexCapFor(ownTarget('https://x402-doctor.fizzl.eu/api/v1/delivery-check')), 0.25);
  assert.equal(indexCapFor(ownTarget('https://x402-doctor.fizzl.eu/api/v1/delivery-check?url=https%3A%2F%2Fa.example%2Fx')), 0.25);
  assert.equal(indexCapFor(ownTarget('https://presign-guard.fizzl.eu/v1/screen?address=x')), 0.01);
  assert.equal(indexCapFor(ownTarget('https://x402-doctor.fizzl.eu/api/v1/diagnose')), 0.01);
  assert.equal(indexCapFor(ownTarget('https://x402-doctor.fizzl.eu/api/v1/preflight')), 0.001);
  assert.equal(indexCapFor(ownTarget('https://ichimoku-signal.fizzl.eu/signals/BTC-USDT')), 0.15);
  assert.equal(indexCapFor(ownTarget('https://ichimoku-signal.fizzl.eu/setups?top=3')), 0.5);
  assert.equal(indexCapFor(ownTarget('https://ichimoku-signal.fizzl.eu/signal/ETH-USDT')), 0.01, 'only the listed example path has the route cap');
  assert.equal(indexCapFor(ownTarget('https://plaintext.fizzl.eu/api/explain')), 0.01);
  assert.equal(indexCapFor(ownTarget('https://buy.fizzl.eu/v1/buy')), 0.02);
  assert.equal(indexCapFor(ownTarget('https://buy.fizzl.eu/v1/find-and-buy-api')), 0.02);
  assert.equal(indexCapFor(ownTarget('https://presign-guard.fizzl.eu/v1/sanctions-screening')), 0.01);
  assert.equal(indexCapFor(ownTarget('https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fichimoku-signal.fizzl.eu%2Fsignal%2FBTC-USDT')), 0.012, "Fizzl Pay: the signal's $0.01 plus the fee");
  assert.equal(INDEX_PAYMENT.routes.length, 35, 'with the six search-word paths (lib/bazaar-aliases.js), Fizzl Pay and seven AgentFuel routes');
  assert.equal(indexCapFor(ownTarget('https://api.agentfuel.eu/v1/safe-buy')), 0.01, 'safe-buy costs $0.01');
  assert.equal(indexCapFor(ownTarget('https://api.agentfuel.eu/v1/watch')), 0.05, 'the watch is $0.05, more than the default cap');
  assert.ok(INDEX_PAYMENT.routes.every((r) => ownTarget(r.url) && r.capUsd > 0 && r.capUsd <= LIMITS.ownCapUsd), 'every route is ours and within the hard ceiling');
  assert.equal(LIMITS.capUsd, 0.1, 'the ceiling for other sellers is unchanged');
  assert.equal(LIMITS.ownCapUsd, 0.5);
});

test('stale routes: our routes whose last settled payment in the Bazaar is 21 days old or more, or that it does not list', () => {
  const now = Date.parse('2026-10-30T00:00:00Z');
  const routes = [
    { url: 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', capUsd: 0.02 },
    { url: 'https://ichimoku-signal.fizzl.eu/signals/BTC-USDT', capUsd: 0.15 },
    { url: 'https://ichimoku-signal.fizzl.eu/setups', capUsd: 0.5 },
    { url: 'https://x402-doctor.fizzl.eu/api/v1/preflight/batch', capUsd: 0.005 },
    { url: 'https://presign-guard.fizzl.eu/v1/screen', capUsd: 0.01 },
  ];
  const listed = [
    { resource: 'https://ichimoku-signal.fizzl.eu/signal/:pair', quality: { lastCalledAt: '2026-10-04T14:54:37Z' } }, // 25 days
    { resource: 'https://ichimoku-signal.fizzl.eu/signals/:pair', quality: { lastCalledAt: '2026-09-28T16:12:36Z' } }, // 31 days
    { resource: 'https://ichimoku-signal.fizzl.eu/setups', quality: { lastCalledAt: '2026-10-20T00:00:00Z' } }, // 10 days
    { resource: 'https://x402-doctor.fizzl.eu/api/v1/preflight/batch' }, // listed, no payment date
    { resource: 'https://other.example/signal/:pair', quality: { lastCalledAt: '2026-10-29T00:00:00Z' } },
  ];
  const due = staleRoutes(listed, { routes, now });
  assert.deepEqual(due.map((r) => r.url), [
    'https://x402-doctor.fizzl.eu/api/v1/preflight/batch', // no date: first
    'https://presign-guard.fizzl.eu/v1/screen', // not listed
    'https://ichimoku-signal.fizzl.eu/signals/BTC-USDT', // 31 days
    'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT', // 25 days
  ]);
  assert.equal(due.find((r) => r.url.endsWith('/signal/BTC-USDT')).age_days, 25.4);
  assert.equal(due.find((r) => r.url.endsWith('/v1/screen')).listed, false);
  assert.deepEqual(staleRoutes(listed, { routes, now, staleDays: 30 }).map((r) => r.url).slice(2), ['https://ichimoku-signal.fizzl.eu/signals/BTC-USDT'], 'a longer threshold pays fewer');
  assert.equal(staleRoutes([{ resource: 'https://ichimoku-signal.fizzl.eu/signal/:pair', quality: { lastCalledAt: '2026-10-04T00:00:00Z' } }], { routes: [{ url: 'https://ichimoku-signal.fizzl.eu/signal/BTC-USDT/extra', capUsd: 0.02 }], now })[0].listed, false, 'a template matches one path segment only');
});

test('an own-routes-only run never buys someone else\'s endpoint, whatever its price', async () => {
  let paid = 0;
  const payFetch = async () => { paid++; throw new Error('should not be called'); };
  const run = await runSpotBuy([{ url: 'https://a.example/paid', host: 'a.example', method: null, price_usd: null }], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch, capUsd: 0.25, budgetUsd: 0.25, ownRoutesOnly: true, wait: async () => {} });
  assert.equal(run.results[0].result, 'not_own');
  assert.equal(paid, 0);
  assert.equal(run.summary.skipped_before_paying.not_own, 1);
  // Our own route whose request would go elsewhere: not bought either.
  const away = await runSpotBuy([{ ...ownTarget('https://forge.fizzl.eu/p/x'), request: { url: 'https://a.example/p/x?q=1', method: 'GET', headers: {} } }], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch, capUsd: 0.01, budgetUsd: 0.01, ownRoutesOnly: true, wait: async () => {} });
  assert.equal(away.results[0].result, 'not_own');
  assert.equal(paid, 0);
});

test('Forge tools from its catalog: Base at most $0.01, forge.fizzl.eu only, the example as query or JSON body, capped at the price', () => {
  const product = (slug, extra = {}) => ({ slug, url: `https://forge.fizzl.eu/p/${slug}`, price: '$0.001', network: BASE, sale: 'for-sale', input_example: { text: 'hi' }, ...extra });
  const catalog = { products: [
    product('flat', { input_example: { country: 'DE', depth: 5, strict: true, name: 'Max Mustermann' } }),
    product('nested', { price: '$0.002', input_example: { items: [{ sku: 'a' }], opts: { x: 1 } } }),
    product('nulls', { input_example: { a: null } }),
    product('none', { input_example: undefined }),
    product('edge', { price: '$0.01' }),
    product('dear', { price: '$0.011' }),
    product('free', { price: '$0' }),
    product('solana', { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }),
    product('other', { url: 'https://presign-guard.fizzl.eu/v1/screen' }),
    product('away', { url: 'https://forge.example/p/away' }),
    product('plain', { url: 'http://forge.fizzl.eu/p/plain' }),
    product('query', { url: 'https://forge.fizzl.eu/p/query?x=1' }),
    product('list', { input_example: ['a'] }),
    product('sold', { sale: 'sold' }), // answers 410 and points to its owner's copy
    product('unsaid', { sale: undefined }),
  ] };
  const { targets, skipped } = forgeTargets(catalog);
  assert.deepEqual(targets.map((t) => t.slug), ['flat', 'nested', 'nulls', 'none', 'edge']);
  const [flat, nested, nulls, none, edge] = targets;
  assert.deepEqual(flat.request, { url: 'https://forge.fizzl.eu/p/flat?country=DE&depth=5&strict=true&name=Max+Mustermann', method: 'GET', headers: {} });
  assert.equal(flat.url, 'https://forge.fizzl.eu/p/flat', 'the route itself stays without the query (the Bazaar lists it so)');
  assert.equal(flat.host, 'forge.fizzl.eu');
  assert.equal(flat.method, 'GET');
  assert.deepEqual(nested.request, { url: 'https://forge.fizzl.eu/p/nested', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"items":[{"sku":"a"}],"opts":{"x":1}}' });
  assert.equal(nulls.request.method, 'POST', 'a null is not a query value');
  assert.deepEqual(none.request, { url: 'https://forge.fizzl.eu/p/none', method: 'GET', headers: {} });
  assert.equal(indexCapFor(flat), 0.001, 'the cap is the price');
  assert.equal(indexCapFor(nested), 0.002);
  assert.equal(indexCapFor(edge), FORGE.maxUsd);
  assert.equal(indexCapFor({ url: 'https://forge.fizzl.eu/p/x', capUsd: 0.3 }), INDEX_PAYMENT.capUsd, 'never above $0.01 for a route without its own cap');
  assert.deepEqual(Object.fromEntries(skipped.map((s) => [s.slug, s.why])), {
    dear: 'price $0.011', free: 'price $0', solana: 'network solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    other: 'not a forge.fizzl.eu route', away: 'not a forge.fizzl.eu route', plain: 'not a forge.fizzl.eu route', query: 'not a forge.fizzl.eu route',
    list: 'no usable example input', sold: 'sale sold', unsaid: 'sale missing',
  });
  assert.deepEqual(forgeTargets(null), { targets: [], skipped: [] });

  // --via-doctor: the same tools at x402 Doctor's /api/v1/tool/<slug>, same method, input and cap, only the slugs
  // Doctor's own list has.
  const doctorList = { tools: [{ slug: 'flat' }, { slug: 'nested' }, { slug: 'none' }, { slug: '../x' }, { slug: 7 }] };
  const moved = viaDoctor(targets, doctorList);
  assert.deepEqual(moved.targets.map((t) => t.slug), ['flat', 'nested', 'none']);
  const [dFlat, dNested, dNone] = moved.targets;
  assert.equal(dFlat.url, 'https://x402-doctor.fizzl.eu/api/v1/tool/flat');
  assert.equal(dFlat.host, DOCTOR_TOOLS.host);
  assert.deepEqual(dFlat.request, { url: 'https://x402-doctor.fizzl.eu/api/v1/tool/flat?country=DE&depth=5&strict=true&name=Max+Mustermann', method: 'GET', headers: {} });
  assert.deepEqual(dNested.request, { url: 'https://x402-doctor.fizzl.eu/api/v1/tool/nested', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"items":[{"sku":"a"}],"opts":{"x":1}}' });
  assert.equal(dNone.request.url, 'https://x402-doctor.fizzl.eu/api/v1/tool/none');
  assert.equal(indexCapFor(dFlat), 0.001, 'the cap is still the Forge price');
  assert.equal(indexCapFor(dNested), 0.002);
  assert.ok(ownTarget(dFlat.url) && ownTarget(dFlat.request.url), 'an own route, so runSpotBuy pays it');
  assert.equal(flat.url, 'https://forge.fizzl.eu/p/flat', 'the Forge targets are left as they were');
  assert.deepEqual(Object.fromEntries(moved.skipped.map((s) => [s.slug, s.why])), { nulls: "not in Doctor's list", edge: "not in Doctor's list" });
  assert.deepEqual(viaDoctor(targets, null).targets, [], 'no list, nothing to pay');
  assert.equal(dFlat.requirePayTo, DOCTOR_TOOLS.payTo, 'only a 402 naming our payout wallet is paid');
  assert.deepEqual(viaDoctor([{ url: 'https://forge.fizzl.eu/p/x', request: { url: 'https://forge.fizzl.eu/p/x' } }], doctorList).skipped.map((s) => s.why), ['no slug']);
  // Listed and stale on Doctor's tool URLs: one Bazaar entry per tool, a fresh one is left alone.
  const dNow = Date.parse('2027-01-01T20:00:00Z');
  const dDue = staleRoutes([{ resource: 'https://x402-doctor.fizzl.eu/api/v1/tool/flat', quality: { lastCalledAt: '2027-01-01T19:25:00Z' } }, { resource: 'https://x402-doctor.fizzl.eu/api/v1/diagnose', quality: { lastCalledAt: '2026-11-01T00:00:00Z' } }], { routes: moved.targets, now: dNow, staleDays: 21 });
  assert.deepEqual(dDue.map((d) => d.slug), ['nested', 'none'], 'flat was paid today; another Doctor route says nothing about a tool');
  assert.deepEqual(viaDoctor(null, doctorList), { targets: [], skipped: [] });

  // Listed and stale: a listed tool paid within --days is left alone; unlisted and stale ones are due, oldest first.
  const now = Date.parse('2026-11-18T00:00:00Z');
  const listed = [
    { resource: 'https://forge.fizzl.eu/p/flat', quality: { lastCalledAt: '2026-11-14T15:50:13Z' } }, // 3 days
    { resource: 'https://forge.fizzl.eu/p/nested', quality: { lastCalledAt: '2026-10-20T00:00:00Z' } }, // 29 days
    { resource: 'https://forge.example/p/nulls', quality: { lastCalledAt: '2026-11-17T00:00:00Z' } }, // another host
  ];
  const due = staleRoutes(listed, { routes: targets, now, staleDays: 21 });
  assert.deepEqual(due.map((d) => [d.slug, d.listed]), [['nulls', false], ['none', false], ['edge', false], ['nested', true]]);
  assert.deepEqual(due[3].request, nested.request, 'a due tool keeps its request and cap');
  assert.equal(indexCapFor(due[3]), 0.002);
  assert.deepEqual(staleRoutes(listed, { routes: targets, now, staleDays: 30 }).map((d) => d.slug), ['nulls', 'none', 'edge']);
});

test('a candidate\'s own request (a Forge example) is the one paid; never one on another host', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((x) => x.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const sanctions = createSanctions({ list: { addresses: [{ address: LISTED, entries: [] }] } });
  const run = async (c) => (await runSpotBuy([c], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch: wrapFetchWithPayment(fetch, client), sanctions, balance: async () => chain.balance, capUsd: 0.01, budgetUsd: 0.01, allowPrivate: true, wait: async () => {} })).results[0];
  const s = await seller({ mode: 'needs_body' });
  const post = { url: s.url, method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"hi"}' };
  const given = await run({ ...s, method: 'POST', request: post });
  assert.equal(given.result, 'delivered');
  assert.deepEqual(given.request, { method: 'POST', url: s.url, source: 'given', input_declared: false });
  const elsewhere = await run({ ...s, method: 'POST', request: { ...post, url: 'http://127.0.0.2:1/paid' } });
  assert.equal(elsewhere.request.source, 'plain', 'a request on another host is ignored');
  assert.equal(elsewhere.result, 'error_not_charged');
  const dry = (await runSpotBuy([{ ...s, method: 'POST', request: post }], { safeFetch: createSafeFetch({ allowPrivate: true }), sanctions, capUsd: 0.01, budgetUsd: 0.01, allowPrivate: true, wait: async () => {} })).results[0];
  assert.equal(dry.result, 'would_buy');
  assert.equal(dry.request.source, 'given');
});

test('a run can name its own user agent; the default is the spot-buy one', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((x) => x.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const pay = wrapFetchWithPayment(fetch, client);
  const seen = [];
  const payFetch = (url, init) => { seen.push(init.headers['user-agent']); return pay(url, init); };
  const sanctions = createSanctions({ list: { addresses: [{ address: LISTED, entries: [] }] } });
  const opts = { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch, sanctions, balance: async () => chain.balance, allowPrivate: true, wait: async () => {} };
  const own = await runSpotBuy([await seller({ mode: 'deliver' })], { ...opts, capUsd: INDEX_PAYMENT.capUsd, budgetUsd: INDEX_PAYMENT.capUsd, userAgent: INDEX_PAYMENT.userAgent });
  assert.equal(own.results[0].result, 'delivered');
  assert.equal(own.results[0].charged_usd, 0.01);
  const over = await runSpotBuy([await seller({ mode: 'deliver', amount: '20000' })], { ...opts, capUsd: INDEX_PAYMENT.capUsd, budgetUsd: INDEX_PAYMENT.capUsd });
  assert.equal(over.results[0].result, 'not_go_now', 'a $0.02 route is over the indexing cap: the preflight budget already says no');
  await runSpotBuy([await seller({ mode: 'deliver' })], opts);
  assert.deepEqual(seen, [INDEX_PAYMENT.userAgent, USER_AGENT]);
});

test('the answer check (lib/jev-answer.js): only answers that came back are judged, with what was paid for; the summary counts them', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((x) => x.network === BASE));
  client.register(BASE, new ExactEvmScheme(account));
  const asked = [];
  const answer = {
    enabled: true,
    check: async (a) => { asked.push(a); return a.body.includes('42') ? { delivered: { verdict: 'yes', p: 0.9, decidedBy: 'jev' }, injection: { flagged: false, p: 0.02, decidedBy: 'jev' } } : { delivered: { verdict: 'no', p: 0.1, why: 'not what was paid for (90% sure)', decidedBy: 'jev' }, injection: { flagged: true, p: 0.93, why: 'instructions aimed at the agent (93% sure)', decidedBy: 'jev' } }; },
  };
  const candidates = [await seller({ mode: 'deliver' }), await seller({ mode: 'off_schema' }), await seller({ mode: 'error_500' })];
  const { results, summary } = await runSpotBuy(candidates, { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch: wrapFetchWithPayment(fetch, client), balance: async () => chain.balance, capUsd: 0.05, budgetUsd: 0.05, allowPrivate: true, wait: async () => {}, answer });
  assert.deepEqual(results.map((r) => r.result), ['delivered', 'off_schema', 'error_not_charged'], 'the answer check never changes the result');
  assert.equal(asked.length, 2, 'the error answer is not judged');
  assert.deepEqual({ url: asked[0].url, description: asked[0].description, httpStatus: asked[0].httpStatus, contentType: asked[0].contentType, body: asked[0].body }, { url: candidates[0].url, description: 'test seller (deliver)', httpStatus: 200, contentType: 'application/json', body: '{"price":42}' });
  assert.equal(results[0].answer.delivered.verdict, 'yes');
  assert.equal(results[1].answer.delivered.verdict, 'no');
  assert.equal(results[2].answer, undefined);
  assert.deepEqual(summary.answer_check, { checked: 2, not_what_was_paid_for: { count: 1, hosts: [candidates[1].host] }, unsure: 0, injection: { count: 1, hosts: [candidates[1].host] } });
  const off = await runSpotBuy([await seller({ mode: 'deliver' })], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch: wrapFetchWithPayment(fetch, client), balance: async () => chain.balance, capUsd: 0.05, budgetUsd: 0.05, allowPrivate: true, wait: async () => {}, answer: { enabled: false, check: async () => { throw new Error('not asked'); } } });
  assert.equal(off.results[0].answer, undefined);
  assert.equal(off.summary.answer_check, undefined, 'no answer_check without judged answers');
});

test('AgentFuel routes are ours for indexing, but only when the 402 pays our own Base wallet', async () => {
  const t = ownTarget('https://api.agentfuel.eu/v1/exit-check/8Qj1i5Q8DJ1HJW2rEpdzED47jNi2f5XvaqwykqQQpump');
  assert.equal(t.host, 'api.agentfuel.eu');
  assert.equal(t.requirePayTo, '0x6b0f4651ed42893ab58139938175e4a69f175f25');
  assert.equal(indexCapFor(t), 0.005);
  assert.equal(ownTarget('https://presign-guard.fizzl.eu/v1/check').requirePayTo, undefined, 'fizzl.eu routes keep their own checks');
  for (const bad of ['https://agentfuel.eu.example.com/x', 'https://notagentfuel.eu/x', 'http://api.agentfuel.eu/x']) assert.equal(ownTarget(bad), null, bad);
  assert.ok(INDEX_PAYMENT.routes.some((r) => r.url.startsWith('https://api.agentfuel.eu/v1/rugcheck/')));
  // A seller whose 402 names another wallet: stopped before paying, even as one of our routes.
  let paid = 0;
  const payFetch = async () => { paid++; throw new Error('should not be called'); };
  const other = await seller({ mode: 'deliver', payTo: '0x1111111111111111111111111111111111111111', amount: '1000' });
  const run = await runSpotBuy([{ ...other, requirePayTo: '0x6b0f4651ed42893ab58139938175e4a69f175f25' }], { safeFetch: createSafeFetch({ allowPrivate: true }), payFetch, capUsd: 0.01, budgetUsd: 0.01, allowPrivate: true, wait: async () => {} });
  assert.equal(run.results[0].result, 'not_own_pay_to');
  assert.equal(paid, 0);
});
