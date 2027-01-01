// Delivery evidence from others who buy endpoints: the plan collects the routes PayAPI Market paid for (lib/trust-scan.js
// loadPayApiCatalog) in delivery-payapi.json, lib/delivery-elsewhere.js reads it and asks nohumans.directory live about one
// endpoint, and the pre-payment check shows it as information next to its own verdict. Local sellers and fake fetches, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadPayApiCatalog } = require('../lib/trust-scan');
const { createDeliveryElsewhere, nohumansSource, openClawSource, arpSource, vet402Source, SOURCES } = require('../lib/delivery-elsewhere');

const TTL_MS = 6 * 60 * 60 * 1000;
const VET402_URL = 'https://vet402.example/sellers.json';
const vet402Row = (o) => ({
  url: 'https://a.example/v1/x',
  method: 'GET',
  network: 'eip155:42220',
  last_delivered_network_30d: 'eip155:42220',
  last_delivered_at_30d: '2026-12-24T00:01:02.960Z',
  record_url: 'https://vet402.com/observatory/e/abc',
  ...o,
});
const { createSafeFetch } = require('../lib/safe-fetch');
const { preflight } = require('../lib/preflight');
const { keyOf } = require('../lib/bazaar-index');

const servers = [];
function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}
test.after(() => servers.forEach((s) => s.close()));

const known = (detail) => Response.json({ match: 'active', detail });
const unknown = () => Response.json({ match: 'unknown' }, { status: 404 });
const T1 = 1791676800; // 2026-10-11
const T2 = 1794900597; // 2026-11-17

test('nohumans.directory: a record read as its latest purchase, the failure kinds each with their own status', () => {
  const { parse, listing } = nohumansSource();
  const failed = (kind, reason, more = {}) => parse({ match: 'active', detail: { id: 'x-1', status: 'verified', latest_purchase_delivered: false, latest_purchase_at: T2, paid_verification_latest: { failure_kind: kind, failure_reason: reason }, ...more } });
  assert.deepEqual(parse({ match: 'active', detail: { id: 'aaa-111', status: 'failing', paid_verified: true, paid_verified_at: T1, latest_purchase_delivered: true, latest_purchase_at: T2 } }), ['2026-10-11', 'failing', 'aaa-111', null]);
  assert.deepEqual(failed('any_buyer', 'second_402', { paid_verified: true, paid_verified_at: T1 }), ['2026-11-17', 'failed', 'x-1', 'nothing usable came back, whatever was asked: second 402']);
  assert.deepEqual(failed('request_dependent', 'missing_params'), ['2026-11-17', 'request_dependent', 'x-1', 'their own request was refused or answered in a form the seller did not declare: missing params']);
  assert.deepEqual(failed('quality', 'stale_data<b>'), ['2026-11-17', 'quality', 'x-1', 'stale datab']);
  assert.deepEqual(failed('something_new', '', { paid_verified: true, paid_verified_at: T1 }), ['2026-10-11', 'verified', 'x-1', null], 'an unknown kind leaves the last purchase that got an answer');
  assert.equal(failed('toString', ''), null);
  for (const odd of [null, {}, { match: 'unknown' }, { match: 'active' }, { match: 'active', detail: { id: 'x', status: 'verified', paid_verified: false } }, { match: 'active', detail: { paid_verified: true, paid_verified_at: 'soon' } }]) assert.equal(parse(odd), null);
  assert.equal(listing('aaa-111'), 'https://nohumans.directory/l/aaa-111');
  assert.equal(listing(''), null);
});

test('nohumans.directory is asked live, per endpoint: only what the Trust Index has, without the query, kept for six hours', async () => {
  let time = 0;
  const asked = [];
  const inIndex = [];
  const answers = { 'https://a.example/v1/fees': () => known({ id: 'aaa-111', status: 'verified', paid_verified: true, paid_verified_at: T1 }), 'https://b.example/none': unknown };
  const delivery = createDeliveryElsewhere({
    sources: [nohumansSource()], now: () => time,
    listed: async (url) => { inIndex.push(url); return !url.includes('private'); },
    fetchImpl: async (u, o) => { asked.push(u); assert.match(o.headers['user-agent'], /x402-doctor/); return answers[new URL(u).searchParams.get('url')](); },
  });
  const hit = await delivery.forUrl('https://a.example/v1/fees?email=me@example.com', { waitMs: 1000 });
  assert.deepEqual([hit.source, hit.paid_on, hit.status, hit.listing, hit.license ?? null], ['nohumans.directory', '2026-10-11', 'verified', 'https://nohumans.directory/l/aaa-111', null]);
  assert.deepEqual(asked, ['https://api.nohumans.directory/v1/resolve?url=https%3A%2F%2Fa.example%2Fv1%2Ffees'], 'the query stays here');
  assert.deepEqual(inIndex, ['https://a.example/v1/fees?email=me@example.com']);
  assert.equal(await delivery.forUrl('https://b.example/none', { waitMs: 1000 }), null);
  await delivery.forUrl('https://a.example/v1/fees'); await delivery.forUrl('https://b.example/none', { waitMs: 1000 });
  assert.equal(asked.length, 2, 'the answer is kept, "not known there" as well');
  assert.equal(await delivery.forUrl('https://a.example/private/key-123', { waitMs: 1000 }), null);
  assert.equal(await delivery.forUrl('http://a.example/v1/fees', { waitMs: 1000 }), null);
  assert.equal(asked.length, 2, 'an address that is not in the index is not sent out');
  // A check of many at once doesn't ask, and doesn't show what is kept either.
  assert.equal(await delivery.forUrl('https://a.example/v1/fees', { waitMs: 1000, live: false }), null);
  time += TTL_MS + 1;
  await delivery.forUrl('https://a.example/v1/fees', { waitMs: 1000 });
  assert.equal(asked.length, 3);
  // Nobody said what is in the index: nothing is asked.
  const none = createDeliveryElsewhere({ sources: [nohumansSource()], fetchImpl: async () => { throw new Error('asked'); } });
  assert.equal(await none.forUrl('https://a.example/v1/fees', { waitMs: 1000 }), null);
});

