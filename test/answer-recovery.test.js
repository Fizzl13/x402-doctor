// A buyer whose answer got lost gets it again (lib/payment-retry.js, lib/answer-store.js, lib/buy/once.js), through the
// real Fizzl Pay server and paywall; the facilitator and the seller are stubs, nothing reaches a chain.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { privateKeyToAccount, generatePrivateKey } = require('viem/accounts');
const { x402ResourceServer, paymentMiddleware } = require('@x402/express');
const { ExactEvmScheme } = require('@x402/evm/exact/server');
const { ExactEvmScheme: ExactEvmClient } = require('@x402/evm/exact/client');
const { x402Client } = require('@x402/core/client');
const { appendPaymentIdentifierToExtensions } = require('@x402/extensions/payment-identifier');
const { createBuyApp, routesFor } = require('../buy-server');
const { createQuotes } = require('../lib/buy/pay-url');
const { createBudget } = require('../lib/buy/purchase');
const { createPaymentRetry } = require('../lib/payment-retry');
const { createOncePerPayment, paymentKey } = require('../lib/buy/once');
const { createPaymentLock } = require('../lib/payment-lock');
const { redisAnswerStore, seal, open, nameOf } = require('../lib/answer-store');
const { createRail } = require('../lib/payment-rail');
const { CONCORDIUM_MAINNET, ExactConcordiumScheme } = require('../lib/concordium-pay');
const { notePayment } = require('../lib/spot-wallet');

const BASE = 'eip155:8453';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const OWNER = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';
const TARGET = 'https://seller.test/w';
const ID = 'pay_0123456789abcdef0123';
const TICKET = 't'.repeat(24);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const un = (s) => JSON.parse(Buffer.from(s, 'base64').toString());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Goes on as soon as f() holds; 15 s is only for a busy machine, where the first wait alone took 0.9 s.
const until = async (f, ms = 15_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await wait(5); assert.ok(f(), 'timed out'); };
const listen = (h) => new Promise((r) => { const s = http.createServer(h).listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } })); });
const quiet = { warn() {}, log() {} };

// The buy server. seller: { hold } a promise the seller waits for before it answers, { status } what it answers.
async function shop({ store = null, retry, refunded = true, rail = { describe: createRail().describe, outcome: async () => ({ state: 'unknown' }) }, settle = null } = {}) {
  const seen = { bought: 0, settled: 0, refunds: 0, hashes: new Set() };
  const seller = { hold: null, checking: null, status: 200, refunded, body: (n) => JSON.stringify({ n }), type: 'application/json' };
  const rate = await listen((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ microGTUPerEuro: { denominator: 35769558433, numerator: 12608753779068010496 } })); });
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }, { x402Version: 2, scheme: 'exact', network: CONCORDIUM_MAINNET, extra: { feePayer: OWNER } }], extensions: [], signers: {} }),
    // As ours does: a submitted transaction pays for one request, of who has its ticket.
    verify: async (p) => { await seller.checking?.(p); const h = p.payload.submittedTransaction?.hash; return h && (seen.hashes.has(h) || p.payload.submittedTransaction.ticket !== TICKET) ? { isValid: false, invalidReason: 'invalid_payload' } : { isValid: true, payer: h ? OWNER : p.payload.authorization.from }; },
    settle: async (p, r) => { if (settle) await settle(p, seen); const h = p.payload.submittedTransaction?.hash; if (h) seen.hashes.add(h); seen.settled++; return { success: true, transaction: h ?? `0x${String(seen.settled).padStart(64, '0')}`, network: r.network, payer: h ? OWNER : p.payload.authorization.from }; },
  };
  const env = { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO, XRPL_XRP: 'off', CONCORDIUM_PAY_TO: OWNER, CONCORDIUM_FACILITATOR_URL: 'https://ccd.test', CONCORDIUM_WALLET_PROXY: rate.url, CONCORDIUM_CCD: 'on', CONCORDIUM_TOKEN: 'off', DELIVERY_RECORDS: 'off' };
  const quotes = createQuotes();
  quotes.set({ url: TARGET, method: 'GET', seller_usd: 0.01, fee_usd: 0.002, total_usd: 0.012 });
  const routes = routesFor(env, { quotes });
  const resourceServer = new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme()).register(CONCORDIUM_MAINNET, new ExactConcordiumScheme());
  await resourceServer.initialize();
  const paywall = paymentMiddleware({ 'POST /v1/pay': routes['POST /v1/pay'] }, resourceServer, undefined, undefined, false);
  const terms = { x402Version: 2, resource: { url: TARGET }, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x2222222222222222222222222222222222222222', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
  const app = createBuyApp({ env, paywall, resourceServer, deps: {
    quotes, sanctions: null, trustIndex: null, lure: null, wallet: null, vaultStore: null, answerCheck: { enabled: false }, filler: { enabled: false }, budget: createBudget({ dailyUsd: 5 }),
    refusals: null, signer: null, usageLog: { middleware: () => (_q, _s, n) => n(), record() {} },
    safeFetch: async () => new Response(JSON.stringify(terms), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(terms) } }),
    payWallet: { address: '0xBuy', balance: async () => 5_000_000, payFetch: async () => { notePayment({ name: 'payment-signature', value: 'signed' }); seen.bought++; const n = seen.bought; await seller.hold; return new Response(seller.body(n), { status: seller.status, headers: { 'content-type': seller.type } }); } },
    ccdRefund: { refund: async (req) => { if (!un(req.headers['payment-signature']).payload.submittedTransaction) return null; seen.refunds++; return seller.refunded ? { refunded: true, ...(seller.already ? { already: true } : {}), payment_tx: 'x', refund_tx: 'cd'.repeat(32), explorer: 'https://e.test', note: 'Your CCD were sent back.' } : { refunded: false, payment_tx: 'x', note: 'Fizzl refunds it by hand.' }; } },
    answerStore: store, rail, ...(retry ? { payRetry: retry } : {}),
  } });
  const s = await listen(app);
  const url = `${s.url}/v1/pay?url=${encodeURIComponent(TARGET)}`;
  const terms402 = async () => un((await fetch(url, { method: 'POST' })).headers.get('payment-required'));
  return {
    seen, seller, url,
    close: () => { s.close(); rate.close(); },
    // A CCD transfer the buyer's wallet sent already; its hash is public on chain.
    async ccd(hash = 'ab'.repeat(32), id = ID, ticket = TICKET) {
      const c = await terms402();
      const accepted = c.accepts.find((a) => a.network === CONCORDIUM_MAINNET);
      assert.equal(accepted?.asset, 'CCD');
      const p = { x402Version: 2, resource: c.resource, accepted, payload: { submittedTransaction: { hash, ticket } }, extensions: { ...c.extensions } };
      if (id) appendPaymentIdentifierToExtensions(p.extensions, id);
      return b64(p);
    },
    async usdc(account = privateKeyToAccount(generatePrivateKey()), id = ID) {
      const client = new x402Client().register(BASE, new ExactEvmClient(account));
      const c = await terms402();
      const p = await client.createPaymentPayload({ ...c, accepts: c.accepts.filter((a) => a.network === BASE) });
      if (id) appendPaymentIdentifierToExtensions(p.extensions, id);
      return b64(p);
    },
    send: (header, target = url) => fetch(target, { method: 'POST', headers: { 'payment-signature': header } }),
    // Sends the request and hangs up once the seller is being paid.
    async drop(header) {
      const before = seen.bought;
      const req = http.request(url, { method: 'POST', headers: { 'payment-signature': header } });
      req.on('error', () => {});
      req.end();
      await until(() => seen.bought > before);
      req.destroy();
      await wait(30);
    },
  };
}
const holding = () => { let go; const p = new Promise((r) => { go = r; }); return [p, go]; };

