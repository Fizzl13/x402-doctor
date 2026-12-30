// What a paid route does after its answer (lib/after-end.js) happens too when the buyer hung up while the payment was
// settling: the money has moved, so the pass must be handed in and the delivery check must run. Through the real paid API.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { x402Client } = require('@x402/core/client');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { appendPaymentIdentifierToExtensions, declarePaymentIdentifierExtension } = require('@x402/extensions/payment-identifier');
const { keccak256, stringToHex } = require('viem');
const { parseChallenges } = require('../lib/mpp');
const { createRail } = require('../lib/payment-rail');
const { createPaidApi } = require('../lib/paid-api');
const { createPassSale } = require('../lib/pass-sale');
const { memoryStore } = require('../lib/delivery-checks');
const { memoryVault } = require('../lib/fizzl-vault');
const { attestHook } = require('../lib/buy/attest-hook');
const { hooks, afterEnd } = require('../lib/after-end');

const BASE = 'eip155:8453';
const PAY_TO = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TARGET = 'https://seller.test/x';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Goes on as soon as f() holds; 15 s is only for a busy machine, where the first wait alone took 0.9 s.
const until = async (f, ms = 15_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await wait(5); assert.ok(f(), 'timed out'); };
const listen = (h) => new Promise((ok) => { const s = http.createServer(h).listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } })); });
const json = (res, v) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
const body = async (q) => { let r = ''; for await (const c of q) r += c; return r ? JSON.parse(r) : {}; };

async function doctor({ settles = true, onSettle = null, rail, env: more = {} } = {}) {
  const target = { up: true };
  const seen = { settling: 0, settled: 0, handedIn: [] };
  let release;
  const hold = new Promise((r) => { release = r; });
  const facilitator = await listen(async (q, res) => {
    if (q.url.endsWith('/supported')) return json(res, { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} });
    const { paymentPayload: p } = await body(q);
    const payer = p.payload.authorization.from;
    if (q.url.endsWith('/verify')) return json(res, { isValid: true, payer });
    seen.settling++;
    if (onSettle) return onSettle(p, res);
    await hold;
    seen.settled++;
    return json(res, settles ? { success: true, transaction: `0x${'1'.repeat(64)}`, network: BASE, payer } : { success: false, errorReason: 'insufficient_funds', transaction: '', network: BASE });
  });
  const terms = { x402Version: 2, resource: { url: TARGET }, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
  const safeFetch = async (u) => (String(u) === TARGET && target.up ? new Response(JSON.stringify(terms), { status: 402, headers: { 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify(terms)).toString('base64') } }) : new Response('not found', { status: 404 }));
  const passSale = createPassSale({ key: 'a-long-pass-sale-test-value', walletUrl: 'https://wallet.test', retryMs: [], fetchImpl: async (_u, i) => { seen.handedIn.push(JSON.parse(i.body)); return new Response('{}'); } });
  const deliveryStore = memoryStore();
  const app = express(), paid = createPaidApi({ safeFetch, env: { AGENT_PAYOUT_WALLET: PAY_TO, FACILITATOR_URL: facilitator.url, PASS_STATUS_URL: 'http://127.0.0.1:1/s', ...more }, ...(rail && { rail }), bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, trustIndex: { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null }, sanctions: null, creditStore: null, vaultStore: memoryVault(), passSale, deliveryStore, deliveryResults: { ids: async () => new Set(), forId: async () => null } });
  app.use(paid);
  const api = await listen(app);
  return {
    paid, seen, release, target, deliveryStore, api: api.url, jobs: () => deliveryStore.list(),
    close: () => { api.close(); facilitator.close(); },
    async pay(url, id) {
      const probe = await fetch(url);
      assert.equal(probe.status, 402, await probe.clone().text());
      return Buffer.from(JSON.stringify(await this.payment(JSON.parse(Buffer.from(probe.headers.get('payment-required'), 'base64').toString()), id))).toString('base64');
    },
    async payment(terms402, id) {
      const client = new x402Client().register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
      client.setSpendControls?.(false);
      const p = await client.createPaymentPayload({ ...terms402, accepts: terms402.accepts.filter((a) => a.network === BASE) });
      p.extensions = { ...terms402.extensions };
      if (id) p.extensions['payment-identifier'] ??= declarePaymentIdentifierExtension(); // the pass routes don't declare it
      if (id) appendPaymentIdentifierToExtensions(p.extensions, id);
      return p;
    },
    // Pays, hangs up while the payment settles, and lets it settle.
    async drop(url, header) {
      const req = http.request(url, { headers: { 'payment-signature': header } });
      req.on('error', () => {});
      req.end();
      await until(() => seen.settling === 1);
      req.destroy();
      await wait(30);
      release();
      await until(() => seen.settled === 1);
      await wait(50);
    },
  };
}