test('nohumans.directory: one question at a time per endpoint, a slow answer waits for the next caller, a 429 stops the asking', async () => {
  let time = 0;
  let calls = 0;
  let release;
  const slow = createDeliveryElsewhere({ sources: [nohumansSource()], listed: async () => true, now: () => time, fetchImpl: async () => { calls++; await new Promise((r) => { release = r; }); return known({ id: 'a', status: 'verified', paid_verified: true, paid_verified_at: T1 }); } });
  assert.deepEqual(await Promise.all([slow.forUrl('https://a.example/x', { waitMs: 20 }), slow.forUrl('https://a.example/x', { waitMs: 20 })]), [null, null]);
  assert.equal(calls, 1);
  release();
  assert.equal((await slow.forUrl('https://a.example/x', { waitMs: 1000 })).paid_on, '2026-10-11');
  assert.equal(calls, 1);

  // Four questions out at a time; what comes on top waits for a later check.
  let open = 0; let most = 0;
  const many = createDeliveryElsewhere({ sources: [nohumansSource()], listed: async () => true, fetchImpl: async () => { most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 5)); open--; return known({ id: 'a', status: 'verified', paid_verified: true, paid_verified_at: T1 }); } });
  const hundred = await Promise.all(Array.from({ length: 100 }, (_, i) => many.forUrl(`https://a.example/${i}`, { waitMs: 1000 })));
  assert.deepEqual([most, hundred.filter(Boolean).length], [4, 4]);

  let answer = () => new Response('slow down', { status: 429 });
  calls = 0;
  const limited = createDeliveryElsewhere({ sources: [nohumansSource()], listed: async () => true, now: () => time, fetchImpl: async () => { calls++; return answer(); } });
  const error = console.error; console.error = () => {};
  try {
    const at = async (minutes, url) => { time = minutes * 60_000; await limited.forUrl(url, { waitMs: 1000 }); return calls; };
    assert.equal(await at(0, 'https://a.example/1'), 1);
    assert.equal(await at(59, 'https://a.example/2'), 1, 'an hour of rest after a 429');
    answer = () => new Response('later', { status: 429, headers: { 'retry-after': '7200' } });
    assert.equal(await at(61, 'https://a.example/3'), 2);
    assert.equal(await at(180, 'https://a.example/4'), 2, 'as long as its Retry-After says');
    answer = () => new Response('oops', { status: 500 });
    assert.equal(await at(182, 'https://a.example/5'), 3);
    assert.equal(await at(182.5, 'https://a.example/6'), 3);
    answer = () => { throw new Error('no connection'); };
    assert.equal(await at(184, 'https://a.example/7'), 4);
    answer = () => known({ id: 'a', status: 'verified', paid_verified: true, paid_verified_at: T1 });
    assert.equal(await at(1000, 'https://a.example/old'), 5);
    answer = () => new Response('oops', { status: 503 });
    time = 1000 * 60_000 + TTL_MS + 1;
    assert.equal(await limited.forUrl('https://a.example/old', { waitMs: 1000 }), null, 'an answer older than six hours is not shown');
    answer = () => new Response('<html>no such page</html>', { status: 404 });
    calls = 4;
    assert.equal(await at(3000, 'https://a.example/html'), 5);
    assert.equal(await at(3000.1, 'https://a.example/html'), 5, 'not known there: kept');
    answer = unknown;
    calls = 4;
    assert.equal(await at(3000.2, 'https://a.example/8'), 5, 'and asking goes on');
  } finally { console.error = error; }
});

test('loadPayApiCatalog: with evidence, the routes it paid and got product from, as [day, verified, listing page]; the latest payment wins', async () => {
  const results = [
    { base_url: 'https://lint.example/lint/one', marketplace_url: 'https://payapi.market/api/lint', verified_routes: [{ route: '/lint/one', method: 'POST', verified_at: '2026-09-03T09:15:37+00:00', receipt_url: 'https://basescan.org/tx/0x1' }] },
    { base_url: 'https://two.example/a', marketplace_url: 'https://payapi.market/api/two', verified_routes: [{ route: '/lint/one', verified_at: 'not a day' }, { route: 'https://lint.example/lint/one', verified_at: '2026-10-01T00:00:00Z' }] },
    { base_url: 'https://never.example/x', marketplace_url: 'https://payapi.market/api/never', verified_routes: [] },
  ];
  const evidence = new Map();
  await loadPayApiCatalog({ evidence, sleep: async () => {}, fetchImpl: async () => Response.json({ results }) });
  assert.deepEqual(Object.fromEntries(evidence), { [keyOf('https://lint.example/lint/one')]: ['2026-10-01', 'verified', 'https://payapi.market/api/two'] });
});