for (const coin of ['ccd', 'usdc']) {
  test(`${coin}: the buyer hung up while the seller was still working; the same payment and id get that answer, bought and settled once`, async () => {
    const s = await shop();
    try {
      const [hold, go] = holding();
      s.seller.hold = hold;
      const header = await s[coin]();
      await s.drop(header);
      const early = s.send(header); // still running: waits for it
      await wait(50);
      assert.equal(s.seen.bought, 1, 'the retry buys nothing');
      go();
      const first = await early;
      assert.equal(first.status, 200, await first.clone().text());
      assert.deepEqual((await first.json()).answer, { n: 1 });
      assert.equal(un(first.headers.get('payment-response')).success, true);
      const later = await s.send(header);
      assert.equal(later.status, 200);
      assert.deepEqual((await later.json()).answer, { n: 1 });
      assert.deepEqual([s.seen.bought, s.seen.settled, s.seen.refunds], [1, 1, 0]);
    } finally { s.close(); }
  });
}

test('one payment pays one answer at all services together: used or in use elsewhere, it pays no seller here, and the other way round', async () => {
  const redis = fakeRedis();
  const elsewhere = createPaymentLock({ store: redis.store() }); // another service, on the same store
  const [one, two] = [await shop({ store: redis.store() }), await shop({ store: redis.store() })];
  try {
    for (const coin of ['usdc', 'ccd']) {
      const [a, b] = coin === 'usdc' ? [await one.usdc(undefined, null), await one.usdc(undefined, null)] : [await one.ccd('ab'.repeat(32), null), await one.ccd('ef'.repeat(32), null)];
      const before = one.seen.bought + two.seen.bought;
      const hold = await elsewhere.take(paymentKey(a));
      assert.equal(hold.refused, null);
      const early = await one.send(a);
      assert.deepEqual([early.status, /already in use/.test((await early.json()).error)], [409, true], coin);
      await hold.done(true);
      await wait(20);
      for (const s of [one, two]) {
        const late = await s.send(a);
        assert.deepEqual([late.status, /already used/.test((await late.json()).error)], [409, true], coin);
      }
      assert.equal(one.seen.bought + two.seen.bought, before, 'no seller was paid');
      // Here first: while the seller is still working, and after the answer.
      const [busy, go] = holding();
      one.seller.hold = busy;
      const first = one.send(b);
      await until(() => one.seen.bought + two.seen.bought === before + 1);
      assert.equal((await two.send(b)).status, 409);
      assert.equal((await elsewhere.take(paymentKey(b))).refused, 'in_use');
      go();
      assert.equal((await first).status, 200);
      await wait(20);
      assert.equal((await elsewhere.take(paymentKey(b))).refused, 'used');
      const after = await shop({ store: redis.store() }); // after a restart
      try { assert.deepEqual([(await after.send(b)).status, after.seen.bought], [409, 0]); } finally { after.close(); }
      assert.equal(one.seen.bought + two.seen.bought, before + 1);
    }
  } finally { one.close(); two.close(); }
});

