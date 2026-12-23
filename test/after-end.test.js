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
const { appendPaymentIdentifierToExtensions } = require('@x402/extensions/payment-identifier');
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

async function doctor({ settles = true } = {}) {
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
    await hold;
    seen.settled++;
    return json(res, settles ? { success: true, transaction: `0x${'1'.repeat(64)}`, network: BASE, payer } : { success: false, errorReason: 'insufficient_funds', transaction: '', network: BASE });
  });
  const terms = { x402Version: 2, resource: { url: TARGET }, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
  const safeFetch = async (u) => (String(u) === TARGET && target.up ? new Response(JSON.stringify(terms), { status: 402, headers: { 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify(terms)).toString('base64') } }) : new Response('not found', { status: 404 }));
  const passSale = createPassSale({ key: 'a-long-pass-sale-test-value', walletUrl: 'https://wallet.test', retryMs: [], fetchImpl: async (_u, i) => { seen.handedIn.push(JSON.parse(i.body)); return new Response('{}'); } });
  const deliveryStore = memoryStore();
  const app = express();
  app.use(createPaidApi({ safeFetch, env: { AGENT_PAYOUT_WALLET: PAY_TO, FACILITATOR_URL: facilitator.url, PASS_STATUS_URL: 'http://127.0.0.1:1/s' }, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, trustIndex: { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null }, sanctions: null, creditStore: null, vaultStore: memoryVault(), passSale, deliveryStore, deliveryResults: { ids: async () => new Set(), forId: async () => null } }));
  const api = await listen(app);
  return {
    seen, release, target, deliveryStore, api: api.url, jobs: () => deliveryStore.list(),
    close: () => { api.close(); facilitator.close(); },
    async pay(url, id) {
      const probe = await fetch(url);
      assert.equal(probe.status, 402, await probe.clone().text());
      const terms402 = JSON.parse(Buffer.from(probe.headers.get('payment-required'), 'base64').toString());
      const client = new x402Client().register(BASE, new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
      client.setSpendControls?.(false);
      const p = await client.createPaymentPayload({ ...terms402, accepts: terms402.accepts.filter((a) => a.network === BASE) });
      p.extensions = { ...terms402.extensions };
      if (id) appendPaymentIdentifierToExtensions(p.extensions, id);
      return Buffer.from(JSON.stringify(p)).toString('base64');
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