const file = (endpoints) => ({ version: 1, updated: '2026-10-26', endpoints });
// PayAPI Market's file as it is read, and a second one like it.
const sources = () => [{ name: 'Other', license: 'CC BY 4.0', listing: (id) => `https://other.example/l/${id}` }, SOURCES.find((s) => s.name === 'PayAPI Market')].map((s) => ({ ...s, url: `https://x/${s.name}.json` }));

test('createDeliveryElsewhere: finds an endpoint by origin + path in each source, the latest purchase first, with listing links', async () => {
  let calls = 0;
  const files = {
    Other: file({ [keyOf('https://a.example/v1/fees')]: ['2026-10-10', 'verified', 'aaa-111'], [keyOf('https://bad.example/x')]: ['not a day', 'verified', 'z'] }),
    'PayAPI Market': file({ [keyOf('https://a.example/v1/fees')]: ['2026-10-20', 'verified', 'https://payapi.market/api/fees'], [keyOf('https://p.example/only')]: ['2026-09-01', 'verified', 'https://evil.example/x'] }),
  };
  const delivery = createDeliveryElsewhere({ sources: sources(), fetchImpl: async (u) => { calls++; return Response.json(files[decodeURIComponent(new URL(u).pathname.slice(1, -5))]); } });
  const both = await delivery.forUrl('https://a.example/v1/fees?ignored=1', { waitMs: 1000 });
  assert.deepEqual([both.source, both.paid_on, both.listing], ['PayAPI Market', '2026-10-20', 'https://payapi.market/api/fees']);
  assert.deepEqual(both.sources.map((h) => [h.source, h.paid_on, h.listing, h.license ?? null]), [
    ['PayAPI Market', '2026-10-20', 'https://payapi.market/api/fees', null],
    ['Other', '2026-10-10', 'https://other.example/l/aaa-111', 'CC BY 4.0'],
  ]);
  assert.equal((await delivery.forUrl('https://p.example/only')).listing, null, 'a link off payapi.market is not passed on');
  assert.equal(await delivery.forUrl('https://bad.example/x'), null, 'an entry without a day is dropped');
  assert.equal(await delivery.forUrl('https://other.example/'), null);
  assert.equal(await delivery.forUrl('not a url'), null);
  assert.equal(calls, 2, 'each file loaded once, then kept');
  // One source down: the other still answers.
  const half = createDeliveryElsewhere({ sources: sources(), fetchImpl: async (u) => (u.includes('PayAPI') ? new Response('no', { status: 404 }) : Response.json(files.Other)) });
  assert.equal((await half.forUrl('https://a.example/v1/fees', { waitMs: 1000 })).source, 'Other');
});