test('Fizzl Pay: its own settlement failed, and another service took the payment since: that one has it, so no new one is asked for', async () => {
  const redis = fakeRedis(), store = redis.store(), elsewhere = createPaymentLock({ store: redis.store() });
  let failed = false, there = null, header;
  // Taken as soon as it is free, before the answer here goes out.
  const get = async (key) => { if (failed && !there) { there = elsewhere.take(paymentKey(header)); await there; } return store.get(key); };
  const s = await shop({ store: { ...store, get, get ready() { return store.ready; } }, settle: async () => { failed = true; throw new Error('timed out'); } });
  try {
    header = await s.usdc(undefined, null);
    const no = await s.send(header), { code, error } = await no.json();
    assert.equal((await there).refused, null);
    assert.deepEqual([no.status, code, no.headers.get('retry-after'), no.headers.get('payment-required')], [409, 'payment_in_use', '10', null]);
    assert.match(error, /for this request failed, or it isn't known how that ended/);
  } finally { s.close(); }
});

test('a purchase that failed lets its payment go: it buys at the other process', async () => {
  const redis = fakeRedis();
  const [one, two] = [await shop({ store: redis.store() }), await shop({ store: redis.store() })];
  try {
    const header = await one.usdc(undefined, null);
    one.seller.status = 500;
    assert.equal((await one.send(header)).status, 502);
    await wait(20);
    assert.equal((await two.send(header)).status, 200);
    assert.deepEqual([one.seen.settled, two.seen.settled], [0, 1]);
  } finally { one.close(); two.close(); }
});

test('ccd: the transaction hash alone, which anyone can read on chain, gets no answer; nor with another id', async () => {
  const s = await shop();
  try {
    assert.equal((await s.send(await s.ccd())).status, 200);
    for (const id of [null, 'pay_guessed_guessed_guess']) {
      const r = await s.send(await s.ccd('ab'.repeat(32), id));
      assert.equal(r.status, 409, String(id));
      assert.match((await r.json()).error, /already used/);
    }
    // The same id with another transaction has moved money again: a purchase of its own.
    const other = await s.send(await s.ccd('ef'.repeat(32)));
    assert.deepEqual((await other.json()).answer, { n: 2 });
    assert.deepEqual([s.seen.bought, s.seen.settled], [2, 2]);
  } finally { s.close(); }
});

test('ccd: someone who only knows the hash does not keep the buyer waiting', async () => {
  const s = await shop();
  try {
    const [checking, go] = holding();
    let asked = 0;
    s.seller.checking = (p) => { asked++; return p.payload.submittedTransaction.ticket === TICKET ? null : checking; };
    const theirs = s.send(await s.ccd(undefined, null, 'guess'.repeat(5)));
    await until(() => asked);
    assert.equal((await s.send(await s.ccd())).status, 200);
    go();
    assert.equal((await theirs).status, 402);
    assert.deepEqual([s.seen.bought, s.seen.settled], [1, 1]);
  } finally { s.close(); }
});

test('ccd: the seller failed after the buyer hung up: sent back once, and a retry hears that', async () => {
  const s = await shop();
  try {
    const [hold, go] = holding();
    s.seller.hold = hold; s.seller.status = 500;
    const header = await s.ccd();
    await s.drop(header);
    go();
    const r = await s.send(header);
    const j = await r.json();
    assert.equal(r.status, 502, JSON.stringify(j));
    assert.equal(j.refund.refunded, true);
    assert.equal((await s.send(header)).status, 502);
    assert.deepEqual([s.seen.bought, s.seen.settled, s.seen.refunds], [1, 0, 1]);
  } finally { s.close(); }
});

test('ccd: a refund that failed is not kept: the same request tries it again', async () => {
  const s = await shop({ refunded: false });
  try {
    s.seller.status = 500;
    const header = await s.ccd();
    const first = await (await s.send(header)).json();
    assert.equal(first.refund.refunded, false);
    s.seller.refunded = true; // the refund service is back
    for (let i = 0; i < 2; i++) assert.equal((await (await s.send(header)).json()).refund.refunded, true);
    assert.equal(s.seen.refunds, 2, 'the failed one and the one that worked');
  } finally { s.close(); }
});

test('ccd: the buyer hung up while the store was still being asked: bought all the same, and there for the retry', async () => {
  const store = { get: async () => { await wait(120); return null; }, put: async () => {}, claim: async () => null, replace: async () => true, del: async () => {} };
  const s = await shop({ store });
  try {
    const header = await s.ccd();
    const req = http.request(s.url, { method: 'POST', headers: { 'payment-signature': header } });
    req.on('error', () => {});
    req.end();
    await wait(40);
    assert.equal(s.seen.bought, 0);
    req.destroy();
    await until(() => s.seen.settled === 1);
    assert.deepEqual((await (await s.send(header)).json()).answer, { n: 1 });
    assert.equal(s.seen.bought, 1);
  } finally { s.close(); }
});

test('the largest answer a seller may give is kept too, in memory and in the store', async () => {
  const redis = fakeRedis();
  const text = '"'.repeat(200_000) + '\u0001'.repeat(56_000); // as text in JSON: 736 KB
  const one = await shop({ store: redis.store() });
  const header = await one.ccd();
  try {
    Object.assign(one.seller, { body: () => text, type: 'text/plain' });
    for (let i = 0; i < 2; i++) assert.equal((await (await one.send(header)).json()).answer, text);
    assert.equal(one.seen.bought, 1);
    await until(() => redis.data.size === 4);
  } finally { one.close(); }
  const two = await shop({ store: redis.store() });
  try { assert.equal((await (await two.send(header)).json()).answer, text); } finally { two.close(); }
});

test('ccd: refused before the payment was checked: kept only when the facilitator really sent the CCD back', async () => {
  // false: also what a made-up payment gets, which must not fill the store; already: sent back at an earlier request.
  for (const [refunded, already] of [[true, false], [false, false], [true, true]]) {
    const retry = createPaymentRetry();
    const s = await shop({ retry, refunded });
    s.seller.already = already;
    const kept = refunded && !already;
    try {
      const header = await s.ccd();
      const bad = s.url.replace(/url=.*/, 'url=not-a-url');
      assert.equal((await s.send(header, bad)).status, 400);
      assert.equal(retry.size(), kept ? 1 : 0);
      assert.equal((await s.send(header, bad)).status, 400);
      assert.equal(s.seen.refunds, kept ? 1 : 2);
    } finally { s.close(); }
  }
});

test('usdc: the seller failed after the buyer hung up: nothing was charged and the payment is free again', async () => {
  const s = await shop();
  try {
    const [hold, go] = holding();
    s.seller.hold = hold; s.seller.status = 404;
    const header = await s.usdc();
    await s.drop(header);
    go();
    await wait(30);
    s.seller.status = 200;
    const r = await s.send(header);
    assert.equal(r.status, 200, await r.clone().text());
    assert.deepEqual([s.seen.bought, s.seen.settled], [2, 1]);
  } finally { s.close(); }
});

test('without an id: refused while it runs and after it, also when the buyer hung up', async () => {
  const s = await shop();
  try {
    const [hold, go] = holding();
    s.seller.hold = hold;
    const header = await s.ccd('ab'.repeat(32), null);
    await s.drop(header);
    const busy = await s.send(header);
    assert.equal(busy.status, 409);
    assert.match((await busy.json()).error, /already in use/);
    go();
    await until(() => s.seen.settled === 1);
    await wait(20);
    const used = await s.send(header);
    assert.match((await used.json()).error, /already used/);
    assert.equal(s.seen.bought, 1);
  } finally { s.close(); }
});

test('two at once with the same payment and id: one purchase, both get its answer', async () => {
  const s = await shop();
  try {
    const [hold, go] = holding();
    s.seller.hold = hold;
    const header = await s.usdc();
    const both = [s.send(header), s.send(header)];
    await until(() => s.seen.bought === 1);
    await wait(30);
    go();
    for (const r of await Promise.all(both)) assert.deepEqual((await r.json()).answer, { n: 1 });
    assert.deepEqual([s.seen.bought, s.seen.settled], [1, 1]);
  } finally { s.close(); }
});

test('several at once and the seller fails: Fizzl pays the seller once, and all of them hear the same; a later one buys anew', async () => {
  for (const kind of ['usdc', 'ccd']) {
    const s = await shop({ refunded: false });
    try {
      const [hold, go] = holding();
      Object.assign(s.seller, { hold, status: 404 });
      const header = await s[kind]();
      const all = Array.from({ length: 5 }, () => s.send(header));
      await until(() => s.seen.bought === 1);
      await wait(40);
      go();
      const answers = await Promise.all((await Promise.all(all)).map(async (r) => [r.status, r.headers.get('content-type'), await r.text()]));
      assert.equal(answers[0][0], 502);
      for (const a of answers) assert.deepEqual(a, answers[0], kind);
      assert.deepEqual([s.seen.bought, s.seen.settled, s.seen.refunds], [1, 0, kind === 'ccd' ? 1 : 0], kind);
      s.seller.status = 200;
      assert.equal((await s.send(header)).status, 200);
      assert.equal(s.seen.bought, 2);
    } finally { s.close(); }
  }
});

test('a retry that waited long enough gets 409 with Retry-After, not a second purchase', async () => {
  const s = await shop({ retry: createPaymentRetry({ waitMs: 40 }) });
  try {
    const [hold, go] = holding();
    s.seller.hold = hold;
    const header = await s.ccd();
    await s.drop(header);
    const r = await s.send(header);
    assert.equal(r.status, 409);
    assert.equal(r.headers.get('retry-after'), '10');
    assert.match((await r.json()).error, /still running/);
    go();
    await until(() => s.seen.settled === 1);
    await wait(20);
    assert.equal((await s.send(header)).status, 200);
    assert.equal(s.seen.bought, 1);
  } finally { s.close(); }
});

test('retries that wait: at most maxWaiting; one whose own buyer hung up buys nothing', async () => {
  const s = await shop({ retry: createPaymentRetry({ maxWaiting: 1 }) });
  try {
    const [hold, go] = holding();
    s.seller.hold = hold;
    const header = await s.usdc();
    await s.drop(header);
    const waiting = http.request(s.url, { method: 'POST', headers: { 'payment-signature': header } });
    waiting.on('error', () => {});
    waiting.end();
    await wait(60);
    assert.equal((await s.send(header)).status, 409, 'no room to wait');
    waiting.destroy();
    await wait(30);
    s.seller.status = 404; // the first one fails (a 404 is not held against the seller), so a retry that still waited would buy next
    go();
    await wait(80);
    assert.deepEqual([s.seen.bought, s.seen.settled], [1, 0]);
    s.seller.status = 200;
    const last = s.send(header);
    assert.deepEqual((await (await last).json()).answer, { n: 2 }, 'and its place is free again');
  } finally { s.close(); }
});

test('a waiting retry whose buyer hung up starts nothing, and leaves its place to the next (without a lock behind it)', async () => {
  const [hold, go] = holding();
  let ran = 0;
  const app = require('express')();
  app.use(createPaymentRetry({ maxWaiting: 1 }).middleware);
  app.get('/p', async (_req, res) => { const n = ++ran; await hold; res.set('payment-response', 'x'); res.json({ n }); });
  const s = await listen(app);
  try {
    const headers = { 'payment-signature': b64({ payload: {}, extensions: { 'payment-identifier': { info: { required: false, id: ID } } } }) };
    const ask = () => { const q = http.request(`${s.url}/p`, { headers }); q.on('error', () => {}); q.end(); return q; };
    ask();
    await until(() => ran === 1);
    const gone = ask();
    await wait(40);
    gone.destroy();
    await wait(40);
    const next = fetch(`${s.url}/p`, { headers });
    await wait(40);
    assert.equal(ran, 1);
    go();
    const answer = await next;
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { n: 1 });
  } finally { s.close(); }
});

