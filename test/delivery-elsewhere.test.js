// Delivery evidence from nohumans.directory and PayAPI Market: the plan collects the endpoints they bought and got an
// answer from (lib/trust-scan.js loadNohumansCatalog, loadPayApiCatalog), lib/delivery-elsewhere.js reads
// delivery-nohumans.json and delivery-payapi.json, and the pre-payment check shows it as information next to its own
// verdict. Local sellers and fake fetches, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadNohumansCatalog, loadPayApiCatalog } = require('../lib/trust-scan');
const { createDeliveryElsewhere, openClawSource, arpSource, SOURCES } = require('../lib/delivery-elsewhere');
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

test('loadNohumansCatalog: with evidence, the listings bought and delivered by key, as [day, status, id]', async () => {
  const results = [
    { id: 'aaa-111', endpoint_url: 'https://a.example/v1/fees', status: 'verified', paid_verified: true, paid_verified_at: 1791676800 },
    { id: 'bbb-222', endpoint_url: 'https://b.example/v1/feed', status: 'failing', paid_verified: true, paid_verified_at: 1789084800 },
    { id: 'ccc-333', endpoint_url: 'https://c.example/v1/x', status: 'verified', paid_verified: false, paid_verified_at: null },
    { id: 'ddd-444', endpoint_url: 'https://d.example/mcp', status: 'verified', paid_verified: true, paid_verified_at: 1791676800 },
  ];
  const evidence = new Map();
  const list = await loadNohumansCatalog({ evidence, sleep: async () => {}, fetchImpl: async () => Response.json({ next_offset: null, results }) });
  assert.equal(list.length, 3);
  assert.deepEqual(Object.fromEntries(evidence), {
    [keyOf('https://a.example/v1/fees')]: ['2026-10-11', 'verified', 'aaa-111'],
    [keyOf('https://b.example/v1/feed')]: ['2026-09-11', 'failing', 'bbb-222'],
  });
  // Without a Map nothing is collected, and the entries stay the same.
  assert.deepEqual(await loadNohumansCatalog({ sleep: async () => {}, fetchImpl: async () => Response.json({ next_offset: null, results }) }), list);
});