test('preflight: an endpoint others bought and got an answer from adds an info line naming every source, and a signal; the verdict stays', async () => {
  const origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
    const challenge = { x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}`, mimeType: 'application/json', description: 'x' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x6B0F4651eD42893ab58139938175E4a69f175F25', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    res.end(JSON.stringify(challenge));
  });
  const url = `${origin}/paid`;
  const safeFetch = createSafeFetch({ allowPrivate: true });
  const plain = await preflight(url, { safeFetch });
  const nohumans = { source: 'nohumans.directory', paid_on: '2026-09-10', status: 'failing', listing: 'https://nohumans.directory/l/bbb-222' };
  const payapi = { source: 'PayAPI Market', paid_on: '2026-10-20', status: 'verified', listing: 'https://payapi.market/api/x' };
  const failing = { forUrl: async () => ({ ...payapi, sources: [payapi, nohumans] }) };
  const seen = await preflight(url, { safeFetch, delivery: failing });
  assert.equal(seen.verdict, plain.verdict);
  const line = seen.reasons.find((r) => r.code === 'delivered_elsewhere');
  assert.equal(line.level, 'info');
  assert.equal(line.message, "Bought with real USDC, and the answer came: PayAPI Market on 2026-10-20, nohumans.directory on 2026-09-10 (failing that directory's checks since).");
  assert.equal(seen.signals.delivered_elsewhere.listing, 'https://payapi.market/api/x');
  assert.equal(seen.signals.delivered_elsewhere.sources.length, 2);
  assert.ok(!plain.reasons.some((r) => r.code === 'delivered_elsewhere') && !plain.signals.delivered_elsewhere);
  const down = await preflight(url, { safeFetch, delivery: { forUrl: async () => { throw new Error('down'); } } });
  assert.equal(down.verdict, plain.verdict, 'a failing source changes nothing');
});

test('OpenClaw grades: the latest graded purchase per endpoint, delivered or failed, with its reason and report link', async () => {
  const feed = { grades: [
    { url: 'https://a.example/v1/x?q=1', date: '2026-10-20', delivered: true, report: 'https://openclaw.example/r/1' },
    { url: 'https://a.example/v1/x', date: '2026-10-31T12:00:00Z', delivered: false, reason: 'paid, but GET\n returned only a usage note', report: 'javascript:alert(1)' },
    { url: 'https://b.example/v1/y', date: '2026-10-29', delivered: true },
    { url: 'https://b.example/v1/y', date: '2026-10-01', delivered: false, reason: 'older' },
    { url: 'not a url', date: '2026-10-29', delivered: true },
    { url: 'https://c.example/z', date: 'yesterday', delivered: false },
    { url: 'https://d.example/z', date: '2026-10-29', delivered: 'yes' },
  ] };
  const delivery = createDeliveryElsewhere({ sources: [openClawSource('https://openclaw.example/grades.json')], fetchImpl: async () => Response.json(feed) });
  const a = await delivery.forUrl('https://a.example/v1/x', { waitMs: 1000 });
  assert.deepEqual([a.source, a.paid_on, a.status, a.reason, a.listing], ['OpenClaw', '2026-10-31', 'failed', 'paid, but GET returned only a usage note', null]);
  const b = await delivery.forUrl('https://b.example/v1/y');
  assert.deepEqual([b.status, b.paid_on, b.reason ?? null], ['delivered', '2026-10-29', null]);
  assert.equal(await delivery.forUrl('https://c.example/z'), null);
  assert.equal(await delivery.forUrl('https://d.example/z'), null);
  assert.ok(!SOURCES.some((x) => x.name === 'OpenClaw'), 'off without OPENCLAW_GRADES_URL');
});

test('preflight: a grader paid and got no usable answer is an info line next to the verdict; one that got an answer stays under delivered', async () => {
  const origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
    const challenge = { x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}`, mimeType: 'application/json', description: 'x' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x6B0F4651eD42893ab58139938175E4a69f175F25', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    res.end(JSON.stringify(challenge));
  });
  const url = `${origin}/paid`;
  const safeFetch = createSafeFetch({ allowPrivate: true });
  const failed = { source: 'OpenClaw', paid_on: '2026-10-31', status: 'failed', reason: 'GET returned only a usage note', listing: null };
  const payapi = { source: 'PayAPI Market', paid_on: '2026-10-20', status: 'verified', listing: 'https://payapi.market/api/x' };
  const seen = await preflight(url, { safeFetch, delivery: { forUrl: async () => ({ ...failed, sources: [failed, payapi] }) } });
  assert.equal(seen.verdict, 'go');
  assert.equal(seen.reasons.find((r) => r.code === 'failed_elsewhere').message, 'Bought with real USDC, and no usable answer came: OpenClaw on 2026-10-31 (GET returned only a usage note).');
  // nohumans.directory's request_dependent purchase: its own line, not "no usable answer", and not "delivered" either.
  const req = { source: 'nohumans.directory', paid_on: '2026-11-17', status: 'request_dependent', reason: 'their own request was refused or answered in a form the seller did not declare: missing params', listing: 'https://nohumans.directory/l/req-2' };
  const own = await preflight(url, { safeFetch, delivery: { forUrl: async () => ({ ...req, sources: [req] }) } });
  assert.equal(own.verdict, 'go');
  assert.ok(!own.reasons.some((r) => r.code === 'failed_elsewhere' || r.code === 'delivered_elsewhere'));
  const q = { source: 'nohumans.directory', paid_on: '2026-11-17', status: 'quality', reason: 'stale data', listing: null };
  const stale = await preflight(url, { safeFetch, delivery: { forUrl: async () => ({ ...q, sources: [q] }) } });
  assert.ok(!stale.reasons.some((r) => r.code === 'failed_elsewhere' || r.code === 'delivered_elsewhere'));
  assert.equal(stale.reasons.find((r) => r.code === 'answer_off_elsewhere').message, 'Bought with real USDC, and an answer came, but not as promised: nohumans.directory on 2026-11-17 (stale data).');
  assert.equal(own.reasons.find((r) => r.code === 'request_failed_elsewhere').message, "Bought with real USDC, and that buyer's own request failed: nohumans.directory on 2026-11-17 (their own request was refused or answered in a form the seller did not declare: missing params). A request in the shape the seller declares may well work.");
  assert.equal(seen.reasons.find((r) => r.code === 'delivered_elsewhere').message, 'Bought with real USDC, and the answer came: PayAPI Market on 2026-10-20.');
  const onlyFailed = await preflight(url, { safeFetch, delivery: { forUrl: async () => ({ ...failed, sources: [failed] }) } });
  assert.ok(!onlyFailed.reasons.some((r) => r.code === 'delivered_elsewhere'));
});