test('two at once while the store is slow: one purchase', async () => {
  const s = await shop({ store: { get: async () => { await wait(60); return null; }, put: async () => {}, claim: async () => null, replace: async () => true, del: async () => {} } });
  try {
    const header = await s.ccd();
    const all = await Promise.all([s.send(header), s.send(header), s.send(header)]);
    for (const r of all) assert.deepEqual((await r.json()).answer, { n: 1 });
    assert.deepEqual([s.seen.bought, s.seen.settled], [1, 1]);
  } finally { s.close(); }
});

test('ccd: "sent back earlier" is asked again each time, not kept anew for every id', async () => {
  const retry = createPaymentRetry();
  const s = await shop({ retry });
  try {
    s.seller.status = 404;
    s.seller.already = true;
    for (const id of ['id_aaaaaaaaaaaaaaaa', 'id_bbbbbbbbbbbbbbbb']) assert.equal((await (await s.send(await s.ccd(undefined, id))).json()).refund.refunded, true);
    assert.equal(retry.size(), 0);
    s.seller.already = false;
    await (await s.send(await s.ccd('ef'.repeat(32)))).json();
    assert.equal(retry.size(), 1);
  } finally { s.close(); }
});

// A Redis of our own: what is set, by name.
const fakeRedis = () => {
  const data = new Map(); const ttl = new Map(); const counts = new Map();
  const connect = () => { const on = {}; return { on: (e, f) => { on[e] = f; }, connect: async () => on.ready(), get: async (k) => data.get(k) ?? null, set: async (k, v, { EX, NX }) => { if (NX && data.has(k)) return null; data.set(k, v); ttl.set(k, EX); return 'OK'; }, del: async (k) => { ttl.delete(k); return Number(data.delete(k)); }, incrBy: async (k, n) => { counts.set(k, (counts.get(k) ?? 0) + n); return counts.get(k); }, expire: async (k, s) => { ttl.set(k, s); }, eval: async (_, { keys: [k], arguments: [was, next, s] }) => { if (data.get(k) !== was) return 0; if (next) { data.set(k, next); ttl.set(k, Number(s)); } else { data.delete(k); ttl.delete(k); } return 1; } }; };
  return { data, ttl, counts, store: (o) => redisAnswerStore('redis://127.0.0.1:6379', { connect, log: quiet, ...o }) };
};

test('the answer survives a restart; Redis holds neither the answer nor the id in the clear', async () => {
  const redis = fakeRedis();
  const one = await shop({ store: redis.store() });
  let header;
  try {
    header = await one.ccd();
    assert.equal((await one.send(header)).status, 200);
    // The answer, what its id was used for, that its payment is used, and how often each verdict was found.
    await until(() => redis.data.size === 4 && [...redis.data.keys()].every((name) => redis.ttl.get(name) > 80_000));
  } finally { one.close(); }
  for (const [name, value] of redis.data) {
    assert.match(name, /^fizzl-answers:[0-9a-f]{64}$/);
    const raw = Buffer.from(value, 'base64').toString('latin1') + value + name;
    for (const secret of [ID, '"answer"', 'seller.test', 'ab'.repeat(8)]) assert.ok(!raw.includes(secret), secret);
  }
  const days = [...redis.data.keys()].map((name) => redis.ttl.get(name) / 86_400).sort((a, b) => a - b);
  assert.ok(days[0] > 0.99 && days[0] <= 1 && days[1] > 6.99 && days[2] <= 7 && days[3] > 399, `the answer a day, the id and the payment a week, the counts for as long as the service runs: ${days}`);
  const two = await shop({ store: redis.store() });
  try {
    const again = await two.send(header);
    assert.equal(again.status, 200);
    assert.deepEqual((await again.json()).answer, { n: 1 });
    assert.equal(un(again.headers.get('payment-response')).transaction, 'ab'.repeat(32));
    // Another request under that id, with the same transaction: also after the restart it buys nothing.
    assert.equal((await two.send(header, `${two.url}%3Fday%3D2`)).status, 409);
    assert.deepEqual([two.seen.bought, two.seen.settled], [0, 0]);
  } finally { two.close(); }
});

test('Fizzl Pay stops right after it sent the buyer\'s payment: after the restart the retry gets that answer, bought and paid once', async () => {
  const redis = fakeRedis();
  let sent;
  const inSettle = new Promise((r) => { sent = r; });
  const one = await shop({ store: redis.store(), settle: () => { sent(); return new Promise(() => {}); } }); // the answer never comes
  const account = privateKeyToAccount(generatePrivateKey());
  try {
    one.send(await one.usdc(account)).catch(() => {});
    await inSettle;
  } finally { one.close(); }
  assert.equal(one.seen.bought, 1);
  for (const [name, value] of redis.data) {
    const raw = Buffer.from(value, 'base64').toString('latin1') + value + name;
    for (const secret of [ID, account.address.slice(2), account.address.slice(2).toLowerCase(), 'seller.test']) assert.ok(!raw.includes(secret), secret);
  }
  let says = { state: 'open', until: Math.floor(Date.now() / 1000) + 90 };
  const asked = [];
  const rail = { describe: createRail().describe, outcome: async (t) => { asked.push(t); return says; } };
  const two = await shop({ store: redis.store(), rail });
  const three = await shop({ store: redis.store(), rail });
  try {
    const early = await two.send(await two.usdc(account));
    assert.equal(early.status, 409);
    assert.equal((await early.json()).code, 'payment_open');
    says = { state: 'landed', tx: `0x${'9a'.repeat(32)}` };
    const again = await three.send(await three.usdc(account));
    assert.equal(again.status, 200);
    assert.deepEqual((await again.json()).answer, { n: 1 });
    assert.equal(un(again.headers.get('payment-response')).transaction, `0x${'9a'.repeat(32)}`);
    assert.deepEqual([asked[0].from, asked[0].to], [account.address.toLowerCase(), PAY_TO]);
    assert.deepEqual([two.seen.bought, two.seen.settled, three.seen.bought, three.seen.settled], [0, 0, 0, 0], 'nothing bought, nothing charged');
  } finally { two.close(); three.close(); }
});

