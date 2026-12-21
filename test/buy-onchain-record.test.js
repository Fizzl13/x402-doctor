'use strict';
// Fizzl Buy's on-chain record of sellers (lib/buy/onchain-record.js): a seller its own Base purchase records show paid
// at least twice without delivery, and more often than with, is not paid again; each Base purchase the inkoper paid
// (read back from Base first) gets a record, delivered or not.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createOnchainRecord, heldReason, HOLD_DAYS } = require('../lib/buy/onchain-record');
const { candidatesFor } = require('../lib/buy/search');
const { buy, createBudget, BuyError } = require('../lib/buy/purchase');
const { basePurchaseOf } = require('../lib/buy/attest-hook');
const { authorizationOf, findPayment, AUTHORIZATION_USED } = require('../lib/buy/base-payment');
const { recordPayments, withPayment, notePayment, pickRequirement } = require('../lib/spot-wallet');
const crypto = require('node:crypto');
const { aggregate, decodeData, FIELDS } = require('../lib/sas-reputation');
const { serialize } = require('../lib/sas-attester');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createBuyApp } = require('../buy-server');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const WALLET = '0x2222222222222222222222222222222222222222';
const NOW = Date.parse('2026-12-18T20:00:00Z');
const DAY = 86400;
const ON = { BUY_ONCHAIN_RECORD: 'on', SAS_CLUSTER: 'devnet' };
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
let txN = 0;
const settled = (extra = {}) => Buffer.from(JSON.stringify({ success: true, transaction: `0x${(++txN).toString(16).padStart(64, '0')}`, network: 'eip155:8453', payer: WALLET, ...extra })).toString('base64');

// A reputation reader as lib/sas-reputation.js answers it; rows per network.
const reputationOf = (sellers, { fail = null, calls = null } = {}) => ({ sellers: async () => { if (calls) calls.n += 1; if (fail) throw new Error(fail); return { configured: true, cluster: 'devnet', sellers }; } });
const row = (seller, purchases, delivered, { daysAgo = 1, network = 'eip155:8453' } = {}) => ({ seller, purchases, delivered, networks: { [network]: { purchases, delivered, ...(purchases > delivered ? { last_failed: Math.floor(NOW / 1000) - daysAgo * DAY } : {}) } } });

test('held: two or more paid without delivery, more than delivered, the last within 30 days; otherwise not', () => {
  const nowMs = NOW;
  const t = (d) => Math.floor(NOW / 1000) - d * DAY;
  assert.equal(heldReason({ purchases: 1, delivered: 0, last_failed: t(1) }, { nowMs }), null, 'one failure is left to the six-hour strike');
  assert.match(heldReason({ purchases: 2, delivered: 0, last_failed: t(1) }, { nowMs }), /paid 2 times without delivery, delivered 0 \(last failure 2026-12-17\)/);
  assert.match(heldReason({ purchases: 5, delivered: 2, last_failed: t(3) }, { nowMs }), /paid 3 times without delivery, delivered 2/);
  assert.equal(heldReason({ purchases: 4, delivered: 2, last_failed: t(1) }, { nowMs }), null, 'as many deliveries as failures: kept');
  assert.equal(heldReason({ purchases: 4, delivered: 4 }, { nowMs }), null);
  assert.equal(heldReason({ purchases: 3, delivered: 0, last_failed: t(HOLD_DAYS + 1) }, { nowMs }), null, 'after 30 days without a new failure: another try');
  assert.equal(heldReason({ purchases: 3, delivered: 0, last_failed: null }, { nowMs }), null, 'no failure date: not held on a guess');
  assert.equal(heldReason(null, { nowMs }), null);
});