test('OpenClaw feed as published (rows[]): failed only with a tx hash, "y:"/"n:" prefixes and masked reasons dropped', async () => {
  const feed = { source: 'OpenClaw paid x402 pings', listed: false, rows: [
    { url: 'https://a.example/hello', host: 'a.example', date: '2026-10-31 06:11:00 ET', tx_hash: '0x6b', delivered: false, reason: 'n: paid hello endpoint returns only {status: ok}', grade_0_100: 70 },
    { url: 'https://b.example/x', host: 'b.example', date: '2026-10-31 06:11:34 ET', tx_hash: '0x55', delivered: true, reason: 'y: 24 billboard ad placements' },
    { url: 'https://c.example/v1', host: 'c.example', date: '2026-10-30 10:00:00 ET', tx_hash: null, delivered: false, reason: 'skipped: x402 v1-only accept' },
    { url: 'https://d.example/q', host: 'd.example', date: '2026-10-30 10:00:00 ET', tx_hash: '0x77', delivered: false, reason: 'masked' },
    { url: 'https://e.example/p', host: 'e.example', date: '2026-10-30 10:00:00 ET', tx_hash: '0x88', delivered: false, reason: 'partial: catalog, not data' },
  ] };
  const delivery = createDeliveryElsewhere({ sources: [openClawSource('https://openclawproductions.com/api/v1/graded')], fetchImpl: async () => Response.json(feed) });
  const a = await delivery.forUrl('https://a.example/hello', { waitMs: 1000 });
  assert.deepEqual([a.status, a.paid_on, a.reason], ['failed', '2026-10-31', 'paid hello endpoint returns only {status: ok}']);
  assert.equal((await delivery.forUrl('https://b.example/x')).status, 'delivered');
  assert.equal(await delivery.forUrl('https://c.example/v1'), null, 'not paid: not a failed purchase');
  const d = await delivery.forUrl('https://d.example/q');
  assert.deepEqual([d.status, d.reason ?? null], ['failed', null]);
  assert.equal((await delivery.forUrl('https://e.example/p')).reason, 'partial: catalog, not data');
});

test('ARP outcomes feed (arp.x402-outcomes/2): the latest outcome per endpoint, failed with the payer\'s reason and how many wallets said it', async () => {
  // Records as ARP's docs (apps/web/public/docs/x402-feed.md) show them.
  const rec = (o) => ({ endpoint: null, endpoint_canonical: 'https://api.example.com/x402/weather', outcome: 'failed', reason: 'no-delivery', domain: null, settlement_tx: '0x1111111111111111111111111111111111111111111111111111111111111111', network: 'eip155:8453', payer: '0xaaa', pay_to: '0xbbb', amount: '20000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', paid_at: '2026-11-09T19:32:02.000Z', writer: '0xaaa', line_id: '0x1', written_at: '2026-11-09T20:00:00.000Z', ...o });
  const feed = { schema: 'arp.x402-outcomes/2', records: [
    rec({ endpoint: 'http://www.api.example.com/x402/weather/?email=me@example.com' }),
    rec({ payer: '0xccc', settlement_tx: '0x2222222222222222222222222222222222222222222222222222222222222222', paid_at: '2026-11-10T08:00:00.000Z' }),
    rec({ payer: '0xAAA', settlement_tx: '0x3333333333333333333333333333333333333333333333333333333333333333', paid_at: '2026-11-08T08:00:00.000Z' }), // the same wallet again, older
    rec({ endpoint_canonical: 'https://b.example/v1/y', outcome: 'worked', reason: null, settlement_tx: '0x4444444444444444444444444444444444444444444444444444444444444444' }),
    rec({ endpoint_canonical: 'https://c.example/no-tx', settlement_tx: '0x12' }),
    rec({ endpoint_canonical: 'https://d.example/odd', outcome: 'maybe' }),
  ], by_endpoint: {}, skipped: { count: 0, reasons: {} }, truncated: false };
  const delivery = createDeliveryElsewhere({ sources: [arpSource('https://arp.example/feeds/x402-outcomes.json')], fetchImpl: async () => Response.json(feed) });
  const a = await delivery.forUrl('https://api.example.com/x402/weather?q=1', { waitMs: 1000 });
  assert.deepEqual([a.source, a.paid_on, a.status, a.reason, a.listing], ['ARP', '2026-11-10', 'failed', "paid, got nothing back; the payer's word, 2 wallets", 'https://basescan.org/tx/0x2222222222222222222222222222222222222222222222222222222222222222']);
  const b = await delivery.forUrl('https://b.example/v1/y');
  assert.deepEqual([b.status, b.reason], ['delivered', "the payer's word, 1 wallet"]);
  assert.equal(await delivery.forUrl('https://c.example/no-tx'), null, 'no settlement tx, no record');
  assert.equal(await delivery.forUrl('https://d.example/odd'), null);
  assert.ok(!JSON.stringify(a).includes('me@example.com'), 'a query value from the payer\'s call never shows');
  assert.ok(SOURCES.some((x) => x.name === 'ARP'), 'read by default');

  // Version 5 (4 Dec 2026): buyer-side failures don't count against the seller; signed and payee-checked lines say so.
  const v5 = { schema: 'arp.x402-outcomes/5', records: [
    rec({ endpoint_canonical: 'https://e.example/slow', reason: 'timed-out', settlement_tx: '0x5555555555555555555555555555555555555555555555555555555555555555' }),
    rec({ endpoint_canonical: 'https://e.example/slow', reason: 'proof-only', settlement_tx: '0x6666666666666666666666666666666666666666666666666666666666666666', paid_at: '2026-11-11T08:00:00.000Z' }),
    rec({ endpoint_canonical: 'https://f.example/ok', outcome: 'worked', reason: null, settlement_tx: '0x7777777777777777777777777777777777777777777777777777777777777777', signed_by_payer: true, payee_check: 'live' }),
    rec({ endpoint_canonical: 'https://g.example/bad', settlement_tx: '0x8888888888888888888888888888888888888888888888888888888888888888', signed_by_payer: false, payee_check: 'unchecked' }),
  ] };
  const d5 = createDeliveryElsewhere({ sources: [arpSource('https://arp.example/feeds/x402-outcomes.json')], fetchImpl: async () => Response.json(v5) });
  assert.equal(await d5.forUrl('https://e.example/slow', { waitMs: 1000 }), null, 'timed-out and proof-only are the buyer\'s side');
  assert.equal((await d5.forUrl('https://f.example/ok')).reason, "the payer's word (signed), 1 wallet; payee checked against its 402");
  assert.equal((await d5.forUrl('https://g.example/bad')).reason, "paid, got nothing back; the payer's word, 1 wallet; payee not checked");
  assert.match(SOURCES.find((x) => x.name === 'ARP').url, /^https:\/\/arp\.intuition\.box\/feeds\/x402-outcomes\.json$/);

  // ARP's feed as published today: empty, nothing found, nothing thrown.
  const empty = createDeliveryElsewhere({ sources: [arpSource('https://arp.example/x.json')], fetchImpl: async () => Response.json({ schema: 'arp.x402-outcomes/2', records: [], by_endpoint: {} }) });
  assert.equal(await empty.forUrl('https://api.example.com/x402/weather', { waitMs: 1000 }), null);
});