test('loadNohumansCatalog: a failed latest purchase replaces the entry with its failure_kind from the listing record', async () => {
  const results = [
    { id: 'any-1', endpoint_url: 'https://a.example/v1/x', status: 'verified', paid_verified: true, paid_verified_at: 1791676800, latest_purchase_delivered: false, latest_purchase_at: 1794900597 },
    { id: 'req-2', endpoint_url: 'https://b.example/v1/y', status: 'verified', paid_verified: false, latest_purchase_delivered: false, latest_purchase_at: 1794900597 },
    { id: 'qua-3', endpoint_url: 'https://c.example/v1/z', status: 'failing', paid_verified: false, latest_purchase_delivered: false, latest_purchase_at: 1794900597 },
    { id: 'unk-4', endpoint_url: 'https://d.example/v1/w', status: 'verified', paid_verified: true, paid_verified_at: 1791676800, latest_purchase_delivered: false, latest_purchase_at: 1794900597 },
    { id: 'down-5', endpoint_url: 'https://e.example/v1/v', status: 'verified', paid_verified: false, latest_purchase_delivered: false, latest_purchase_at: 1794900597 },
    { id: 'ok-6', endpoint_url: 'https://f.example/v1/u', status: 'verified', paid_verified: true, paid_verified_at: 1791676800, latest_purchase_delivered: true, latest_purchase_at: 1794900597 },
  ];
  const records = {
    'any-1': { paid_verification_latest: { failure_kind: 'any_buyer', failure_reason: 'second_402' } },
    'req-2': { paid_verification_latest: { failure_kind: 'request_dependent', failure_reason: 'missing_params' } },
    'qua-3': { paid_verification_latest: { failure_kind: 'quality', failure_reason: 'stale_data' } },
    'unk-4': { paid_verification_latest: { failure_kind: 'something_new' } },
  };
  const asked = [];
  const evidence = new Map();
  await loadNohumansCatalog({ evidence, sleep: async () => {}, fetchImpl: async (u) => {
    const id = decodeURIComponent(new URL(u).pathname.split('/').pop());
    if (id === 'listings') return Response.json({ next_offset: null, results });
    asked.push(id);
    return records[id] ? Response.json(records[id]) : new Response('no', { status: 500 });
  } });
  assert.deepEqual(asked, ['any-1', 'req-2', 'qua-3', 'unk-4', 'down-5'], 'only the listings whose latest purchase failed');
  assert.deepEqual(Object.fromEntries(evidence), {
    [keyOf('https://a.example/v1/x')]: ['2026-11-17', 'failed', 'any-1', 'nothing usable came back, whatever was asked: second 402'],
    [keyOf('https://b.example/v1/y')]: ['2026-11-17', 'request_dependent', 'req-2', 'their own request was refused or answered in a form the seller did not declare: missing params'],
    [keyOf('https://c.example/v1/z')]: ['2026-11-17', 'quality', 'qua-3', 'stale data'],
    [keyOf('https://d.example/v1/w')]: ['2026-10-11', 'verified', 'unk-4'],
    [keyOf('https://f.example/v1/u')]: ['2026-10-11', 'verified', 'ok-6'],
  });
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
// The two trust-data files (nohumans.directory, PayAPI Market); feeds with their own parse (ARP) have their own tests.
const sources = () => SOURCES.filter((s) => !s.parse).map((s) => ({ ...s, url: `https://x/${s.name}.json` }));

test('createDeliveryElsewhere: finds an endpoint by origin + path in each source, the latest purchase first, with listing links', async () => {
  let calls = 0;
  const files = {
    'nohumans.directory': file({ [keyOf('https://a.example/v1/fees')]: ['2026-10-10', 'verified', 'aaa-111'], [keyOf('https://bad.example/x')]: ['not a day', 'verified', 'z'] }),
    'PayAPI Market': file({ [keyOf('https://a.example/v1/fees')]: ['2026-10-20', 'verified', 'https://payapi.market/api/fees'], [keyOf('https://p.example/only')]: ['2026-09-01', 'verified', 'https://evil.example/x'] }),
  };
  const delivery = createDeliveryElsewhere({ sources: sources(), fetchImpl: async (u) => { calls++; return Response.json(files[decodeURIComponent(new URL(u).pathname.slice(1, -5))]); } });
  const both = await delivery.forUrl('https://a.example/v1/fees?ignored=1', { waitMs: 1000 });
  assert.deepEqual([both.source, both.paid_on, both.listing], ['PayAPI Market', '2026-10-20', 'https://payapi.market/api/fees']);
  assert.deepEqual(both.sources.map((h) => [h.source, h.paid_on, h.listing, h.license ?? null]), [
    ['PayAPI Market', '2026-10-20', 'https://payapi.market/api/fees', null],
    ['nohumans.directory', '2026-10-10', 'https://nohumans.directory/l/aaa-111', 'CC BY 4.0'],
  ]);
  assert.equal((await delivery.forUrl('https://p.example/only')).listing, null, 'a link off payapi.market is not passed on');
  assert.equal(await delivery.forUrl('https://bad.example/x'), null, 'an entry without a day is dropped');
  assert.equal(await delivery.forUrl('https://other.example/'), null);
  assert.equal(await delivery.forUrl('not a url'), null);
  assert.equal(calls, 2, 'each file loaded once, then kept');
  // One source down: the other still answers.
  const half = createDeliveryElsewhere({ sources: sources(), fetchImpl: async (u) => (u.includes('PayAPI') ? new Response('no', { status: 404 }) : Response.json(files['nohumans.directory'])) });
  assert.equal((await half.forUrl('https://a.example/v1/fees', { waitMs: 1000 })).source, 'nohumans.directory');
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
  const nohumans = { source: 'nohumans.directory', paid_on: '2026-09-10', status: 'failing', listing: 'https://nohumans.directory/l/bbb-222', license: 'CC BY 4.0' };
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