test('record: off unless switched on with a named cluster; only the inkoper\'s Base records count; per host, case-insensitive', async () => {
  assert.equal(createOnchainRecord({ env: {} }).enabled, false);
  assert.equal(createOnchainRecord({ env: { BUY_ONCHAIN_RECORD: 'on' }, log: {} }).enabled, false, 'without SAS_CLUSTER it would read devnet silently');
  const solanaOnly = row('paid-by-agents.test', 3, 0, { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' });
  const both = { seller: 'mixed.test', purchases: 5, delivered: 3, networks: { 'eip155:8453': { purchases: 2, delivered: 0, last_failed: Math.floor(NOW / 1000) - DAY }, 'solana:x': { purchases: 3, delivered: 3 } } };
  const snap = await createOnchainRecord({ env: ON, reputation: reputationOf([row('bad.test', 2, 0), row('good.test', 3, 3), solanaOnly, both]), now: () => NOW }).load();
  assert.equal(snap.cluster, 'devnet');
  assert.equal(snap.network, 'eip155:8453');
  assert.deepEqual(snap.record('BAD.test'), { purchases: 2, delivered: 0, last_failed: Math.floor(NOW / 1000) - DAY });
  assert.match(snap.held('bad.test'), /paid 2 times without delivery/);
  assert.equal(snap.held('good.test'), null);
  assert.equal(snap.record('paid-by-agents.test'), null, 'records of purchases agents paid on Solana are not the inkoper\'s');
  assert.match(snap.held('mixed.test'), /paid 2 times without delivery, delivered 0/, 'deliveries on another network don\'t lift a hold');
  assert.equal(snap.record('unknown.test'), null);
  const testnet = await createOnchainRecord({ env: { ...ON, BUY_ONCHAIN_NETWORK: 'eip155:84532' }, reputation: reputationOf([row('t.test', 2, 0, { network: 'eip155:84532' })]), now: () => NOW }).load();
  assert.match(testnet.held('t.test'), /paid 2 times/);
  const long = `${'a'.repeat(120)}.test`;
  const clipped = await createOnchainRecord({ env: ON, reputation: reputationOf([row(long.slice(0, 100), 2, 0)]), now: () => NOW }).load();
  assert.match(clipped.held(long), /paid 2 times/, 'a host the attester clipped to 100 characters still matches');
});

test('record: a failed read is said and remembered for a minute; reads at the same time share one call; a slow read times out', async () => {
  let t = NOW;
  const calls = { n: 0 };
  const rec = createOnchainRecord({ env: ON, reputation: reputationOf([], { fail: 'Too many requests', calls }), now: () => t, log: {} });
  assert.deepEqual(await rec.load(), { error: 'Too many requests' });
  assert.deepEqual(await rec.load(), { error: 'Too many requests' });
  assert.equal(calls.n, 1, 'not asked again within the minute');
  t += 61 * 1000;
  await rec.load();
  assert.equal(calls.n, 2);
  const slow = { n: 0 };
  let release;
  const gate = new Promise((r) => { release = r; });
  const shared = createOnchainRecord({ env: ON, reputation: { sellers: async () => { slow.n += 1; await gate; return { configured: true, cluster: 'devnet', sellers: [row('bad.test', 2, 0)] }; } }, now: () => NOW });
  const both = Promise.all([shared.load(), shared.load()]);
  release();
  const [a, b] = await both;
  assert.equal(slow.n, 1, 'one call for two loads');
  assert.match(a.held('bad.test'), /paid 2 times/);
  assert.match(b.held('bad.test'), /paid 2 times/);
  const hung = createOnchainRecord({ env: ON, reputation: { sellers: () => new Promise(() => {}) }, timeoutMs: 50, log: {} });
  assert.match((await hung.load()).error, /no answer in/);
});

test('search: a held seller goes after everyone, with why; the others carry their record; an unread record changes nothing', async () => {
  const results = [result('https://bad.test/w', { relevance: 1 }), result('https://good.test/w', { relevance: 0.9 }), result('https://new.test/w', { relevance: 0.8 })];
  const snap = await createOnchainRecord({ env: ON, reputation: reputationOf([row('bad.test', 2, 0), row('good.test', 3, 3)]), now: () => NOW }).load();
  const out = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results), onchain: snap });
  assert.deepEqual(out.map((c) => c.url), ['https://good.test/w', 'https://new.test/w', 'https://bad.test/w']);
  assert.deepEqual(out[0].onchain, { purchases: 3, delivered: 3 });
  assert.equal(out[1].onchain, undefined);
  assert.match(out[2].held, /on-chain record/);
  const unread = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results), onchain: { error: 'down' } });
  assert.equal(unread[0].url, 'https://bad.test/w');
  assert.equal(unread[0].held, undefined);
});

async function deps({ results, answers = [], checks = [] }) {
  const paid = [];
  const payFetch = async (url, init) => {
    notePayment({ name: 'payment-signature', value: 'signed' }); // as the real wallet does
    paid.push({ url, method: init.method });
    const a = answers[paid.length - 1] ?? { status: 200, body: { temp_c: 11 } };
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json', ...(a.settlement ? { 'payment-response': a.settlement } : {}) } });
  };
  let n = 0;
  const answerCheck = { enabled: true, check: async () => checks[n++] ?? { delivered: { verdict: 'yes' }, injection: { flagged: false } } };
  const fill = async (_need, c) => ({ fits: true, request: { method: 'GET', url: `${c.url}?place=Amsterdam`, body: undefined }, input: {} });
  return { paid, d: { fill, payFetch, balance: async () => 5_000_000, budget: createBudget({ dailyUsd: 5 }), answerCheck, safeFetch: createSafeFetch({ allowPrivate: true }), capUsd: 0.01, fetch: searchFetch(results) } };
}