test('Fizzl Pay: a payment that can still land is not sent again while its answer waits, so the seller is paid once; then the answer', async () => {
  let says = { state: 'open', until: Math.floor(Date.now() / 1000) + 300, check: { branch: 'unused', verdict: 'held', network: BASE, block: 45_000_000, block_time: 1_800_000_000 } };
  const redis = fakeRedis();
  const rail = { describe: createRail().describe, outcome: async () => says };
  const settle = () => { throw new Error('timed out'); };
  const one = await shop({ store: redis.store(), rail, settle });
  const two = await shop({ store: redis.store(), rail, settle });
  try {
    const header = await one.usdc();
    assert.equal((await one.send(header)).status, 409);
    for (const s of [one, two]) {
      const early = await s.send(header);
      assert.deepEqual([early.status, (await early.json()).code, early.headers.get('retry-after')], [409, 'payment_open', '30']);
      // How often Fizzl Buy found this before, for both of its processes together; the counts are free to read.
      assert.match(early.headers.get('x-payment-id-check'), /^branch=unused, verdict=held, .*, evidence=test_only, live-count=0, live-scope=fizzl-buy, verdict-version=1, /);
    }
    const health = await (await fetch(new URL('/health', one.url))).json();
    assert.deepEqual([health.payment_verdicts.live_scope, health.payment_verdicts.verdicts.held.live_count, health.payment_verdicts.verdicts.free.live_count], ['fizzl-buy', 1, 0]);
    says = { state: 'landed', tx: `0x${'9a'.repeat(32)}` };
    await wait(5100); // the chain is asked again 5 s after its last answer
    const again = await two.send(header);
    assert.equal(again.status, 200);
    assert.deepEqual((await again.json()).answer, { n: 1 });
    assert.deepEqual([one.seen.bought, two.seen.bought], [1, 0]);
  } finally { one.close(); two.close(); }
});

// The four cases of a lost reply without a payment id: the seller is paid once.
test('Fizzl Pay, without a payment id: the facilitator gives no answer, and the same payment comes again: the seller is paid once, and the answer is the first one', async () => {
  await Promise.all([[false, 'one'], [false, 'two'], [true, 'one'], [true, 'two']].map(async ([landed, process]) => {
    const redis = fakeRedis(), rail = { describe: createRail().describe, outcome: async () => says };
    let says = { state: 'open', until: Math.floor(Date.now() / 1000) + 300 }, silent = true;
    const settle = async () => { if (silent) throw new Error('Facilitator settle failed (504): {}'); if (landed) throw Object.assign(new Error('no'), { errorReason: 'invalid_exact_evm_nonce_already_used' }); };
    const one = await shop({ store: redis.store(), rail, settle }), two = process === 'two' ? await shop({ store: redis.store(), rail, settle }) : one;
    try {
      const header = await one.usdc(undefined, null), first = await one.send(header), body = await first.json();
      assert.deepEqual([first.status, body.code, body.reason, first.headers.get('retry-after')], [409, 'payment_unknown', 'settlement_unclear', '10']);
      assert.equal(un(first.headers.get('payment-response')).errorReason, 'Facilitator settle failed (504): {}');
      silent = false;
      const again = await two.send(header), told = await again.json();
      if (landed) {
        assert.deepEqual([again.status, told.code, told.reason], [409, 'payment_unknown', 'settlement_unclear'], 'the chain has it: ask again');
        says = { state: 'landed', tx: `0x${'9a'.repeat(32)}` };
        await wait(5100); // the chain is asked again 5 s after its last answer
        const third = await two.send(header);
        assert.deepEqual([third.status, (await third.json()).answer], [200, { n: 1 }]);
      } else {
        assert.deepEqual([again.status, told.answer], [200, { n: 1 }]);
        const third = await one.send(header);
        assert.deepEqual([third.status, (await third.json()).code], [409, 'payment_already_used']);
      }
      assert.deepEqual([one.seen.bought, two === one ? 0 : two.seen.bought], [1, 0], 'one seller payment');
      assert.equal(one.seen.settled + (two === one ? 0 : two.seen.settled), landed ? 0 : 1);
    } finally { one.close(); if (two !== one) two.close(); }
  }));
});

// The same store, but reads of names like `late` fail, or never come back.
const flaky = (store) => {
  const f = { late: null, hangs: false };
  return Object.assign(f, { store: { ...store, get: async (k) => { if (f.late?.test(k)) { if (f.hangs) return new Promise(() => {}); throw new Error('late'); } return store.get(k); }, get ready() { return store.ready; } } });
};

test("Fizzl Pay: while the store can't say whether a payment was sent before, no seller is paid for it, and the buyer hears to ask again", async () => {
  const noStore = [409, 'payment_unknown', 'no_store', '10'];
  const heard = async (r) => { const b = await r.json(); return [r.status, b.code, b.reason, r.headers.get('retry-after')]; };
  // The use of the payment, everything, and the answer that waits; and one that hangs.
  await Promise.all([[/id-use/], [/./], [/unpaid /], [/id-use/, true]].map(async ([late, hangs = false]) => {
    let silent = true;
    const redis = fakeRedis(), f = flaky(redis.store()), settle = async () => { if (silent) throw new Error('timed out'); };
    const one = await shop({ store: redis.store(), settle }), two = await shop({ store: f.store, settle });
    try {
      const header = await one.usdc(undefined, null);
      assert.equal((await one.send(header)).status, 409);
      silent = false;
      Object.assign(f, { late, hangs });
      assert.deepEqual(await heard(await two.send(header)), noStore, String(late));
      f.late = null;
      const again = await two.send(header);
      assert.deepEqual([again.status, (await again.json()).answer], [200, { n: 1 }]);
      assert.deepEqual([one.seen.bought, two.seen.bought, two.seen.settled], [1, 0, 1]);
    } finally { one.close(); two.close(); }
  }));
  // With an id: the use of the id can be read, but not whether its payment was sent for something else.
  let silent = true;
  const f = flaky(fakeRedis().store()), s = await shop({ store: f.store }), t = await shop({ store: f.store, settle: async () => { if (silent) throw new Error('timed out'); } });
  try {
    const header = await t.usdc(undefined, null), p = un(header);
    assert.equal((await t.send(header)).status, 409);
    appendPaymentIdentifierToExtensions(p.extensions, ID);
    f.late = /unsure-payment/;
    const no = await s.send(b64(p));
    assert.deepEqual([...(await heard(no)), s.seen.bought], [...noStore, 0]);
    f.late = null;
    assert.deepEqual([...(await heard(await s.send(b64(p)))), s.seen.bought], [409, 'payment_unknown', 'settlement_unclear', null, 0]);
    silent = false;
    assert.equal((await t.send(header)).status, 200);
  } finally { s.close(); t.close(); }
  // With an id where the chain can't be asked: the answer that waits can't be read.
  silent = true;
  const g = flaky(fakeRedis().store()), rail = { describe: () => null, outcome: async () => ({ state: 'unknown' }) }, settle = async () => { if (silent) throw new Error('timed out'); };
  const a = await shop({ store: g.store, rail, settle }), b = await shop({ store: g.store, rail, settle });
  try {
    const header = await a.usdc();
    assert.equal((await a.send(header)).status, 409);
    silent = false;
    g.late = /unpaid /;
    assert.deepEqual(await heard(await b.send(header)), noStore);
    g.late = null;
    const again = await b.send(header);
    assert.deepEqual([again.status, (await again.json()).answer, a.seen.bought, b.seen.bought], [200, { n: 1 }, 1, 0]);
  } finally { a.close(); b.close(); }
});