test('a pass: the buyer hung up while the payment settled; the sale is handed in all the same, once', async () => {
  const d = await doctor();
  try {
    const url = `${d.api}/api/v1/pass/gold`;
    await d.drop(url, await d.pay(url));
    assert.equal(d.seen.handedIn.length, 1);
    assert.equal(d.seen.handedIn[0].tier, 'gold');
  } finally { d.close(); }
});

test('a pass: a payment that did not settle hands nothing in', async () => {
  const d = await doctor({ settles: false });
  try {
    const url = `${d.api}/api/v1/pass/gold`;
    await d.drop(url, await d.pay(url));
    assert.equal(d.seen.handedIn.length, 0);
  } finally { d.close(); }
});

test('a delivery check whose payment is refused holds no place of the day, over HTTP and over MCP', async () => {
  const d = await doctor({ onSettle: (_p, res) => json(res, { success: false, errorReason: 'insufficient_funds', transaction: '', network: BASE }) });
  try {
    const url = `${d.api}/api/v1/delivery-check?url=${encodeURIComponent(TARGET)}`, left = async () => [await d.deliveryStore.countToday(), (await d.jobs()).length];
    assert.equal((await fetch(url, { headers: { 'payment-signature': await d.pay(url) } })).status, 402);
    await wait(50);
    assert.deepEqual([d.seen.settling, await left()], [1, [0, 0]]);
    const call = async (meta) => {
      const r = await fetch(`${d.api}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x402_delivery_check', arguments: { url: TARGET }, ...(meta && { _meta: meta }) } }) });
      const text = await r.text();
      return JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text).result;
    };
    const out = await call({ 'x402/payment': await d.payment((await call()).structuredContent) });
    await wait(50);
    assert.deepEqual([out.isError, d.seen.settling, await left()], [true, 2, [0, 0]]);
  } finally { d.close(); }
});

test('a delivery check: the buyer hung up while the payment settled; the job runs, and the retry gets the same one', async () => {
  const d = await doctor();
  try {
    const url = `${d.api}/api/v1/delivery-check?url=${encodeURIComponent(TARGET)}`;
    const header = await d.pay(url, 'pay_0123456789abcdef0123');
    await d.drop(url, header);
    const jobs = await d.jobs();
    assert.equal(jobs.length, 1);
    assert.ok(jobs[0].settled, 'released to the work queue');
    const again = await fetch(url, { headers: { 'payment-signature': header } });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).id, jobs[0].id);
    // Also when that order took the day's last place, or the endpoint broke since: those are reasons not to sell a new one.
    d.target.up = false;
    d.deliveryStore.countToday = async () => 1000;
    const later = await fetch(url, { headers: { 'payment-signature': header } });
    assert.equal(later.status, 200, await later.clone().text());
    assert.equal((await later.json()).id, jobs[0].id);
    assert.match(later.headers.get('cache-control'), /no-store/);
    assert.equal((await fetch(url, { headers: { 'payment-signature': header.slice(0, -4) } })).status, 503, 'another request is still refused');
    assert.equal((await d.jobs()).length, 1);
    assert.equal(d.seen.settled, 1);
  } finally { d.close(); }
});

// The facilitator's answer got lost, and the payment landed.
const lost = (_p, res) => { res.statusCode = 504; res.end('gateway timeout'); };
const landed = { describe: createRail().describe, outcome: async () => ({ state: 'landed', tx: `0x${'ab'.repeat(32)}` }) };

test('the Doctor says how often it found a verdict before, for itself, and the counts can be read', async () => {
  const check = { branch: 'unused', verdict: 'held', network: BASE, block: 45_000_000, block_time: 1_800_000_000 };
  const d = await doctor({ onSettle: lost, rail: { describe: createRail().describe, outcome: async () => ({ state: 'open', until: Math.floor(Date.now() / 1000) + 300, check }) } });
  try {
    const url = `${d.api}/api/v1/pass/gold`;
    for (const before of [0, 1]) {
      const header = await d.pay(url, `pay_0123456789abcdef012${before}`);
      assert.equal((await fetch(url, { headers: { 'payment-signature': header } })).status, 409);
      const again = await fetch(url, { headers: { 'payment-signature': header } });
      assert.equal(again.status, 409);
      assert.match(again.headers.get('x-payment-id-check'), new RegExp(`verdict=held, .*evidence=${before ? 'live_observed' : 'test_only'}, live-count=${before}, live-scope=x402-doctor, `));
    }
    assert.equal(d.paid.paymentVerdicts().verdicts.held.live_count, 2);
  } finally { d.close(); }
  const bare = createPaidApi({ env: {} });
  assert.equal(bare.paymentVerdicts(), null, 'nothing is sold, so nothing is counted');
});

for (const id of [true, false]) test(`a pass and a delivery check that only the chain knows are paid${id ? '' : ', without a payment id'}: the retry gets the answer, and the sale and the job go on`, async () => {
  const d = await doctor({ onSettle: lost, rail: landed });
  try {
    const pass = `${d.api}/api/v1/pass/gold`;
    const header = await d.pay(pass, id && 'pay_0123456789abcdef0123');
    assert.equal((await fetch(pass, { headers: { 'payment-signature': header } })).status, 409);
    assert.equal(d.seen.handedIn.length, 0);
    for (let i = 0; i < 2; i++) {
      const r = await fetch(pass, { headers: { 'payment-signature': header } });
      assert.equal(r.status, 200);
      const { claim_url: claimUrl } = await r.json();
      const [sale] = d.seen.handedIn;
      assert.deepEqual([sale.tier, sale.tx, claimUrl.endsWith(`/${sale.claim}`)], ['gold', `0x${'ab'.repeat(32)}`, true]);
      assert.equal(sale.wallet, JSON.parse(Buffer.from(header, 'base64')).payload.authorization.from.toLowerCase());
    }
    assert.equal(d.seen.handedIn.length, 1);

    const check = `${d.api}/api/v1/delivery-check?url=${encodeURIComponent(TARGET)}`;
    const order = await d.pay(check, id && 'pay_0123456789abcdef0124');
    assert.equal((await fetch(check, { headers: { 'payment-signature': order } })).status, 409);
    assert.deepEqual(await d.jobs(), [], 'refused as far as anyone knew: it holds no place and is on no list');
    const r = await fetch(check, { headers: { 'payment-signature': order } });
    assert.equal(r.status, 200);
    const [job] = await d.jobs();
    assert.deepEqual([(await r.json()).id, job.settled, job.payment_tx], [job.id, true, `0x${'ab'.repeat(32)}`]);

    // With the store away the buyer doesn't wait for it: told that it is paid, they ask again, and meanwhile it goes on.
    const next = await d.pay(check, id && 'pay_0123456789abcdef0125');
    assert.equal((await fetch(check, { headers: { 'payment-signature': next } })).status, 409);
    const { update } = d.deliveryStore;
    let back;
    d.deliveryStore.update = (...args) => new Promise((ok) => { back = ok; }).then(() => update(...args));
    const start = Date.now();
    const away = await fetch(check, { headers: { 'payment-signature': next } });
    assert.ok(Date.now() - start < 6000);
    assert.notEqual(away.status, 200);
    assert.match(await away.text(), /could not be released just now/);
    back();
    d.deliveryStore.update = update;
    for (const end = Date.now() + 10_000; (await d.jobs()).length < 2 && Date.now() < end;) await wait(5);
    assert.deepEqual((await d.jobs()).map((j) => j.settled), [true, true]);
    assert.equal((await fetch(check, { headers: { 'payment-signature': next } })).status, 200);
  } finally { d.close(); }
});

test('one authorization sent over MPP and, with a payment id, over x402: one answer', async () => {
  const spent = new Set();
  const onSettle = async (p, res) => {
    const { nonce, from } = p.payload.authorization;
    const again = spent.has(nonce);
    spent.add(nonce);
    await wait(60);
    json(res, again ? { success: false, errorReason: 'unexpected_settle_error', transaction: '', network: BASE } : { success: true, transaction: `0x${'1'.repeat(64)}`, network: BASE, payer: from });
  };
  const d = await doctor({ onSettle, rail: landed, env: { MPP_SECRET: 'a-test-secret' } });
  try {
    const url = `${d.api}/api/v1/preflight?url=${encodeURIComponent(TARGET)}`;
    const probe = await fetch(url);
    const terms = JSON.parse(Buffer.from(probe.headers.get('payment-required'), 'base64').toString());
    const { params } = parseChallenges(probe.headers.get('www-authenticate')).find((c) => c.params.method === 'evm');
    const accepted = terms.accepts.find((a) => a.network === BASE);
    const buyer = privateKeyToAccount(generatePrivateKey());
    const message = { from: buyer.address, to: accepted.payTo, value: accepted.amount, validAfter: '0', validBefore: String(Math.floor(Date.parse(params.expires) / 1000)), nonce: keccak256(stringToHex(JSON.stringify([params.id, params.realm]))) };
    const signature = `0x${'11'.repeat(65)}`; // the facilitator here takes any
    const mpp = `Payment ${Buffer.from(JSON.stringify({ challenge: params, payload: { type: 'authorization', ...message, signature } })).toString('base64url')}`;
    const x402 = Buffer.from(JSON.stringify({ x402Version: 2, resource: terms.resource, accepted, payload: { authorization: message, signature }, extensions: appendPaymentIdentifierToExtensions({ 'payment-identifier': declarePaymentIdentifierExtension() }, 'pay_0123456789abcdef') })).toString('base64');
    const one = fetch(url, { headers: { authorization: mpp } });
    await until(() => d.seen.settling === 1);
    const two = await fetch(url, { headers: { 'payment-signature': x402 } });
    assert.deepEqual([(await one).status, two.status, (await two.json()).code], [200, 409, 'payment_in_use']);
    const again = await fetch(url, { headers: { 'payment-signature': x402 } });
    assert.deepEqual([again.status, (await again.json()).code], [409, 'payment_already_used']);
    assert.equal(d.seen.settling, 1, 'never sent a second time');
  } finally { d.close(); }
});

test('the hooks run once, also when one throws; without the middleware they run on finish', async (t) => {
  t.mock.method(console, 'error', () => {});
  const ran = [];
  const app = express();
  app.get('/with', hooks, (_q, res) => { afterEnd(res, () => { throw new Error('x'); }); afterEnd(res, (r) => ran.push(r.statusCode)); res.status(201).end(); });
  app.get('/without', (_q, res) => { afterEnd(res, (r) => ran.push(r.statusCode)); res.status(202).end(); });
  const s = await listen(app);
  try {
    await fetch(`${s.url}/with`); await fetch(`${s.url}/without`);
    await until(() => ran.length === 2);
    assert.deepEqual(ran, [201, 202]);
  } finally { s.close(); }
});

test('Fizzl Buy: a purchase whose buyer hung up is attested too', async () => {
  const noted = [];
  const app = express();
  app.use(express.json(), attestHook({ enabled: true, maybeAttest: (p) => noted.push(p) }));
  const accepted = { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '20000' };
  let gone;
  app.post('/v1/buy', async (_q, res) => {
    await new Promise((r) => { gone = r; });
    res.set('PAYMENT-RESPONSE', Buffer.from(JSON.stringify({ success: true, transaction: 'tx1', network: accepted.network, payer: 'buyer' })).toString('base64'));
    res.json({ delivered: true, service: { url: 'https://seller.test/x' }, status: 200, answer: { n: 1 } });
  });
  const s = await listen(app);
  try {
    const req = http.request(`${s.url}/v1/buy`, { method: 'POST', headers: { 'payment-signature': Buffer.from(JSON.stringify({ x402Version: 2, accepted })).toString('base64') } });
    req.on('error', () => {});
    req.end();
    await until(() => gone);
    req.destroy();
    await wait(30);
    gone();
    await until(() => noted.length === 1);
    assert.equal(noted[0].payment_tx, 'tx1');
  } finally { s.close(); }
});