test('purchase: a held seller is never paid; each paid seller is reported once, delivered or not', async () => {
  const bad = await seller();
  const flaky = await seller();
  const good = await seller();
  const host = (u) => new URL(u).host;
  const snap = await createOnchainRecord({ env: ON, reputation: reputationOf([row(host(bad), 2, 0)]), now: () => NOW }).load();
  const reported = [];
  const { paid, d } = await deps({
    results: [result(`${bad}/w`, { relevance: 1 }), result(`${flaky}/w`, { relevance: 0.95 }), result(`${good}/w`, { relevance: 0.9 })],
    answers: [{ status: 200, body: 'demo data', settlement: settled() }, { status: 200, body: { temp_c: 11 }, settlement: settled() }],
    checks: [{ delivered: { verdict: 'no', why: 'a placeholder' } }],
  });
  const out = await buy({ need: 'weather amsterdam' }, { ...d, onchain: snap, onPaid: (f) => reported.push(f) });
  assert.equal(out.service.url, `${good}/w?place=Amsterdam`);
  assert.deepEqual(paid.map((p) => host(p.url)), [host(flaky), host(good)], 'the held seller was not paid');
  assert.equal(out.tried, 2);
  assert.deepEqual(reported.map((r) => [host(r.url), r.delivered]), [[host(flaky), false], [host(good), true]]);
});

test('purchase: held sellers never take the three tries from the others; all held is its own 502, without paying', async () => {
  const s = await Promise.all([seller(), seller(), seller(), seller()]);
  const host = (u) => new URL(u).host;
  const snap = await createOnchainRecord({ env: ON, reputation: reputationOf(s.slice(0, 3).map((u) => row(host(u), 2, 0))), now: () => NOW }).load();
  const { paid, d } = await deps({ results: s.map((u, i) => result(`${u}/w`, { relevance: 1 - i * 0.05 })) });
  const out = await buy({ need: 'weather amsterdam' }, { ...d, onchain: snap });
  assert.equal(out.service.url, `${s[3]}/w?place=Amsterdam`, 'the fourth seller is still reached');
  assert.equal(paid.length, 1);
  const allHeld = await createOnchainRecord({ env: ON, reputation: reputationOf(s.map((u) => row(host(u), 2, 0))), now: () => NOW }).load();
  const second = await deps({ results: s.map((u) => result(`${u}/w`)) });
  await assert.rejects(buy({ need: 'weather amsterdam' }, { ...second.d, onchain: allHeld }), (e) => e instanceof BuyError && e.status === 502 && /held back by its on-chain record/.test(e.message) && e.attempts.every((a) => a.step === 'onchain'));
  assert.equal(second.paid.length, 0);
});

test('base purchase record: from the inkoper\'s own Base payment, delivered or not; it serializes and reads back', () => {
  const res = (status = 200) => new Response('x', { status });
  const tx = `0x${'ab'.repeat(32)}`;
  const p = basePurchaseOf({ url: 'https://flaky.test/w?place=Amsterdam', res: res(500), text: 'demo data', usd: 0.002, wallet: WALLET, tx, now: NOW });
  assert.equal(p.payment_tx, tx);
  assert.equal(p.network, 'eip155:8453');
  assert.equal(p.seller, 'flaky.test');
  assert.equal(p.agent_wallet, WALLET);
  assert.equal(p.amount, '2000');
  assert.equal(p.delivered, false);
  assert.equal(p.http_status, 500);
  assert.equal(basePurchaseOf({ url: 'https://ok.test/w', res: res(), text: '{}', usd: 0.002, wallet: WALLET, tx, delivered: true }).delivered, true);
  const back = decodeData(serialize(p), FIELDS);
  assert.equal(back.delivered, false);
  assert.equal(back.seller, 'flaky.test');
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(), text: '', usd: 0.002, wallet: WALLET }), null, 'no payment found');
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(), usd: 0.002, wallet: WALLET, tx: '5xSolanaSig' }), null, 'not a Base transaction');
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(), usd: 0.002, tx }), null, 'no wallet');
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(), usd: 0, wallet: WALLET, tx }), null);
});

const NONCE = `0x${'5a'.repeat(32)}`;
const authHeader = (from = WALLET, nonce = NONCE) => Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: '0x00', authorization: { from, to: PAY_TO, value: '2000', validAfter: '0', validBefore: '9999999999', nonce } } })).toString('base64');