test('Fizzl Pay: a payment that was sent and may have landed pays no seller for anything else, nor when its answer is no longer there', async () => {
  const redis = fakeRedis(), store = redis.store();
  let silent = true;
  const s = await shop({ store, settle: async () => { if (silent) throw new Error('timed out'); } });
  try {
    const buyer = privateKeyToAccount(generatePrivateKey()), header = await s.usdc(buyer, null);
    assert.equal((await s.send(header)).status, 409);
    silent = false;
    // With an id, or sealed: another request.
    const p = un(header);
    appendPaymentIdentifierToExtensions(p.extensions, ID);
    for (const h of [b64(p)]) { const no = await s.send(h), b = await no.json(); assert.deepEqual([no.status, b.code, b.reason], [409, 'payment_unknown', 'settlement_unclear']); }
    const sealed = await fetch(s.url, { method: 'POST', headers: { 'payment-signature': header, 'x-sealed-delivery': 'x' } });
    assert.deepEqual([sealed.status, (await sealed.json()).code], [409, 'payment_unknown']);
    assert.equal(s.seen.bought, 1);
    // A new process, and the answer is gone.
    const real = store.get;
    const t = await shop({ store: { ...store, get: async (k) => (/unpaid /.test(k) ? null : real(k)), get ready() { return store.ready; } } });
    try {
      const no = await t.send(header), b = await no.json();
      assert.deepEqual([no.status, b.code, b.reason, t.seen.bought, t.seen.settled], [409, 'payment_unknown', 'settlement_unclear', 0, 0]);
      assert.match(b.error, /no longer here, so it was not sent again/);
    } finally { t.close(); }
    assert.deepEqual([(await s.send(header)).status, s.seen.bought, s.seen.settled], [200, 1, 1], 'here it still is, and it buys');
  } finally { s.close(); }
});

test('Fizzl Pay, with a payment id where the chain can\'t be asked: the same payment goes again with the answer that was bought for it', async () => {
  let silent = true;
  const s = await shop({ store: fakeRedis().store(), rail: { describe: () => null, outcome: async () => ({ state: 'unknown' }) }, settle: async () => { if (silent) throw new Error('timed out'); } });
  try {
    const header = await s.usdc();
    assert.equal((await s.send(header)).status, 409);
    silent = false;
    const again = await s.send(header);
    assert.deepEqual([again.status, (await again.json()).answer, s.seen.bought, s.seen.settled], [200, { n: 1 }, 1, 1]);
  } finally { s.close(); }
});

test('Fizzl Pay: a field a buyer adds next to a payment that has no authorization changes nothing; it is charged as before', async () => {
  const s = await shop();
  try {
    const p = un(await s.ccd());
    p.payload.authorization = {};
    assert.equal((await s.send(b64(p))).status, 200);
    assert.deepEqual([s.seen.bought, s.seen.settled], [1, 1]);
  } finally { s.close(); }
});

test('the store writes a payment id only once, and keeps ids apart from the bytes for answers', async () => {
  const redis = fakeRedis();
  const day = Date.UTC(2026, 11, 24, 12);
  const store = redis.store({ maxDayBytes: 10, maxDaySmallBytes: 600, now: () => day });
  await until(() => store.ready);
  const entry = (text) => ({ status: 0, headers: {}, body: Buffer.from(text), until: day + 60_000 });
  await assert.rejects(store.put('answer', entry('x')), /answers are used up/);
  assert.equal(await store.claim('id', entry('first')), null);
  const before = new Map(redis.counts);
  assert.equal((await store.claim('id', entry('second'))).body.toString(), 'first');
  assert.deepEqual(redis.counts, before, 'what was not written does not count');
  await store.put('id', entry('paid'), { kind: 'small' });
  assert.equal((await store.get('id')).body.toString(), 'paid');
  await store.del('id');
  assert.equal(await store.get('id'), null);
  await assert.rejects(async () => { for (let i = 0; i < 9; i++) await store.claim(`id${i}`, entry('y')); }, /payment ids are used up/);
  await assert.rejects(store.put('id', entry('x'), { kind: 'small' }), /payment ids are used up/);
  await store.put('id', entry('shared'), { kind: 'small', always: true });
  assert.equal((await store.get('id')).body.toString(), 'shared', 'a few words about a payment that was made are never refused');
  assert.equal(await store.claim('sent', entry('mine'), { always: true }), null);
  assert.equal((await store.claim('sent', entry('yours'), { always: true })).body.toString(), 'mine');
  await store.claim('an-id-of-the-buyer', entry('words'), { always: true });
  assert.ok(![...redis.data].flat().some((x) => /an-id-of-the-buyer|words/.test(x)), 'Redis has neither the id nor what was written');
});

test('claim: null only when it is written, also when what was there goes away meanwhile', async () => {
  const redis = fakeRedis();
  const store = redis.store();
  await until(() => store.ready);
  const entry = (text) => ({ status: 0, headers: {}, body: Buffer.from(text), until: Date.now() + 60_000 });
  const said = async (key) => (await store.get(key))?.body.toString() ?? null;
  assert.equal(await store.claim('payment', entry('first')), null);
  // Its owner lets go between "there is something" and reading it.
  const has = redis.data.has.bind(redis.data);
  let times = 1;
  redis.data.has = (k) => { const was = has(k); if (was && times > 0) { times -= 1; redis.data.delete(k); } return was; };
  assert.equal(await store.claim('payment', entry('second')), null);
  assert.equal(await said('payment'), 'second');
  // Again and again: then it says so, and claims nothing.
  redis.data.has = () => true;
  redis.data.clear();
  await assert.rejects(store.claim('payment', entry('third')), /came and went/);
  assert.equal(await said('payment'), null);
});