test('vet402 Celo sellers list: delivered rows only, latest method wins, listing and optional payTo/tx', async () => {
  const feed = { license: 'CC-BY-4.0', next_cursor: 'would-page', rows: [
    vet402Row({ url: 'https://a.example/v1/x', method: 'GET', last_delivered_at_30d: '2026-12-20T00:00:00Z' }),
    vet402Row({ url: 'https://a.example/v1/x', method: 'POST', last_delivered_at_30d: '2026-12-24T12:00:00Z', record_url: 'https://vet402.com/observatory/e/newer' }),
    vet402Row({ url: 'https://b.example/y', last_delivered_network_30d: 'eip155:8453' }),
    vet402Row({ url: 'https://b.example/listed-on-base', network: 'eip155:8453' }),
    vet402Row({ url: 'https://b.example/no-network', last_delivered_network_30d: null }),
    vet402Row({ url: 'https://c.example/z', last_delivered_at_30d: null }),
    vet402Row({ url: 'https://d.example/w', last_delivered_at_30d: 'not-a-day' }),
    vet402Row({ url: 'https://d.example/far', last_delivered_at_30d: '+010000-01-15T00:00:00.000Z' }),
    vet402Row({ url: 'not a url', last_delivered_at_30d: '2026-12-24T00:00:00Z' }),
    vet402Row({ url: 'https://evil.example/l', record_url: 'https://vet402.com.evil.example/observatory/e/x' }),
    vet402Row({
      url: 'https://rich.example/r',
      last_delivered_pay_to_30d: '0xAabbCcDdEeFf00112233445566778899aabbCcDd',
      last_delivered_tx_30d: '0x' + 'a'.repeat(64),
    }),
    vet402Row({
      url: 'https://bad-extra.example/r',
      last_delivered_pay_to_30d: '0xshort',
      last_delivered_tx_30d: '0x12',
      record_url: 'https://vet402.com/observatory/e/bad',
    }),
  ] };
  const delivery = createDeliveryElsewhere({ sources: [vet402Source(VET402_URL)], fetchImpl: async () => Response.json(feed) });
  const a = await delivery.forUrl('https://a.example/v1/x?q=1', { waitMs: 1000 });
  assert.deepEqual([a.source, a.paid_on, a.status, a.listing, a.license], ['vet402', '2026-12-24', 'delivered', 'https://vet402.com/observatory/e/newer', 'CC BY 4.0']);
  assert.equal(a.network, 'eip155:42220');
  assert.equal(a.method, 'POST', 'the method of the delivery that is shown');
  assert.equal(await delivery.forUrl('https://b.example/y'), null, 'listed on Celo, paid on Base: dropped');
  assert.equal((await delivery.forUrl('https://b.example/listed-on-base')).source, 'vet402', 'listed on Base, paid on Celo: kept');
  assert.equal(await delivery.forUrl('https://b.example/no-network'), null, 'paid chain not given: dropped');
  assert.equal(await delivery.forUrl('https://c.example/z'), null, 'no delivery date');
  assert.equal(await delivery.forUrl('https://d.example/w'), null, 'bad date');
  assert.equal(await delivery.forUrl('https://d.example/far'), null, 'a year of five digits');
  assert.equal((await delivery.forUrl('https://evil.example/l')).listing, null, 'record host must be vet402.com');
  const rich = await delivery.forUrl('https://rich.example/r');
  assert.equal(rich.pay_to, '0xAabbCcDdEeFf00112233445566778899aabbCcDd');
  assert.equal(rich.tx, `https://celoscan.io/tx/0x${'a'.repeat(64)}`);
  const slim = await delivery.forUrl('https://bad-extra.example/r');
  assert.equal(slim.listing, 'https://vet402.com/observatory/e/bad');
  assert.equal(slim.pay_to, undefined);
  assert.equal(slim.tx, undefined);
  assert.ok(SOURCES.some((s) => s.name === 'vet402'), 'read by default');
});