test('payment proof: the transaction that settled the inkoper\'s own authorization (USDC AuthorizationUsed with its nonce), nothing else', async () => {
  assert.deepEqual(authorizationOf(authHeader()), { from: WALLET, to: PAY_TO, value: '2000', nonce: NONCE, validBefore: 9999999999 });
  assert.equal(authorizationOf({ name: 'x-payment', value: authHeader() }).nonce, NONCE);
  assert.equal(authorizationOf('not base64 json'), null);
  assert.equal(authorizationOf(Buffer.from(JSON.stringify({ payload: { permit2Authorization: {} } })).toString('base64')), null, 'not EIP-3009');
  assert.equal(authorizationOf(null), null);
  const tx = `0x${'cd'.repeat(32)}`;
  const topic = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const calls = [];
  const rpc = (logsFor) => async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ method, params });
    if (method === 'eth_blockNumber') return Response.json({ jsonrpc: '2.0', id: 1, result: '0x2710' });
    return Response.json({ jsonrpc: '2.0', id: 1, result: logsFor(calls.filter((c) => c.method === 'eth_getLogs').length) });
  };
  const used = (over = {}) => ({ address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', topics: [AUTHORIZATION_USED, topic(WALLET), NONCE], transactionHash: tx, ...over });
  const now = { waits: [0], wait: async () => {} };
  assert.equal(await findPayment(WALLET, NONCE, { ...now, fetchImpl: rpc(() => [used()]) }), tx);
  const q = calls.find((c) => c.method === 'eth_getLogs').params[0];
  assert.deepEqual(q.topics, [AUTHORIZATION_USED, topic(WALLET), NONCE], 'asked for this wallet and this nonce only');
  assert.equal(q.fromBlock, `0x${(10000 - 3000).toString(16)}`);
  assert.equal(await findPayment(WALLET, NONCE, { ...now, fetchImpl: rpc(() => []) }), null, 'never settled');
  assert.equal(await findPayment(WALLET, NONCE, { ...now, fetchImpl: rpc(() => [used({ topics: [AUTHORIZATION_USED, topic(PAY_TO), NONCE] })]) }), null, 'another wallet\'s authorization');
  assert.equal(await findPayment(WALLET, NONCE, { ...now, fetchImpl: rpc(() => [used({ address: PAY_TO })]) }), null, 'another token');
  assert.equal(await findPayment(WALLET, NONCE, { ...now, fetchImpl: rpc(() => [used({ removed: true })]) }), null, 'a reorged log');
  // Settled a little after the answer: found on a later look.
  const waited = [];
  calls.length = 0;
  assert.equal(await findPayment(WALLET, NONCE, { waits: [0, 5, 20], wait: async (ms) => waited.push(ms), fetchImpl: rpc((n) => (n >= 3 ? [used()] : [])) }), tx);
  assert.deepEqual(waited, [5, 20]);
  // Base not readable at all: an error, not "not paid".
  await assert.rejects(findPayment(WALLET, NONCE, { ...now, fetchImpl: async () => { throw new Error('down'); } }), /down/);
  await assert.rejects(findPayment(WALLET, NONCE, { ...now, fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, error: { message: 'over rate limit' } }) }), /rate limit/);
  // Readable once and empty, failing after: not paid.
  let n = 0;
  assert.equal(await findPayment(WALLET, NONCE, { waits: [0, 1], wait: async () => {}, fetchImpl: async (u, i) => { if (++n > 2) throw new Error('down'); return rpc(() => [])(u, i); } }), null);
  assert.equal(await findPayment('nope', NONCE, { ...now, fetchImpl: rpc(() => [used()]) }), null);
  // The default node serves logs (mainnet.base.org refuses eth_getLogs).
  assert.equal(require('../lib/buy/base-payment').DEFAULT_RPC, 'https://base-rpc.publicnode.com');
});