test('replace: only what is still there as it was read, and it stays within the day', async () => {
  const redis = fakeRedis();
  const store = redis.store();
  await until(() => store.ready);
  const entry = (text, seconds = 60) => ({ status: 0, headers: {}, body: Buffer.from(text), until: Date.now() + seconds * 1000 });
  const said = async (key) => (await store.get(key))?.body.toString() ?? null;
  const is = (text) => (found) => found.body.toString() === text;
  assert.equal(await store.replace('x', () => true, entry('new')), false, 'nothing there');
  await store.claim('x', entry('old'));
  const before = new Map(redis.counts);
  assert.equal(await store.replace('x', is('another'), entry('new')), false);
  assert.equal(await said('x'), 'old');
  assert.equal(await store.replace('x', is('old'), entry('new', 500)), true);
  assert.equal(await said('x'), 'new');
  assert.deepEqual([[...redis.ttl.values()].includes(500), redis.counts], [true, before]);
  // Another process writes between reading and replacing.
  const late = store.replace('x', (found) => { redis.data.set([...redis.data.keys()][0], 'theirs'); return is('new')(found); }, null);
  assert.equal(await late, false);
  assert.deepEqual([...redis.data.values()], ['theirs']);
  redis.data.clear();
  await store.claim('x', entry('old'));
  assert.equal(await store.replace('x', is('old'), null), true);
  assert.equal(redis.data.size, 0);
  assert.deepEqual([...redis.counts.values()], [0], 'and what went away does not count');
});

test('the same id with another request: a payment still to be settled is refused, a CCD transfer already on chain is a new purchase', async () => {
  const s = await shop();
  try {
    const account = privateKeyToAccount(generatePrivateKey());
    const first = await s.usdc(account);
    assert.equal((await s.send(first)).status, 200);
    const elsewhere = `${s.url}&method=POST`;
    for (const target of [elsewhere, s.url.replace('/v1/pay', '/v1/buy')]) {
      const refused = await s.send(await s.usdc(account), target);
      assert.equal(refused.status, 409, target);
      assert.equal((await refused.json()).code, 'request_mismatch');
    }
    assert.deepEqual([s.seen.bought, s.seen.settled], [1, 1]);
    // The money of this transfer has moved: refusing it would leave the buyer with nothing.
    const hash = 'cd'.repeat(32);
    const ccd = await s.ccd(hash);
    const bought = await s.send(ccd);
    assert.equal(bought.status, 200);
    assert.equal(un(bought.headers.get('payment-response')).transaction, hash, 'its receipt names its own transaction');
    assert.deepEqual((await bought.json()).answer, { n: 2 });
    // The first purchase under the id still has its own answer, and the transfer can't buy a third thing.
    assert.deepEqual((await (await s.send(first)).json()).answer, { n: 1 });
    assert.equal((await s.send(ccd, elsewhere)).status, 409);
    assert.deepEqual([s.seen.bought, s.seen.settled, s.seen.refunds], [2, 2, 0]);
  } finally { s.close(); }
});

test('a store that is down, slow to fail or holds rubbish never stops a purchase; the answer is then kept in memory', async () => {
  for (const store of [
    { get: async () => { throw new Error('down'); }, put: async () => { throw new Error('down'); } },
    redisAnswerStore('redis://127.0.0.1:6379', { connect: () => ({ on() {}, connect: async () => { throw new Error('no'); } }), log: quiet }),
    redisAnswerStore('redis://127.0.0.1:6379', { log: quiet, connect: () => { const on = {}; return { on: (e, f) => { on[e] = f; }, connect: async () => on.ready(), get: async () => 'bm90IGFuIGFuc3dlciBhdCBhbGwsIHJlYWxseQ==', set: async () => {} }; } }),
  ]) {
    const s = await shop({ retry: createPaymentRetry({ store, awayMs: 0, log: quiet }) });
    try {
      const header = await s.usdc();
      assert.equal((await s.send(header)).status, 200);
      assert.deepEqual((await (await s.send(header)).json()).answer, { n: 1 });
      assert.deepEqual([s.seen.bought, s.seen.settled], [1, 1]);
    } finally { s.close(); }
  }
});

test('right after a restart the store waits for its first connection; later it does not', async () => {
  let up, open = false;
  let t = 0;
  const store = redisAnswerStore('redis://127.0.0.1:6379', { log: quiet, now: () => t, connect: () => { const on = {}; return { on: (e, f) => { on[e] = f; }, connect: async () => { up = on.ready; }, get: async () => { if (!open) throw new Error('The client is closed'); return null; } }; } });
  const asked = store.get('k');
  await wait(20);
  open = true;
  up();
  assert.equal(await asked, null, 'asked, once connected');
  const never = redisAnswerStore('redis://127.0.0.1:6379', { log: quiet, now: () => t, timeoutMs: 60_000, connect: () => ({ on() {}, connect: () => new Promise(() => {}) }) });
  t = 30_000;
  await assert.rejects(never.get('k'), /not connected/);
});

test('the store: no URL is no store; a Redis that does not answer is given up on; another key opens nothing', async () => {
  assert.equal(redisAnswerStore(''), null);
  const hangs = redisAnswerStore('redis://127.0.0.1:6379', { log: quiet, timeoutMs: 20, connect: () => { const on = {}; return { on: (e, f) => { on[e] = f; }, connect: async () => on.ready(), get: () => new Promise(() => {}), incrBy: () => new Promise(() => {}) }; } });
  await until(() => hangs.ready);
  await assert.rejects(hangs.get('k'), /did not answer$/);
  await assert.rejects(hangs.put('k', { status: 200, headers: {}, body: Buffer.from('x'), until: Date.now() + 1000 }), /did not answer/);
  const answer = { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from([0, 255, 10]), until: 5 };
  const sealed = seal('key-a', answer);
  assert.deepEqual(open('key-a', sealed), answer);
  assert.throws(() => open('key-b', sealed));
  assert.notEqual(nameOf('key-a'), nameOf('key-b'));
  assert.notEqual(sealed, seal('key-a', answer), 'a new nonce each time');
});

test('a store that answered late is left alone for a few seconds, so a purchase waits for it once; a new connection is used at once', async () => {
  let t = 0, asked = 0, hang = true, on = {};
  const store = redisAnswerStore('redis://127.0.0.1:6379', { log: quiet, now: () => t, timeoutMs: 20, connect: () => ({ on: (e, f) => { on[e] = f; }, connect: async () => on.ready(), get: () => { asked++; return hang ? new Promise(() => {}) : null; } }) });
  await until(() => store.ready);
  await assert.rejects(store.get('k'), /did not answer$/);
  for (let i = 0; i < 3; i++) await assert.rejects(store.get('k'), /a moment ago/);
  assert.equal(asked, 1);
  hang = false;
  t = 5000;
  assert.equal(await store.get('k'), null);
  hang = true;
  await assert.rejects(store.get('k'), /did not answer$/);
  hang = false;
  on.ready();
  assert.equal(await store.get('k'), null, 'connected again');
});

