'use strict';
// Fizzl Buy's on-chain record of sellers (lib/buy/onchain-record.js): a seller its SAS records show paid more often
// without delivery than with is not paid again; a paid seller that does not deliver gets a record with delivered false.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createOnchainRecord, heldReason, HOLD_DAYS } = require('../lib/buy/onchain-record');
const { candidatesFor } = require('../lib/buy/search');
const { buy, createBudget, BuyError } = require('../lib/buy/purchase');
const { failedPurchaseOf } = require('../lib/buy/attest-hook');
const { aggregate, decodeData, FIELDS } = require('../lib/sas-reputation');
const { serialize } = require('../lib/sas-attester');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createBuyApp } = require('../buy-server');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const NOW = Date.parse('2026-12-18T20:00:00Z');
const DAY = 86400;
const servers = [];
test.after(() => servers.forEach((s) => s.close()));

function seller(amount = '2000') {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const challenge = { x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}`, description: 'weather', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount, asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
      res.statusCode = 402;
      res.setHeader('content-type', 'application/json');
      res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
      res.end(JSON.stringify(challenge));
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}
const result = (url, { usd = 0.002, relevance = 0.95 } = {}) => ({ url, host: new URL(url).host, description: `weather at ${url}`, method: 'GET', example: { place: 'London' }, prices: [{ network: 'Base', usd }], relevance, record: { days: 30, payableDays: 30, ratio: 1 } });
const searchFetch = (results) => async () => Response.json({ query: 'x', results });
const settled = (tx = `0x${'ab'.repeat(32)}`, extra = {}) => Buffer.from(JSON.stringify({ success: true, transaction: tx, network: 'eip155:8453', payer: '0xBuy', ...extra })).toString('base64');

// A reputation reader as lib/sas-reputation.js answers it.
const reputationOf = (sellers, { fail = null } = {}) => ({ sellers: async () => { if (fail) throw new Error(fail); return { configured: true, cluster: 'devnet', sellers }; } });
const row = (seller, purchases, delivered, lastFailedDaysAgo = 1) => ({ seller, purchases, delivered, ...(purchases > delivered ? { last_failed: Math.floor(NOW / 1000) - lastFailedDaysAgo * DAY } : {}) });

test('held: more paid purchases without delivery than with, the last within 30 days; otherwise not', () => {
  const nowMs = NOW;
  const t = (d) => Math.floor(NOW / 1000) - d * DAY;
  assert.match(heldReason({ purchases: 1, delivered: 0, last_failed: t(1) }, { nowMs }), /paid 1 time without delivery, delivered 0 \(last failure 2026-12-17\)/);
  assert.match(heldReason({ purchases: 5, delivered: 2, last_failed: t(3) }, { nowMs }), /paid 3 times without delivery, delivered 2/);
  assert.equal(heldReason({ purchases: 2, delivered: 1, last_failed: t(1) }, { nowMs }), null, 'as many deliveries as failures: kept');
  assert.equal(heldReason({ purchases: 4, delivered: 4 }, { nowMs }), null);
  assert.equal(heldReason({ purchases: 1, delivered: 0, last_failed: t(HOLD_DAYS + 1) }, { nowMs }), null, 'after 30 days without a new failure: one more try');
  assert.equal(heldReason({ purchases: 1, delivered: 0, last_failed: null }, { nowMs }), null, 'no failure date: not held on a guess');
  assert.equal(heldReason(null, { nowMs }), null);
});

test('record: off unless BUY_ONCHAIN_RECORD=on; per host, case-insensitive; a failed read is said, never a hold', async () => {
  assert.equal(createOnchainRecord({ env: {} }).enabled, false);
  const on = createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: reputationOf([row('bad.test', 2, 0), row('good.test', 3, 3)]), now: () => NOW });
  const snap = await on.load();
  assert.equal(snap.cluster, 'devnet');
  assert.deepEqual(snap.record('BAD.test'), { purchases: 2, delivered: 0, last_failed: Math.floor(NOW / 1000) - DAY });
  assert.match(snap.held('bad.test'), /paid 2 times without delivery/);
  assert.equal(snap.held('good.test'), null);
  assert.equal(snap.record('unknown.test'), null);
  assert.equal(snap.held('unknown.test'), null);
  const down = await createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: reputationOf([], { fail: 'Too many requests' }), log: {} }).load();
  assert.deepEqual(down, { error: 'Too many requests' });
  const none = await createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: { sellers: async () => ({ configured: false }) } }).load();
  assert.match(none.error, /no SAS credential/);
});

test('search: a held seller goes after everyone, with why; the others carry their record', async () => {
  const results = [result('https://bad.test/w', { relevance: 1 }), result('https://good.test/w', { relevance: 0.9 }), result('https://new.test/w', { relevance: 0.8 })];
  const snap = await createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: reputationOf([row('bad.test', 1, 0), row('good.test', 3, 3)]), now: () => NOW }).load();
  const out = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results), onchain: snap });
  assert.deepEqual(out.map((c) => c.url), ['https://good.test/w', 'https://new.test/w', 'https://bad.test/w']);
  assert.deepEqual(out[0].onchain, { purchases: 3, delivered: 3 });
  assert.equal(out[1].onchain, undefined);
  assert.match(out[2].held, /on-chain record/);
  const unread = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results), onchain: { error: 'down' } });
  assert.equal(unread[0].url, 'https://bad.test/w', 'an unread record changes nothing');
  assert.equal(unread[0].held, undefined);
});

async function deps({ results, answers = [], checks = [] }) {
  const paid = [];
  const payFetch = async (url, init) => {
    paid.push({ url, method: init.method });
    const a = answers[paid.length - 1] ?? { status: 200, body: { temp_c: 11 } };
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json', ...(a.settlement ? { 'payment-response': a.settlement } : {}) } });
  };
  let n = 0;
  const answerCheck = { enabled: true, check: async () => checks[n++] ?? { delivered: { verdict: 'yes' }, injection: { flagged: false } } };
  const fill = async (_need, c) => ({ fits: true, request: { method: 'GET', url: `${c.url}?place=Amsterdam`, body: undefined }, input: {} });
  return { paid, d: { fill, payFetch, balance: async () => 5_000_000, budget: createBudget({ dailyUsd: 5 }), answerCheck, safeFetch: createSafeFetch({ allowPrivate: true }), capUsd: 0.01, fetch: searchFetch(results) } };
}

test('purchase: a held seller is never paid and does not use up a try; a paid seller that fails is reported once', async () => {
  const bad = await seller();
  const flaky = await seller();
  const good = await seller();
  const host = (u) => new URL(u).host;
  const snap = await createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: reputationOf([row(host(bad), 2, 0)]), now: () => NOW }).load();
  const failed = [];
  const { paid, d } = await deps({
    results: [result(`${bad}/w`, { relevance: 1 }), result(`${flaky}/w`, { relevance: 0.95 }), result(`${good}/w`, { relevance: 0.9 })],
    answers: [{ status: 200, body: 'demo data', settlement: settled() }, { status: 200, body: { temp_c: 11 } }],
    checks: [{ delivered: { verdict: 'no', why: 'a placeholder' } }],
  });
  const out = await buy({ need: 'weather amsterdam' }, { ...d, onchain: snap, onFailedPayment: (f) => failed.push(f) });
  assert.equal(out.service.url, `${good}/w?place=Amsterdam`);
  assert.deepEqual(paid.map((p) => host(p.url)), [host(flaky), host(good)], 'the held seller was not paid');
  assert.equal(out.tried, 2);
  assert.ok(!out.attempts.some((a) => a.url.startsWith(bad)), 'the held seller goes last: the others were tried first');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].url, `${flaky}/w?place=Amsterdam`);
  assert.equal(failed[0].usd, 0.002);
});

test('purchase: held sellers never take the three tries from the others; all held is a 502 without paying', async () => {
  const s = await Promise.all([seller(), seller(), seller(), seller()]);
  const host = (u) => new URL(u).host;
  const snap = await createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: reputationOf(s.slice(0, 3).map((u) => row(host(u), 1, 0))), now: () => NOW }).load();
  const { paid, d } = await deps({ results: s.map((u, i) => result(`${u}/w`, { relevance: 1 - i * 0.05 })) });
  const out = await buy({ need: 'weather amsterdam' }, { ...d, onchain: snap });
  assert.equal(out.service.url, `${s[3]}/w?place=Amsterdam`, 'the fourth seller is still reached');
  assert.equal(paid.length, 1);
  const allHeld = await createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: reputationOf(s.map((u) => row(host(u), 1, 0))), now: () => NOW }).load();
  const second = await deps({ results: s.map((u) => result(`${u}/w`)) });
  await assert.rejects(buy({ need: 'weather amsterdam' }, { ...second.d, onchain: allHeld }), (e) => e instanceof BuyError && e.status === 502 && e.attempts.every((a) => a.step === 'onchain'));
  assert.equal(second.paid.length, 0);
});

test('failed purchase record: only with the seller\'s own Base settlement; it serializes and reads back as not delivered', () => {
  const res = (h, status = 200) => new Response('x', { status, headers: h ? { 'payment-response': h } : {} });
  const p = failedPurchaseOf({ url: 'https://flaky.test/w?place=Amsterdam', res: res(settled(`0x${'AB'.repeat(32)}`)), text: 'demo data', usd: 0.002, wallet: '0xBuyWallet', now: NOW });
  assert.equal(p.payment_tx, `0x${'ab'.repeat(32)}`);
  assert.equal(p.network, 'eip155:8453');
  assert.equal(p.seller, 'flaky.test');
  assert.equal(p.agent_wallet, '0xBuyWallet');
  assert.equal(p.mint, USDC);
  assert.equal(p.amount, '2000');
  assert.equal(p.delivered, false);
  assert.equal(p.checked_at, Math.floor(NOW / 1000));
  const back = decodeData(serialize(p), FIELDS);
  assert.equal(back.delivered, false);
  assert.equal(back.seller, 'flaky.test');
  assert.equal(failedPurchaseOf({ url: 'https://x.test/', res: res(null), text: '', usd: 0.002 }), null, 'no settlement: not known that money left');
  assert.equal(failedPurchaseOf({ url: 'https://x.test/', res: res(settled(undefined, { success: false })), usd: 0.002 }), null);
  assert.equal(failedPurchaseOf({ url: 'https://x.test/', res: res(settled('5xSolanaSig')), usd: 0.002 }), null, 'not a Base transaction');
  assert.equal(failedPurchaseOf({ url: 'https://x.test/', res: res(settled(undefined, { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' })), usd: 0.002 }), null);
  assert.equal(failedPurchaseOf({ url: 'https://x.test/', res: res(settled()), usd: 0 }), null);
});

test('reputation: last_failed is the newest purchase without delivery', () => {
  const a = (payment_tx, delivered, checked_at) => ({ payment_tx, seller: 's.test', delivered, checked_at, amount: '1', mint: 'm', nonce: null });
  const [s] = aggregate([a('1', false, 100), a('2', true, 300), a('3', false, 200)]);
  assert.equal(s.last_failed, 200);
  assert.equal(aggregate([a('4', true, 50)])[0].last_failed, undefined);
});

test('server: the pick names held sellers apart and says whether the record was read; a failed paid seller is attested', async () => {
  const bad = await seller();
  const flaky = await seller();
  const good = await seller();
  const host = (u) => new URL(u).host;
  const attested = [];
  const attester = { enabled: true, maybeAttest: (p) => attested.push(p) };
  const onchain = createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, reputation: reputationOf([row(host(bad), 1, 0), row(host(good), 2, 2)]), now: () => NOW });
  const { d } = await deps({
    results: [result(`${bad}/w`, { relevance: 1 }), result(`${flaky}/w`, { relevance: 0.95 }), result(`${good}/w`, { relevance: 0.9 })],
    answers: [{ status: 500, body: { error: 'down' }, settlement: settled() }, { status: 200, body: { temp_c: 11 } }],
  });
  const noLog = { middleware: () => (_req, _res, next) => next() };
  const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO, SAS_ATTEST_FAILURES: 'on' }, deps: { fetch: d.fetch, safeFetch: d.safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: { address: '0xBuy', payFetch: d.payFetch, balance: d.balance }, budget: d.budget, usageLog: noLog, signer: null, attester, onchain } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const pick = await (await fetch(`${base}/v1/pick?need=weather%20amsterdam`)).json();
  assert.equal(pick.pick.url, `${flaky}/w`);
  assert.deepEqual(pick.alternatives.map((c) => c.url), [`${good}/w`]);
  assert.equal(pick.alternatives[0].onchain.delivered, 2);
  assert.equal(pick.held_back.length, 1);
  assert.equal(pick.held_back[0].url, `${bad}/w`);
  assert.match(pick.held_back[0].why, /paid 1 time without delivery/);
  assert.deepEqual(pick.onchain_record, { read: true, cluster: 'devnet' });
  const bought = await (await fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'weather amsterdam' }) })).json();
  assert.deepEqual(bought.answer, { temp_c: 11 });
  assert.equal(attested.length, 1);
  assert.equal(attested[0].seller, host(flaky));
  assert.equal(attested[0].delivered, false);
  assert.equal(attested[0].agent_wallet, '0xBuy');
  assert.equal(attested[0].http_status, 500);
});

test('server: without the switches nothing changes (no record read, no failure attested)', async () => {
  const flaky = await seller();
  const good = await seller();
  const attested = [];
  const { d } = await deps({ results: [result(`${flaky}/w`, { relevance: 1 }), result(`${good}/w`, { relevance: 0.9 })], answers: [{ status: 500, body: {}, settlement: settled() }] });
  const noLog = { middleware: () => (_req, _res, next) => next() };
  const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO }, deps: { fetch: d.fetch, safeFetch: d.safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: { address: '0xBuy', payFetch: d.payFetch, balance: d.balance }, budget: d.budget, usageLog: noLog, signer: null, attester: { enabled: true, maybeAttest: (p) => attested.push(p) } } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const pick = await (await fetch(`${base}/v1/pick?need=weather%20amsterdam`)).json();
  assert.equal(pick.onchain_record, undefined);
  assert.equal(pick.held_back, undefined);
  await fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'weather amsterdam' }) });
  assert.equal(attested.length, 0, 'SAS_ATTEST_FAILURES is not on');
});