test('payment proof: a seller that settles late, while the authorization is still valid, is still found; the lookup ends after validBefore', async () => {
  const tx = `0x${'cd'.repeat(32)}`;
  const topic = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  let t = 1_000_000_000_000;
  const clock = { now: () => t, wait: async (ms) => { t += ms; } };
  let looks = 0;
  const settledAt = (ms) => async (_url, init) => {
    const { method } = JSON.parse(init.body);
    if (method === 'eth_blockNumber') return Response.json({ jsonrpc: '2.0', id: 1, result: '0x2710' });
    looks += 1;
    return Response.json({ jsonrpc: '2.0', id: 1, result: t >= ms ? [{ address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', topics: [AUTHORIZATION_USED, topic(WALLET), NONCE], transactionHash: tx }] : [] });
  };
  // Valid for 5 minutes; the seller settles after 4 minutes, long after the first looks (0, 5, 20, 60 s).
  const validBefore = Math.floor(t / 1000) + 300;
  assert.equal(await findPayment(WALLET, NONCE, { ...clock, validBefore, fetchImpl: settledAt(t + 240_000) }), tx);
  // Never settled: it stops after validBefore and the margin, not before.
  const start = t;
  looks = 0;
  const vb = Math.floor(t / 1000) + 300;
  assert.equal(await findPayment(WALLET, NONCE, { ...clock, validBefore: vb, fetchImpl: settledAt(Infinity) }), null);
  assert.ok(t >= vb * 1000, 'looked until the authorization expired');
  assert.ok(t - start <= 10 * 60 * 1000 + 60_000, 'and no longer than the cap');
  // A far validBefore is capped at 10 minutes of looking.
  const s2 = t;
  assert.equal(await findPayment(WALLET, NONCE, { ...clock, validBefore: Math.floor(t / 1000) + 86400, fetchImpl: settledAt(Infinity) }), null);
  assert.ok(t - s2 <= 11 * 60 * 1000);
});

test('spot wallet: each request sees only its own payment header, also two at once to the same URL, and when the seller hangs', async () => {
  const pay = recordPayments(async (input) => { await new Promise((r) => setTimeout(r, String(input).includes('slow') ? 30 : 5)); return new Response('ok'); });
  const [a, b] = await Promise.all([
    withPayment(() => pay.fetch('https://a.test/x?slow', { headers: { 'payment-signature': 'A1' } })),
    withPayment(() => pay.fetch('https://a.test/x', { headers: { 'payment-signature': 'B1' } })),
  ]);
  assert.deepEqual(a.payment, { name: 'payment-signature', value: 'A1' });
  assert.deepEqual(b.payment, { name: 'payment-signature', value: 'B1' });
  assert.equal(await a.result.text(), 'ok');
  const none = await withPayment(() => pay.fetch('https://c.test/', { headers: {} }));
  assert.equal(none.payment, null);
  const hung = recordPayments(async () => { throw new Error('timed out'); });
  await assert.rejects(withPayment(() => hung.fetch('https://d.test/', { headers: { 'x-payment': 'D1' } })), (e) => e.payment?.value === 'D1');
  assert.deepEqual(pay.last(), { name: 'payment-signature', value: 'B1' });
});

test('reputation: last_failed and per-network counts', () => {
  const a = (payment_tx, delivered, checked_at, network = 'eip155:8453') => ({ payment_tx, seller: 's.test', delivered, checked_at, amount: '1', mint: 'm', network, nonce: null });
  const [s] = aggregate([a('1', false, 100), a('2', true, 300), a('3', false, 200), a('4', true, 400, 'solana:x')]);
  assert.equal(s.last_failed, 200);
  assert.deepEqual(s.networks['eip155:8453'], { purchases: 3, delivered: 1, last_failed: 200 });
  assert.deepEqual(s.networks['solana:x'], { purchases: 1, delivered: 1 });
});

// The nonce the inkoper signed for a URL, and the transaction that settled it on Base (what findPayment would find).
const nonceOf = (url) => `0x${crypto.createHash('sha256').update(String(url)).digest('hex')}`;
const txOf = (nonce) => `0x${crypto.createHash('sha256').update(`tx:${nonce}`).digest('hex')}`;
// The wallet's payFetch notes the header it signs for each request, as lib/spot-wallet.js recordPayments does.
function app({ d, env = {}, attester, onchain = null, findPaid = async (_from, nonce) => txOf(nonce), header = (url) => ({ name: 'payment-signature', value: authHeader(WALLET, nonceOf(url)) }) }) {
  const noLog = { middleware: () => (_req, _res, next) => next() };
  const payFetch = async (url, init) => { const h = header(url); try { return await d.payFetch(url, init); } finally { if (h) notePayment(h); } };
  return createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO, ...env }, deps: { fetch: d.fetch, safeFetch: d.safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: { address: WALLET, payFetch, balance: d.balance }, budget: d.budget, usageLog: noLog, signer: null, attester, findPaid, ...(onchain ? { onchain } : {}) } });
}
async function listen(a) {
  const server = await new Promise((r) => { const s = a.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const postBuy = (base) => fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'weather amsterdam' }) });

test('server: the pick names held sellers apart; paid sellers are attested with their own Base payment, once per seller, outcome and day', async () => {
  const bad = await seller();
  const flaky = await seller();
  const good = await seller();
  const host = (u) => new URL(u).host;
  const attested = [];
  const verified = [];
  const attester = { enabled: true, maybeAttest: (p) => attested.push(p) };
  const onchain = createOnchainRecord({ env: ON, reputation: reputationOf([row(host(bad), 2, 0), row(host(good), 2, 2)]), now: () => NOW });
  const { d } = await deps({
    results: [result(`${bad}/w`, { relevance: 1 }), result(`${flaky}/w`, { relevance: 0.95 }), result(`${good}/w`, { relevance: 0.9 })],
    answers: [{ status: 500, body: { error: 'down' }, settlement: settled() }, { status: 200, body: { temp_c: 11 }, settlement: settled() }, { status: 200, body: { temp_c: 12 }, settlement: settled() }],
  });
  const base = await listen(app({ d, env: { SAS_ATTEST_BASE: 'on' }, attester, onchain, findPaid: async (from, nonce) => { verified.push([nonce, from]); return txOf(nonce); } }));
  const pick = await (await fetch(`${base}/v1/pick?need=weather%20amsterdam`)).json();
  assert.equal(pick.pick.url, `${flaky}/w`);
  assert.deepEqual(pick.alternatives.map((c) => c.url), [`${good}/w`]);
  assert.equal(pick.alternatives[0].onchain.delivered, 2);
  assert.equal(pick.held_back[0].url, `${bad}/w`);
  assert.match(pick.held_back[0].why, /paid 2 times without delivery/);
  assert.deepEqual(pick.onchain_record, { read: true, cluster: 'devnet' });
  assert.deepEqual((await (await postBuy(base)).json()).answer, { temp_c: 11 });
  await settle();
  assert.deepEqual(attested.map((p) => [p.seller, p.delivered, p.agent_wallet]), [[host(flaky), false, WALLET], [host(good), true, WALLET]]);
  assert.equal(verified.length, 2);
  assert.ok(verified.every(([, from]) => from === WALLET));
  assert.deepEqual(verified.map(([nonce]) => nonce), [nonceOf(`${flaky}/w?place=Amsterdam`), nonceOf(`${good}/w?place=Amsterdam`)], 'looked up by the nonce the inkoper signed for that URL');
  assert.deepEqual(attested.map((p) => p.payment_tx), verified.map(([nonce]) => txOf(nonce)), 'the record names the payment found on Base, not the seller\'s header');
  // flaky now has a strike, so the next purchase pays good first, and it delivers again
  assert.deepEqual((await (await postBuy(base)).json()).answer, { temp_c: 12 });
  await settle();
  assert.equal(attested.length, 2, 'the same seller and outcome again on the same day: no second record');
});