test('vet402: catalog refresh every six hours; fetch never carries the URL being checked', async () => {
  const target = 'https://seller.example/secret-path';
  const fetched = [];
  let clock = 1_000_000;
  const now = () => clock;
  const delivery = createDeliveryElsewhere({
    sources: [vet402Source(VET402_URL)],
    fetchImpl: async (u) => { fetched.push(String(u)); return Response.json({ rows: [vet402Row({ url: target })] }); },
    now,
  });
  await delivery.forUrl(target, { waitMs: 2000 });
  clock += TTL_MS - 1;
  await delivery.forUrl(target, { waitMs: 2000 });
  clock += 2;
  await delivery.forUrl(target, { waitMs: 2000 });
  assert.equal(fetched.length, 2, 'one load, then again after TTL');
  assert.ok(fetched.every((u) => u === VET402_URL));
  assert.ok(!fetched.some((u) => u.includes('seller.example')));
});

test('preflight: vet402 delivered_elsewhere wording for payTo match, mismatch, and no Celo on the 402', async () => {
  const celoUsdc = '0xceba9300f2b948710d2653dd7b07f33a8b32118c';
  const origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
    const base = { scheme: 'exact', network: 'eip155:42220', amount: '10000', asset: celoUsdc, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } };
    const accepts = req.url === '/base-only'
      ? [{ ...base, network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x6B0F4651eD42893ab58139938175E4a69f175F25', extra: { name: 'USD Coin', version: '2' } }]
      : req.url === '/no-celo'
        ? [{ ...base, network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x6B0F4651eD42893ab58139938175E4a69f175F25', extra: { name: 'USD Coin', version: '2' } }]
        : [{ ...base, payTo: '0xAabbCcDdEeFf00112233445566778899aabbCcDd' }, { ...base, payTo: '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' }];
    const challenge = { x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}`, mimeType: 'application/json', description: 'x' }, accepts };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    res.end(JSON.stringify(challenge));
  });
  const safeFetch = createSafeFetch({ allowPrivate: true });
  const vet = (payTo) => ({ source: 'vet402', paid_on: '2026-12-24', status: 'delivered', listing: 'https://vet402.com/observatory/e/x', license: 'CC BY 4.0', network: 'eip155:42220', ...(payTo ? { pay_to: payTo } : {}) });
  const delivery = (payTo) => ({ forUrl: async () => ({ ...vet(payTo), sources: [vet(payTo)] }) });
  const plain = await preflight(`${origin}/celo`, { safeFetch });
  const match = await preflight(`${origin}/celo`, { safeFetch, delivery: delivery('0xaabbccddeeff00112233445566778899aabbccdd') });
  const mismatch = await preflight(`${origin}/celo`, { safeFetch, delivery: delivery('0x0000000000000000000000000000000000000001') });
  const noCelo = await preflight(`${origin}/no-celo`, { safeFetch, delivery: delivery('0xaabbccddeeff00112233445566778899aabbccdd') });
  assert.equal(match.verdict, plain.verdict);
  assert.equal(mismatch.verdict, plain.verdict);
  assert.equal(noCelo.verdict, plain.verdict);
  assert.equal(match.reasons.find((r) => r.code === 'delivered_elsewhere').message, 'Bought with real USDC, and the answer came: vet402 on 2026-12-24 (on Celo, to the same payTo).');
  assert.equal(mismatch.reasons.find((r) => r.code === 'delivered_elsewhere').message, 'Bought with real USDC, and the answer came: vet402 on 2026-12-24 (on Celo, to a payTo this 402 does not name).');
  assert.equal(noCelo.reasons.find((r) => r.code === 'delivered_elsewhere').message, 'Bought with real USDC, and the answer came: vet402 on 2026-12-24 (on Celo).');
  // The purchase used another method than the one probed here (GET): the line says so.
  const post = await preflight(`${origin}/celo`, { safeFetch, delivery: { forUrl: async () => ({ ...vet(), method: 'POST', sources: [{ ...vet(), method: 'POST' }] }) } });
  assert.equal(post.reasons.find((r) => r.code === 'delivered_elsewhere').message, 'Bought with real USDC, and the answer came: vet402 on 2026-12-24 (a POST on Celo).');
  const get = await preflight(`${origin}/celo`, { safeFetch, delivery: { forUrl: async () => ({ ...vet(), method: 'GET', sources: [{ ...vet(), method: 'GET' }] }) } });
  assert.equal(get.reasons.find((r) => r.code === 'delivered_elsewhere').message, 'Bought with real USDC, and the answer came: vet402 on 2026-12-24 (on Celo).');
  // PayAPI wording unchanged beside vet402.
  const mix = await preflight(`${origin}/celo`, { safeFetch, delivery: { forUrl: async () => ({ source: 'PayAPI Market', paid_on: '2026-10-20', status: 'verified', listing: 'https://payapi.market/x', sources: [vet('0xaabbccddeeff00112233445566778899aabbccdd'), { source: 'PayAPI Market', paid_on: '2026-10-20', status: 'verified', listing: 'https://payapi.market/x' }] }) } });
  assert.match(mix.reasons.find((r) => r.code === 'delivered_elsewhere').message, /vet402 on 2026-12-24 \(on Celo, to the same payTo\), PayAPI Market on 2026-10-20\./);
});

test('VET402_DELIVERY_URL=off drops the default source', () => {
  const path = require.resolve('../lib/delivery-elsewhere');
  const prev = process.env.VET402_DELIVERY_URL;
  process.env.VET402_DELIVERY_URL = 'off';
  delete require.cache[path];
  try {
    const { SOURCES: off } = require('../lib/delivery-elsewhere');
    assert.ok(!off.some((s) => s.name === 'vet402'));
  } finally {
    if (prev === undefined) delete process.env.VET402_DELIVERY_URL;
    else process.env.VET402_DELIVERY_URL = prev;
    delete require.cache[path];
    require('../lib/delivery-elsewhere');
  }
});

test('vet402: two deliveries on one day, the later one wins in either order', () => {
  const early = vet402Row({ url: 'https://a.example/v1/x', method: 'GET', last_delivered_at_30d: '2026-12-24T01:00:00Z', record_url: 'https://vet402.com/observatory/e/early' });
  const late = vet402Row({ url: 'https://a.example/v1/x', method: 'POST', last_delivered_at_30d: '2026-12-24T23:00:00Z', record_url: 'https://vet402.com/observatory/e/late' });
  for (const rows of [[early, late], [late, early]]) {
    const [entry] = [...vet402Source(VET402_URL).parse({ rows }).values()];
    assert.deepEqual(entry.slice(0, 3), ['2026-12-24', 'delivered', 'https://vet402.com/observatory/e/late']);
  }
});

test('vet402: the 90 day list is the default, and its field names are read', async () => {
  const src = SOURCES.find((s) => s.name === 'vet402');
  assert.equal(src.url, 'https://vet402.com/api/v1/delivery/sellers.json?window_days=90&network=eip155:42220');
  const payTo = '0xAabbCcDdEeFf00112233445566778899aabbCcDd';
  const row = { url: 'https://old.example/r', method: 'GET', network: 'eip155:42220', listed: true, last_delivered_network: 'eip155:42220', last_delivered_at: '2026-11-27T02:44:47.321Z', last_delivered_pay_to: payTo, last_delivered_tx: '0x' + 'b'.repeat(64), record_url: 'https://vet402.com/observatory/e/old' };
  const rows = [row, { ...row, url: 'https://old.example/base', last_delivered_network: 'eip155:8453' }];
  const delivery = createDeliveryElsewhere({ sources: [src], fetchImpl: async () => Response.json({ window_days: 90, rows }) });
  const got = await delivery.forUrl('https://old.example/r', { waitMs: 1000 });
  assert.deepEqual([got.source, got.paid_on, got.pay_to, got.tx, got.listing], ['vet402', '2026-11-27', payTo, `https://celoscan.io/tx/0x${'b'.repeat(64)}`, 'https://vet402.com/observatory/e/old']);
  assert.equal(await delivery.forUrl('https://old.example/base'), null, 'paid on Base: dropped');
});

test('an address that is not listed takes no place from one that is', async () => {
  let go;
  const gate = new Promise((r) => { go = r; });
  const asked = [];
  const d = createDeliveryElsewhere({ sources: [nohumansSource()], listed: async (u) => { await gate; return u.endsWith('/listed'); }, fetchImpl: async (u) => { asked.push(u); return known({ id: 'a', status: 'verified', paid_verified: true, paid_verified_at: T1 }); } });
  const all = [1, 2, 3, 4, 'listed'].map((x) => d.forUrl(`https://a.example/${x}`, { waitMs: 1000 }));
  go();
  assert.deepEqual((await Promise.all(all)).map(Boolean), [false, false, false, false, true]);
  assert.equal(asked.length, 1);
});

test('the web routes: one endpoint may ask live, a batch may not', async () => {
  const { createApp } = require('../server');
  const asked = [];
  const track = { days_checked: 1, days_payable: 1, payable_ratio: 1, last: 'g', streak: 1, days: ['2026-12-31'], updated: 'x', history: 'g' };
  const app = createApp({
    env: {}, status: { snapshot: async () => ({}) }, bazaarIndex: { lookup: async () => null },
    trustIndex: { lookup: async () => ({ ...track }), summary: () => null, seller: async () => null, updated: () => null, refresh: async () => {} },
    deliveryElsewhere: { refresh: async () => {}, forUrl: async (url, opts) => { asked.push([url, opts.live]); return null; } },
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); servers.push(s); });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/api/trust?url=${encodeURIComponent('https://a.example/one')}`)).status, 200);
  const batch = await fetch(`${base}/api/trust/batch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ urls: ['https://a.example/1', 'https://a.example/2'] }) });
  assert.equal((await batch.json()).found, 2);
  assert.deepEqual(asked, [['https://a.example/one', true], ['https://a.example/1', false], ['https://a.example/2', false]]);
});