test('what no buyer waits for pauses nothing when it is late', async () => {
  const on = {}, hang = () => new Promise(() => {});
  let late = true;
  const client = { on: (e, f) => { on[e] = f; }, connect: async () => on.ready(), get: () => (late ? hang() : null), incrBy: hang, expire: hang };
  const store = redisAnswerStore('redis://127.0.0.1:6379', { log: quiet, timeoutMs: 20, connect: () => client });
  await until(() => store.ready);
  const some = { status: 0, headers: {}, body: Buffer.from('x'), until: Date.now() + 60_000 }, aside = { aside: true };
  await assert.rejects(store.get('k', aside), /did not answer$/);
  await assert.rejects(store.replace('k', () => true, some, aside), /did not answer$/);
  await assert.rejects(store.claim('k', some, aside), /did not answer$/);
  late = false;
  assert.equal(await store.get('k'), null, 'a purchase is still answered');
  // The other way round it waits too: it is one Redis.
  late = true;
  await assert.rejects(store.get('k'), /did not answer$/);
  await assert.rejects(store.get('k', aside), /a moment ago/);
});

test('the store counts answers that wait for their payment apart, and counts what is removed or written over no longer', async () => {
  const redis = fakeRedis();
  const day = Date.UTC(2026, 11, 22, 12);
  const store = redis.store({ maxDayBytes: 2000, maxDayWaitingBytes: 2000, now: () => day });
  await until(() => store.ready);
  const answer = { status: 200, headers: {}, body: require('node:crypto').randomBytes(600), until: day + 86_400_000 };
  for (let i = 0; i < 5; i++) { // each waits first, and is then paid
    await store.put(`waits ${i}`, answer, { kind: 'waiting' });
    if (i < 2) await store.put(`paid ${i}`, answer);
    await store.del(`waits ${i}`);
    await store.del(`waits ${i}`);
  }
  assert.equal(redis.counts.get('fizzl-answers:waiting-bytes:2026-12-22'), 0);
  // Removed after the count of its day is gone: that count is made again, and must end too.
  await store.put('late', answer, { kind: 'waiting' });
  redis.counts.clear();
  redis.ttl.clear();
  await store.del('late');
  assert.equal(redis.ttl.get('fizzl-answers:waiting-bytes:2026-12-22'), 172_800);
  redis.counts.clear();
  for (const kind of ['waiting', 'waiting']) await store.put('w', answer, { kind });
  await store.put('w2', answer, { kind: 'waiting' });
  await assert.rejects(store.put('w3', answer, { kind: 'waiting' }), /wait for their payment are used up/);
  assert.equal((await store.get('paid 1')).status, 200);
});

test('the store takes a limited number of bytes a day; past it nothing is written', async () => {
  const redis = fakeRedis();
  const day = Date.UTC(2026, 11, 22, 12);
  const answer = { status: 200, headers: {}, body: require('node:crypto').randomBytes(600), until: day + 86_400_000 };
  const store = redis.store({ maxDayBytes: 2000, now: () => day });
  await until(() => store.ready);
  await store.put('a', answer);
  await store.put('b', answer);
  await assert.rejects(store.put('c', answer), /used up/);
  assert.equal(redis.data.size, 2);
  await store.put('small', { ...answer, body: Buffer.from('x') }); // what was refused doesn't count
  redis.data.delete(nameOf('small'));
  assert.deepEqual((await store.get('a')).body, answer.body);
  assert.deepEqual([...redis.counts.keys()], ['fizzl-answers:bytes:2026-12-22']);
  assert.equal(redis.ttl.get('fizzl-answers:bytes:2026-12-22'), 172_800);
  const next = redis.store({ maxDayBytes: 2000, now: () => day + 86_300_000 });
  await until(() => next.ready);
  await next.put('d', { ...answer, until: day + 2 * 86_400_000 });
  assert.equal(redis.data.size, 3, 'the next day has room again');
});

test('memory: expired answers go by themselves, whatever their order; over the total the oldest go', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = 1000;
  const express = require('express');
  const fromStore = new Map();
  const retry = createPaymentRetry({ ttlMs: 1000, maxTotalBytes: 250, now: () => clock, store: { get: async (k) => { for (const [id, a] of fromStore) if (k.includes(id)) return a; return null; }, put: async () => {} } });
  const app = express();
  app.use(retry.middleware);
  app.post('/p', (_req, res) => { res.set('payment-response', 'x'); res.send('y'.repeat(100)); });
  const s = await listen(app);
  try {
    const call = (id) => fetch(`${s.url}/p`, { method: 'POST', headers: { 'payment-signature': b64({ accepted: {}, payload: {}, extensions: { 'payment-identifier': { info: { required: false, id } } } }) } }).then((r) => r.text());
    await call('id_aaaaaaaaaaaaaaaa'); // until 2000
    fromStore.set('id_bbbbbbbbbbbbbbbb', { status: 200, headers: {}, body: Buffer.from('old'), until: 1500 });
    assert.equal(await call('id_bbbbbbbbbbbbbbbb'), 'old');
    assert.equal(retry.size(), 2);
    clock = 1600;
    t.mock.timers.tick(10 * 60_000);
    assert.equal(retry.size(), 1, 'the later one had expired first');
    clock = 2001;
    t.mock.timers.tick(10 * 60_000);
    assert.equal(retry.size(), 0);
    fromStore.clear();
    for (const c of 'cdef') await call(`id_${c.repeat(16)}`);
    assert.equal(retry.size(), 2, '200 of at most 250 bytes');
  } finally { s.close(); }
});

test('the lock: ends with the work, not with the hang-up; a request that never ends counts as used', async () => {
  const lock = createPaymentLock();
  let finish = null;
  const express = require('express');
  const app = express();
  app.use(createOncePerPayment({ paths: ['/p', '/never'], lock, stuckMs: 60 }));
  app.post('/p', (_req, res) => { finish = (status) => res.status(status).json({}); });
  app.post('/never', () => {});
  const s = await listen(app);
  try {
    const pay = (nonce) => b64({ accepted: { network: BASE }, payload: { authorization: { from: PAY_TO, nonce } } });
    const hangUp = async (path, header) => { const r = http.request(`${s.url}${path}`, { method: 'POST', headers: { 'payment-signature': header } }); r.on('error', () => {}); r.end(); await wait(25); r.destroy(); await wait(10); };
    const again = async (header) => (await (await fetch(`${s.url}/p`, { method: 'POST', headers: { 'payment-signature': header } })).json()).error ?? '';
    await hangUp('/p', pay('0x1'));
    assert.match(await again(pay('0x1')), /already in use/, 'hung up, still running');
    finish(502);
    assert.equal((await lock.take(`${BASE}:${PAY_TO.toLowerCase()}:1`)).refused, null, 'failed: free again');
    await hangUp('/p', pay('0x2'));
    finish(200);
    assert.match(await again(pay('0x2')), /already used.*repeat it exactly, with the same id/);
    await hangUp('/never', pay('0x3'));
    await wait(60);
    assert.match(await again(pay('0x3')), /already used/);
    const odd = await fetch(`${s.url}/p`, { method: 'POST', headers: { 'payment-signature': b64({ accepted: { network: { toString: 1, valueOf: 1 } }, payload: { authorization: { from: PAY_TO, nonce: '0x4' } } }) } });
    assert.deepEqual([odd.status, /cannot be read/.test((await odd.json()).error)], [409, true], 'made to break the reader');
  } finally { s.close(); }
});