test('server: the seller\'s header is not used; no record without the inkoper\'s own settled payment; the slot is given back; the daily cap', async () => {
  const flaky = await seller();
  const good = await seller();
  const host = (u) => new URL(u).host;
  const attested = [];
  const attester = { enabled: true, maybeAttest: (p) => attested.push(p) };
  // flaky names an earlier payment in its PAYMENT-RESPONSE (one that already has a record) and good sends none:
  // both records still name their own payment.
  const old = `0x${'ee'.repeat(32)}`;
  const two = () => deps({ results: [result(`${flaky}/w`, { relevance: 1 }), result(`${good}/w`, { relevance: 0.9 })], answers: [{ status: 500, body: {}, settlement: settled({ transaction: old }) }, { status: 200, body: { ok: 1 } }] });
  const replay = await two();
  await postBuy(await listen(app({ d: replay.d, env: { SAS_ATTEST_BASE: 'on' }, attester })));
  await settle();
  assert.deepEqual(attested.map((p) => [p.seller, p.delivered]), [[host(flaky), false], [host(good), true]]);
  assert.ok(attested.every((p) => p.payment_tx !== old), 'a replayed transaction in the seller\'s header is ignored');
  // The payment is not found on Base (never settled), or Base can't be read: nothing written, and the day's slot for
  // that seller and outcome is given back, so the next purchase is recorded.
  attested.length = 0;
  let mode = 'none';
  const findPaid = async (_from, nonce) => { if (mode === 'none') return null; if (mode === 'down') throw new Error('over rate limit'); return txOf(nonce); };
  const again = await two();
  const base = await listen(app({ d: again.d, env: { SAS_ATTEST_BASE: 'on' }, attester, findPaid }));
  await postBuy(base);
  await settle();
  assert.equal(attested.length, 0, 'not settled: no record');
  mode = 'down';
  const third = await two();
  const base3 = await listen(app({ d: third.d, env: { SAS_ATTEST_BASE: 'on' }, attester, findPaid }));
  await postBuy(base3);
  await settle();
  assert.equal(attested.length, 0, 'Base down: no record');
  // A header the inkoper did not sign (another payer) or none at all: nothing looked up.
  const asked = [];
  const other = await two();
  await postBuy(await listen(app({ d: other.d, env: { SAS_ATTEST_BASE: 'on' }, attester, header: () => ({ name: 'x-payment', value: authHeader(PAY_TO) }), findPaid: async (...a) => { asked.push(a); return txOf(a[1]); } })));
  const none = await two();
  await postBuy(await listen(app({ d: none.d, env: { SAS_ATTEST_BASE: 'on' }, attester, header: () => null, findPaid: async (...a) => { asked.push(a); return txOf(a[1]); } })));
  await settle();
  assert.equal(asked.length, 0);
  assert.equal(attested.length, 0);
  // The same server once Base answers: the slots given back are used.
  mode = 'found';
  // base3's app kept its day counters: reuse it.
  await postBuy(base3);
  await settle();
  assert.equal(attested.length, 1, 'a purchase whose payment was not found takes no slot: the next one is recorded');
  // The daily cap, and a cap that is not a number falls back to 20 instead of no cap.
  attested.length = 0;
  const capped = await two();
  await postBuy(await listen(app({ d: capped.d, env: { SAS_ATTEST_BASE: 'on', SAS_ATTEST_BASE_DAILY_MAX: '1' }, attester })));
  await settle();
  assert.equal(attested.length, 1, 'at most SAS_ATTEST_BASE_DAILY_MAX a day');
  attested.length = 0;
  const nan = await two();
  await postBuy(await listen(app({ d: nan.d, env: { SAS_ATTEST_BASE: 'on', SAS_ATTEST_BASE_DAILY_MAX: 'lots' }, attester })));
  await settle();
  assert.equal(attested.length, 2);
  const off = await deps({ results: [result(`${flaky}/w`, { relevance: 1 }), result(`${good}/w`, { relevance: 0.9 })], answers: [{ status: 500, body: {}, settlement: settled() }] });
  const before = attested.length;
  const base4 = await listen(app({ d: off.d, attester }));
  const pick = await (await fetch(`${base4}/v1/pick?need=weather%20amsterdam`)).json();
  assert.equal(pick.onchain_record, undefined);
  assert.equal(pick.held_back, undefined);
  await postBuy(base4);
  await settle();
  assert.equal(attested.length, before, 'SAS_ATTEST_BASE is not on');
});

