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
const { paidFromWallet } = require('../lib/buy/base-payment');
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

test('base purchase record: from the seller\'s Base settlement, delivered or not; it serializes and reads back', () => {
  const res = (h, status = 200) => new Response('x', { status, headers: h ? { 'payment-response': h } : {} });
  const h = settled();
  const tx = JSON.parse(Buffer.from(h, 'base64').toString()).transaction;
  const p = basePurchaseOf({ url: 'https://flaky.test/w?place=Amsterdam', res: res(h, 500), text: 'demo data', usd: 0.002, wallet: WALLET, now: NOW });
  assert.equal(p.payment_tx, tx);
  assert.equal(p.network, 'eip155:8453');
  assert.equal(p.seller, 'flaky.test');
  assert.equal(p.agent_wallet, WALLET);
  assert.equal(p.amount, '2000');
  assert.equal(p.delivered, false);
  assert.equal(p.http_status, 500);
  assert.equal(basePurchaseOf({ url: 'https://ok.test/w', res: res(settled()), text: '{}', usd: 0.002, wallet: WALLET, delivered: true }).delivered, true);
  const back = decodeData(serialize(p), FIELDS);
  assert.equal(back.delivered, false);
  assert.equal(back.seller, 'flaky.test');
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(null), text: '', usd: 0.002 }), null, 'no settlement');
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(settled({ success: false })), usd: 0.002 }), null);
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(settled({ transaction: '5xSolanaSig' })), usd: 0.002 }), null, 'not a Base transaction');
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(settled({ network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' })), usd: 0.002 }), null);
  assert.equal(basePurchaseOf({ url: 'https://x.test/', res: res(settled()), usd: 0 }), null);
});

test('payment proof: the transaction must have succeeded and moved USDC out of the buy wallet; anything else is no proof', async () => {
  const tx = `0x${'ab'.repeat(32)}`;
  const topic = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const rpc = (result) => async () => Response.json({ jsonrpc: '2.0', id: 1, result });
  const log = (address, from) => ({ address, topics: [TRANSFER, topic(from), topic(PAY_TO)], data: '0x7d0' });
  assert.equal(await paidFromWallet(tx, WALLET, { fetchImpl: rpc({ status: '0x1', logs: [log(USDC, WALLET)] }) }), true);
  assert.equal(await paidFromWallet(tx, WALLET, { fetchImpl: rpc({ status: '0x0', logs: [log(USDC, WALLET)] }) }), false, 'reverted');
  assert.equal(await paidFromWallet(tx, WALLET, { fetchImpl: rpc(null) }), false, 'no such transaction (a forged header)');
  assert.equal(await paidFromWallet(tx, WALLET, { fetchImpl: rpc({ status: '0x1', logs: [log(USDC, PAY_TO)] }) }), false, 'someone else paid');
  assert.equal(await paidFromWallet(tx, WALLET, { fetchImpl: rpc({ status: '0x1', logs: [log(PAY_TO, WALLET)] }) }), false, 'another token');
  assert.equal(await paidFromWallet(tx, WALLET, { fetchImpl: async () => { throw new Error('down'); } }), false);
  assert.equal(await paidFromWallet('nope', WALLET, { fetchImpl: rpc({ status: '0x1', logs: [log(USDC, WALLET)] }) }), false);
});

test('reputation: last_failed and per-network counts', () => {
  const a = (payment_tx, delivered, checked_at, network = 'eip155:8453') => ({ payment_tx, seller: 's.test', delivered, checked_at, amount: '1', mint: 'm', network, nonce: null });
  const [s] = aggregate([a('1', false, 100), a('2', true, 300), a('3', false, 200), a('4', true, 400, 'solana:x')]);
  assert.equal(s.last_failed, 200);
  assert.deepEqual(s.networks['eip155:8453'], { purchases: 3, delivered: 1, last_failed: 200 });
  assert.deepEqual(s.networks['solana:x'], { purchases: 1, delivered: 1 });
});

function app({ d, env = {}, attester, onchain = null, verifyPaid = async () => true }) {
  const noLog = { middleware: () => (_req, _res, next) => next() };
  return createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO, ...env }, deps: { fetch: d.fetch, safeFetch: d.safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: { address: WALLET, payFetch: d.payFetch, balance: d.balance }, budget: d.budget, usageLog: noLog, signer: null, attester, verifyPaid, ...(onchain ? { onchain } : {}) } });
}
async function listen(a) {
  const server = await new Promise((r) => { const s = a.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const postBuy = (base) => fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'weather amsterdam' }) });

test('server: the pick names held sellers apart; paid sellers are attested once read back from Base, once per seller, outcome and day', async () => {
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
  const base = await listen(app({ d, env: { SAS_ATTEST_BASE: 'on' }, attester, onchain, verifyPaid: async (tx, from) => { verified.push([tx, from]); return true; } }));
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
  // flaky now has a strike, so the next purchase pays good first, and it delivers again
  assert.deepEqual((await (await postBuy(base)).json()).answer, { temp_c: 12 });
  await settle();
  assert.equal(attested.length, 2, 'the same seller and outcome again on the same day: no second record');
});

test('server: no record when Base says the seller was not paid by the buy wallet; the daily cap; switches off change nothing', async () => {
  const flaky = await seller();
  const good = await seller();
  const attested = [];
  const attester = { enabled: true, maybeAttest: (p) => attested.push(p) };
  const forged = await deps({ results: [result(`${flaky}/w`, { relevance: 1 }), result(`${good}/w`, { relevance: 0.9 })], answers: [{ status: 500, body: {}, settlement: settled() }, { status: 200, body: { ok: 1 }, settlement: settled() }] });
  const base = await listen(app({ d: forged.d, env: { SAS_ATTEST_BASE: 'on' }, attester, verifyPaid: async () => false }));
  await postBuy(base);
  await settle();
  assert.equal(attested.length, 0, 'a forged PAYMENT-RESPONSE writes nothing');
  const capped = await deps({ results: [result(`${flaky}/w`, { relevance: 1 }), result(`${good}/w`, { relevance: 0.9 })], answers: [{ status: 500, body: {}, settlement: settled() }, { status: 200, body: { ok: 1 }, settlement: settled() }] });
  const base2 = await listen(app({ d: capped.d, env: { SAS_ATTEST_BASE: 'on', SAS_ATTEST_BASE_DAILY_MAX: '1' }, attester }));
  await postBuy(base2);
  await settle();
  assert.equal(attested.length, 1, 'at most SAS_ATTEST_BASE_DAILY_MAX a day');
  const off = await deps({ results: [result(`${flaky}/w`, { relevance: 1 }), result(`${good}/w`, { relevance: 0.9 })], answers: [{ status: 500, body: {}, settlement: settled() }] });
  const before = attested.length;
  const base3 = await listen(app({ d: off.d, attester }));
  const pick = await (await fetch(`${base3}/v1/pick?need=weather%20amsterdam`)).json();
  assert.equal(pick.onchain_record, undefined);
  assert.equal(pick.held_back, undefined);
  await postBuy(base3);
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