test('server: when every match is held back, the pick says so', async () => {
  const bad = await seller();
  const onchain = createOnchainRecord({ env: ON, reputation: reputationOf([row(new URL(bad).host, 3, 0)]), now: () => NOW });
  const { d } = await deps({ results: [result(`${bad}/w`)] });
  const base = await listen(app({ d, attester: { enabled: false, maybeAttest: () => {} }, onchain }));
  const pick = await (await fetch(`${base}/v1/pick?need=weather%20amsterdam`)).json();
  assert.equal(pick.pick, null);
  assert.match(pick.note, /held back by its on-chain record/);
});

test('server: two failed purchases of one seller while the first lookup runs: the one that settled is recorded; a seller that hangs after settling is recorded', async () => {
  const flaky = await seller();
  const host = new URL(flaky).host;
  const attested = [];
  const attester = { enabled: true, maybeAttest: (p) => attested.push(p) };
  // Purchase 1's payment never settles (its lookup answers late with nothing); purchase 2's does.
  let n = 0;
  const lookups = [];
  const findPaid = async (_from, nonce) => { const i = n++; lookups.push(nonce); await new Promise((r) => setTimeout(r, i === 0 ? 80 : 10)); return i === 0 ? null : txOf(nonce); };
  let k = 0;
  const two = await deps({ results: [result(`${flaky}/w`)], answers: [{ status: 500, body: {} }, { status: 500, body: {} }] });
  const base = await listen(app({ d: two.d, env: { SAS_ATTEST_BASE: 'on' }, attester, findPaid, header: (url) => ({ name: 'payment-signature', value: authHeader(WALLET, nonceOf(`${url}#${k++}`)) }) }));
  await postBuy(base);
  // the strike would keep flaky out for six hours: a second app with the same lookups shares nothing, so post again on
  // a fresh seller list instead
  const again = await deps({ results: [result(`${flaky}/w`)], answers: [{ status: 500, body: {} }] });
  const base2 = await listen(app({ d: again.d, env: { SAS_ATTEST_BASE: 'on' }, attester, findPaid, header: (url) => ({ name: 'payment-signature', value: authHeader(WALLET, nonceOf(`${url}#${k++}`)) }) }));
  await postBuy(base2);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(lookups.length, 2, 'each purchase looks up its own payment');
  assert.notEqual(lookups[0], lookups[1]);
  assert.deepEqual(attested.map((p) => [p.seller, p.delivered, p.payment_tx]), [[host, false, txOf(lookups[1])]]);

  // A seller that settles and then hangs: payFetch throws (the 60 s timeout), and the payment is still looked up.
  attested.length = 0;
  const hang = await seller();
  const h = await deps({ results: [result(`${hang}/w`)] });
  h.d.payFetch = async () => { throw new Error('The operation was aborted due to timeout'); };
  await postBuy(await listen(app({ d: h.d, env: { SAS_ATTEST_BASE: 'on' }, attester })));
  await settle();
  assert.deepEqual(attested.map((p) => [p.seller, p.delivered, p.http_status]), [[new URL(hang).host, false, 0]]);
});

test('spot wallet: Fizzl Buy pays only EIP-3009 exact on Base, never a Permit2 requirement; other wallets unchanged', () => {
  const e3009 = { scheme: 'exact', network: 'eip155:8453', extra: { name: 'USD Coin', version: '2' } };
  const permit2 = { scheme: 'exact', network: 'eip155:8453', extra: { assetTransferMethod: 'permit2' } };
  const v1 = { scheme: 'exact', network: 'base' };
  assert.equal(pickRequirement([permit2, e3009], { eip3009Only: true }), e3009);
  assert.equal(pickRequirement([permit2], { eip3009Only: true }), undefined);
  assert.equal(pickRequirement([v1], { eip3009Only: true }), v1);
  assert.equal(pickRequirement([permit2, e3009]), permit2, 'the spot-buy wallet keeps its old choice');
  assert.equal(pickRequirement([{ scheme: 'upto', network: 'eip155:8453' }], { eip3009Only: true }), undefined);
});

test('purchase: a seller the wallet will not pay (no payment header sent, e.g. Permit2 only) costs no budget and gets no strike', async () => {
  const s1 = await seller();
  const s2 = await seller();
  const struck = [];
  const strikes = require('../lib/buy/strikes').createStrikes();
  const realAdd = strikes.add.bind(strikes);
  strikes.add = (h) => { struck.push(h); realAdd(h); };
  const { paid, d } = await deps({ results: [result(`${s1}/w`, { relevance: 1 }), result(`${s2}/w`, { relevance: 0.9 })] });
  const pay = d.payFetch;
  let n = 0;
  d.payFetch = async (url, init) => {
    if (n++ === 0) { const e = new Error('Failed to create payment payload: the seller only takes a payment method this wallet does not use (Permit2)', { cause: Object.assign(new Error('x'), { code: 'x402_payment_method_refused' }) }); e.payment = null; throw e; }
    return pay(url, init);
  };
  const left = d.budget.left();
  const out = await buy({ need: 'weather amsterdam' }, { ...d, strikes });
  assert.equal(out.service.url, `${s2}/w?place=Amsterdam`, 'the next seller is bought');
  assert.deepEqual(struck, [], 'no strike for a refusal of our own');
  assert.equal(Math.round((left - d.budget.left()) * 1e6), 2000, 'only the paid purchase counts');
  assert.equal(paid.length, 1);
  // Not reached before any payment (connection refused): not charged, but struck as before.
  const { d: d3 } = await deps({ results: [result(`${s1}/w`, { relevance: 1 }), result(`${s2}/w`, { relevance: 0.9 })] });
  const pay3 = d3.payFetch;
  let k = 0;
  d3.payFetch = async (url, init) => { if (k++ === 0) { const e = new TypeError('fetch failed'); e.payment = null; throw e; } return pay3(url, init); };
  const strikes3 = require('../lib/buy/strikes').createStrikes();
  const left3 = d3.budget.left();
  await buy({ need: 'weather amsterdam' }, { ...d3, strikes: strikes3 });
  assert.equal(strikes3.has(new URL(s1).host), true, 'an unreachable seller is struck');
  assert.equal(Math.round((left3 - d3.budget.left()) * 1e6), 2000, 'but not charged');
  // A failure after the payment header was sent still counts and strikes, as before.
  const { d: d2 } = await deps({ results: [result(`${s1}/w`, { relevance: 1 }), result(`${s2}/w`, { relevance: 0.9 })] });
  const pay2 = d2.payFetch;
  let m = 0;
  d2.payFetch = async (url, init) => { if (m++ === 0) { const e = new Error('The operation was aborted due to timeout'); e.payment = { name: 'payment-signature', value: 'x' }; throw e; } return pay2(url, init); };
  const left2 = d2.budget.left();
  const strikes2 = require('../lib/buy/strikes').createStrikes();
  const add2 = strikes2.add.bind(strikes2);
  strikes2.add = (h) => { struck.push(h); add2(h); };
  await buy({ need: 'weather amsterdam' }, { ...d2, strikes: strikes2 });
  assert.equal(struck.length, 1);
  assert.equal(Math.round((left2 - d2.budget.left()) * 1e6), 4000);
});

test('spot wallet (real x402 client): a Permit2-only 402 is refused with the tagged code; a 402 over the cap is refused without it; neither sends a payment', async () => {
  const realFetch = globalThis.fetch;
  const { createSpotWallet } = require('../lib/spot-wallet');
  const req = (extra, amount = '2000') => ({ x402Version: 2, resource: { url: 'https://s.test/w', description: 'w', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount, asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra }] });
  let body = null;
  let paidCalls = 0;
  globalThis.fetch = async (input) => {
    const h = input instanceof Request ? input.headers : new Headers();
    if (h.has('payment-signature') || h.has('x-payment')) { paidCalls += 1; return new Response('{}', { status: 200 }); }
    return new Response(JSON.stringify(body), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(body)).toString('base64') } });
  };
  try {
    const wallet = createSpotWallet({ key: `0x${'11'.repeat(32)}`, capUsd: 0.01, eip3009Only: true });
    body = req({ assetTransferMethod: 'permit2' });
    const e1 = await withPayment(() => wallet.payFetch('https://s.test/w')).catch((e) => e);
    assert.equal(e1.payment, null);
    assert.equal(e1.cause?.code, 'x402_payment_method_refused');
    body = req({ name: 'USD Coin', version: '2' }, '50000');
    const e2 = await withPayment(() => wallet.payFetch('https://s.test/w')).catch((e) => e);
    assert.equal(e2.payment, null);
    assert.notEqual(e2.cause?.code, 'x402_payment_method_refused', 'over the cap is not "a method we do not use"');
    assert.equal(paidCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('purchase: a 402 over the cap at pay time (no payment sent) is struck but not charged', async () => {
  const s1 = await seller();
  const s2 = await seller();
  const { d } = await deps({ results: [result(`${s1}/w`, { relevance: 1 }), result(`${s2}/w`, { relevance: 0.9 })] });
  const pay = d.payFetch;
  let n = 0;
  d.payFetch = async (url, init) => { if (n++ === 0) { const e = new Error('Failed to create payment payload: All payment requirements were rejected by spendControls.maxAmountPerPayment ($0.01)'); e.payment = null; throw e; } return pay(url, init); };
  const strikes = require('../lib/buy/strikes').createStrikes();
  const left = d.budget.left();
  await buy({ need: 'weather amsterdam' }, { ...d, strikes });
  assert.equal(strikes.has(new URL(s1).host), true);
  assert.equal(Math.round((left - d.budget.left()) * 1e6), 2000);
});
