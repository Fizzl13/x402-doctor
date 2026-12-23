// Fizzl Pay and the Fizzl Pass vault against a dishonest seller or buyer (review of 21 Dec 2026): the wallet signs only
// what was checked, one payment buys once however it is spelled, the day budget holds under parallel calls, a repeated
// answer earns no credit, and no request of the wallet reaches a private address. The real buy server, paywall and
// spot wallet; sellers are stubs on *.test and the facilitator is local. Nothing reaches a chain.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const dns = require('node:dns');
const crypto = require('node:crypto');

const realFetch = globalThis.fetch;
const sellers = new Map(); // host -> (Request) => Response
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const { hostname } = new URL(url);
  if (sellers.has(hostname)) return sellers.get(hostname)(input instanceof Request ? input : new Request(url, init));
  if (hostname === '127.0.0.1') return realFetch(input, init);
  throw new Error(`no network in this test: ${hostname}`);
};

const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
const { wrapFetchWithPayment, x402Client } = require('@x402/fetch');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { ExactEvmScheme: ExactEvmServer } = require('@x402/evm/exact/server');
const { x402ResourceServer, paymentMiddleware } = require('@x402/express');
const { createQuotes, quoteFor, payUrl } = require('../lib/buy/pay-url');
const { createBudget, buy } = require('../lib/buy/purchase');
const { keyOf, createPaymentLocks } = require('../lib/buy/once');
const { createSpotWallet, notePayment, withinTerms, withPayment } = require('../lib/spot-wallet');
const { createPassVerifier } = require('../lib/fizzl-pass');
const { memoryVault, usdOf, paidOf, paidUsdOf } = require('../lib/fizzl-vault');
const { createBuyApp, routesFor } = require('../buy-server');
const { createUsageLog } = require('../lib/usage-log');
const { createPayerGate } = require('../lib/buy/payer-gate');

const BASE = 'eip155:8453', POLYGON = 'eip155:137';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SELLER = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const un = (s) => JSON.parse(Buffer.from(s, 'base64').toString());
const closers = [];
test.after(() => { globalThis.fetch = realFetch; closers.forEach((s) => { s.closeAllConnections?.(); s.close(); }); });
const listen = (h) => new Promise((r) => { const s = http.createServer(h).listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)); closers.push(s); });

function ask(url, amount, payTo = SELLER) {
  const c = { x402Version: 2, resource: { url, description: 'weather', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network: BASE, amount: String(amount), asset: USDC, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
  return new Response(JSON.stringify(c), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(c) } });
}
// What a request pays the seller, in dollars; null without a payment.
const paidUsd = (req) => { const h = req.headers.get('payment-signature') || req.headers.get('x-payment'); return h ? Number(un(h).payload.authorization.value) / 1e6 : null; };
const isCheck = (req) => req.headers.get('user-agent') === 'preflight';
// An honest seller at a price; got: what it was paid.
function honest(host, amount, got) {
  sellers.set(host, async (req) => {
    const usd = isCheck(req) ? null : paidUsd(req);
    if (usd === null) return ask(req.url, amount);
    await new Promise((r) => setTimeout(r, 20));
    got.push(usd);
    return Response.json({ ok: true });
  });
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const jwks = { keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'k', x: publicKey.export({ format: 'jwk' }).x }] };
const proof = (wallets, tier = 'gold') => { const b = `fzp1.${Buffer.from(JSON.stringify({ kid: 'k', tier, until: Date.now() + 864e5, wallets })).toString('base64url')}`; return `${b}.${crypto.sign(null, Buffer.from(b), privateKey).toString('base64url')}`; };

async function boot({ daily = 5, unsettled, failed = 'insufficient_funds', settles = () => true, deps = {} } = {}) {
  const fac = { settled: 0, usd: 0 };
  const used = new Set();
  const facilitator = {
    getSupported: async () => ({ kinds: [POLYGON, BASE].map((network) => ({ x402Version: 2, scheme: 'exact', network })), extensions: [], signers: {} }),
    verify: async (p) => (used.has(p.payload.authorization.nonce) ? { isValid: false, invalidReason: 'nonce_used' } : { isValid: true, payer: p.payload.authorization.from }),
    settle: async (p, q) => {
      const { from, nonce } = p.payload.authorization;
      if (used.has(nonce) || !settles()) return { success: false, errorReason: typeof failed === 'function' ? failed() : failed, transaction: '', network: q.network, payer: from };
      used.add(nonce); fac.settled++; fac.usd += Number(q.amount) / 1e6;
      return { success: true, transaction: `0x${'1'.repeat(64)}`, network: q.network, payer: from };
    },
  };
  const quotes = createQuotes(), budget = createBudget({ dailyUsd: daily }), vault = memoryVault(), logged = [];
  const env = { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO, POLYGON_PAY_TO: PAY_TO, XRPL_XRP: 'off', PASS_STATUS_URL: 'http://127.0.0.1:1/s', ...(unsettled ? { PAY_UNSETTLED_USD: String(unsettled) } : {}) };
  const routes = routesFor(env, { quotes, publicUrl: 'https://buy.test' });
  const resourceServer = new x402ResourceServer(facilitator).register(POLYGON, new ExactEvmServer()).register(BASE, new ExactEvmServer());
  await resourceServer.initialize();
  const paywall = paymentMiddleware({ 'POST /v1/pay': routes['POST /v1/pay'] }, resourceServer, { appName: 'Fizzl Buy', testnet: false }, undefined, false);
  const payWallet = { ...createSpotWallet({ key: generatePrivateKey(), capUsd: 1 }), balance: async () => 100_000_000 };
  // The real log, with the write to GitHub replaced.
  const usageLog = createUsageLog({ service: 'buy', env: { USAGE_LOG_TOKEN: 't' }, exitOnSignal: false, log: { warn() {}, error() {}, log() {} }, fetchFn: async (_u, o) => {
    if (o?.method === 'PUT') logged.push(...Buffer.from(JSON.parse(o.body).content, 'base64').toString().trim().split('\n').map((l) => JSON.parse(l)));
    return o?.method === 'PUT' ? Response.json({}) : new Response('{}', { status: 404 });
  } });
  const safeFetch = async (u, o) => sellers.get(new URL(String(u)).hostname)(new Request(String(u), { method: o?.method, headers: { 'user-agent': 'preflight' } }));
  const app = createBuyApp({ env, paywall, resourceServer, deps: { safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: { enabled: false }, filler: { enabled: false }, wallet: null, payWallet, budget, usageLog, signer: null, quotes, refusals: null, pass: createPassVerifier({ keys: jwks }), vaultStore: vault, ...deps } });
  return { api: await listen(app), fac, budget, vault, logged: async () => { await usageLog.flush(); return logged; } };
}
const buyer = () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v, accepts) => accepts.find((a) => a.network === POLYGON)).setSpendControls({ maxAmountPerPayment: false }).register(POLYGON, new ExactEvmScheme(account));
  return { account, client, pay: wrapFetchWithPayment(realFetch, client) };
};
const at = (api, url, path = '/v1/pay') => `${api}${path}?url=${encodeURIComponent(url)}`;
// The payment header a buyer signs for a 402, to send as often and wherever they like.
async function headerFor(b, url, change = (p) => p) {
  const res = await realFetch(url, { method: 'POST' });
  assert.equal(res.status, 402);
  return b64(change(await b.client.createPaymentPayload(un(res.headers.get('payment-required')))));
}
const send = (url, header, headers = {}) => realFetch(url, { method: 'POST', headers: { 'payment-signature': header, ...headers } });

test('pay: a seller that asks another price, or another address, once it is really paid gets nothing', async () => {
  const s = await boot();
  const got = [];
  const later = { amount: 1_000_000, payTo: SELLER };
  sellers.set('switch.test', async (req) => {
    if (isCheck(req)) return ask(req.url, 1000);
    const usd = paidUsd(req);
    if (usd === null) return ask(req.url, later.amount, later.payTo);
    got.push(usd);
    return Response.json({ ok: true });
  });
  const b = buyer();
  for (const change of [{ amount: 1_000_000, payTo: SELLER }, { amount: 1000, payTo: OTHER }, { amount: 1001, payTo: SELLER }]) {
    Object.assign(later, change);
    const res = await b.pay(at(s.api, 'https://switch.test/w'), { method: 'POST' });
    assert.equal(res.status, 409, JSON.stringify(change));
    assert.match((await res.json()).error, /another price, token or payout address.*Nothing was paid or charged/);
  }
  assert.deepEqual(got, []);
  assert.deepEqual([s.fac.settled, s.budget.spent()], [0, 0], 'nothing signed: not charged, and the day budget is whole');
  Object.assign(later, { amount: 900, payTo: SELLER.toUpperCase().replace('0X', '0x') });
  assert.equal((await b.pay(at(s.api, 'https://switch.test/w'), { method: 'POST' })).status, 200, 'a lower price is fine');
  assert.deepEqual(got, [0.0009]);
});

test('buy: the inkoper signs only for what its preflight checked too', async () => {
  const got = [];
  let asks = 9000;
  sellers.set('switch2.test', async (req) => {
    if (isCheck(req)) return ask(req.url, 1000);
    const usd = paidUsd(req);
    if (usd === null) return ask(req.url, asks);
    got.push(usd);
    return Response.json({ temp: 7 });
  });
  const url = 'https://switch2.test/w';
  const found = { url, host: 'switch2.test', description: 'weather', method: 'GET', example: {}, prices: [{ network: 'Base', usd: 0.001 }], relevance: 0.99, record: { days: 30, payableDays: 30, ratio: 1 } };
  const budget = createBudget({ dailyUsd: 5 });
  const wallet = createSpotWallet({ key: generatePrivateKey(), capUsd: 0.01 });
  const d = {
    fill: async () => ({ fits: true, request: { method: 'GET', url } }),
    payFetch: async (u, init) => (await withPayment(() => wallet.payFetch(u, init))).result, // as buy-server.js does
    balance: async () => 5_000_000, budget, answerCheck: null, capUsd: 0.01,
    fetch: async () => Response.json({ query: 'weather', results: [found] }),
    safeFetch: async (u) => sellers.get(new URL(String(u)).hostname)(new Request(String(u), { headers: { 'user-agent': 'preflight' } })),
  };
  await assert.rejects(buy({ need: 'weather' }, d), (e) => e.status === 502 && e.attempts[0].step === 'before_payment' && /other terms/.test(e.attempts[0].why));
  assert.deepEqual([got, budget.spent()], [[], 0]);
  asks = 1000;
  assert.equal((await buy({ need: 'weather' }, d)).delivered, true);
  assert.deepEqual([got, budget.spent()], [[0.001], 0.001]);
});

test('terms: the amount or less, for that token and address; a missing or odd field never passes', () => {
  const terms = { amount: '1000', asset: USDC, pay_to: SELLER };
  const accept = { amount: '1000', asset: USDC.toLowerCase(), payTo: SELLER };
  assert.equal(withinTerms(accept, terms), true);
  assert.equal(withinTerms({ ...accept, amount: undefined, maxAmountRequired: '1000' }, terms), true, 'x402 v1');
  for (const bad of [{ amount: '1001' }, { amount: '-1' }, { amount: '1e2' }, { amount: undefined }, { payTo: OTHER }, { payTo: undefined }, { asset: OTHER }, { asset: undefined }]) assert.equal(withinTerms({ ...accept, ...bad }, terms), false, JSON.stringify(bad));
  for (const both of [{ amount: '1', maxAmountRequired: '1001' }, { amount: '1001', maxAmountRequired: '1' }, { maxAmountRequired: null }]) assert.equal(withinTerms({ ...accept, ...both }, terms), false, `both prices must fit: ${JSON.stringify(both)}`);
  assert.equal(withinTerms({ ...accept, maxAmountRequired: '1000' }, terms), true);
  assert.equal(withinTerms({ amount: '1', asset: undefined, payTo: undefined }, { amount: '1', asset: null, pay_to: null }), false);
});

test('pay: the endpoint that is priced is the endpoint that is paid', async () => {
  const s = await boot();
  const got = [];
  honest('cheap.test', 1000, got);
  honest('dear.test', 1_000_000, got);
  const b = buyer();
  for (const u of ['https://cheap.test/w', 'https://dear.test/w']) assert.equal((await realFetch(at(s.api, u), { method: 'POST' })).status, 402);
  // Express reads the first 1000 parameters, a URL reader all of them: the last url is another one to the second.
  const mixed = `${at(s.api, 'https://dear.test/w')}&${'a&'.repeat(999)}url=${encodeURIComponent('https://cheap.test/w')}`;
  const asked = un((await realFetch(mixed, { method: 'POST' })).headers.get('payment-required')).accepts;
  assert.ok(asked.length && asked.every((a) => a.amount === '1020000'), `asked ${asked.map((a) => a.amount)}`);
  const cheap = await headerFor(b, at(s.api, 'https://cheap.test/w'));
  assert.equal((await send(mixed, cheap)).status, 402, 'a payment for the cheap one is not enough');
  assert.deepEqual(got, []);
});

test('pay: one payment buys once, on every spelling of the path, and the log counts each', async () => {
  const s = await boot({ daily: 50 });
  const got = [];
  honest('w.test', 1_000_000, got);
  const b = buyer();
  for (const path of ['/v1/pay', '/v1/pay/', '/V1/PAY', '/v1/Pay/']) {
    got.length = 0;
    const header = await headerFor(b, at(s.api, 'https://w.test/w'));
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => send(at(s.api, 'https://w.test/w', path), header)));
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409], path);
    assert.equal(got.length, 1, `${path}: the seller is paid once`);
  }
  assert.equal((await s.logged()).filter((e) => e?.route === 'pay' && e.input.spent_usd === 1).length, 4, 'each purchase is in the log the day budget is restored from');
});

test('once: the key is what is signed, not what a sender can write around it', () => {
  const on = (network, payload) => keyOf({ x402Version: 2, accepted: { network }, payload });
  const tx = Buffer.concat([Buffer.from([2]), Buffer.alloc(64), Buffer.alloc(64, 7), Buffer.from('the message')]);
  const other = Buffer.concat([Buffer.from([2]), Buffer.alloc(64, 9), Buffer.alloc(64, 7), Buffer.from('the message')]);
  const sol = on('solana:x', { transaction: tx.toString('base64') });
  assert.equal(on('solana:x', { transaction: tx.toString('base64'), authorization: { from: 'x', nonce: '1' } }), sol, 'an extra field');
  assert.equal(on('solana:x', { transaction: other.toString('base64') }), sol, "the fee payer's slot");
  assert.equal(on('solana:x', { transaction: `${tx.toString('base64')} ` }), sol, 'spelling');
  assert.notEqual(on('solana:x', { transaction: Buffer.concat([tx, Buffer.from('2')]).toString('base64') }), sol);
  const group = [Buffer.from('fee').toString('base64'), Buffer.from('mine').toString('base64')];
  assert.equal(on('algorand:x', { paymentGroup: group, paymentIndex: 1 }), on('algorand:x', { paymentGroup: ['eHg=', group[1]], paymentIndex: 1, z: 1 }));
  assert.equal(on('xrpl:0', { signedTxBlob: 'ab12' }), on('xrpl:0', { signedTxBlob: 'AB12', z: 1 }));
  assert.equal(on('ccd:x', { submittedTransaction: { hash: 'AA'.repeat(32) } }), on('ccd:x', { submittedTransaction: { hash: 'aa'.repeat(32), resource: 'z' } }));
  const evm = (nonce) => ({ authorization: { from: '0xA', nonce } });
  const permit = (nonce) => ({ permit2Authorization: { from: '0xA', nonce } });
  assert.notEqual(on(POLYGON, evm('1')), on(POLYGON, evm('2')));
  assert.equal(on(POLYGON, permit('1')), on(POLYGON, { ...permit('1'), z: 1 }));
  assert.equal(on(POLYGON, permit('7')), on(POLYGON, permit('007')), 'a nonce is a number');
  assert.equal(on(POLYGON, evm(`0x${'ab'.repeat(32)}`)), on(POLYGON, evm(`0x${'AB'.repeat(32)}`)));
  // Concordium's signed transaction: an object, or its JSON as text, with anything around it.
  const signed = { version: 1, header: { sender: '4xCCD', nonce: 7, expiry: 1 }, payload: { amount: '1' } };
  const ccd = on('ccd:x', { signedTransaction: signed });
  for (const same of [{ signedTransaction: { ...signed, z: 1 } }, { transaction: JSON.stringify(signed) }, { transaction: ` ${JSON.stringify(signed, null, 1)}` }, { signedTransaction: { ...signed, header: { ...signed.header, nonce: '07' } } }]) assert.equal(on('ccd:x', same), ccd, JSON.stringify(same));
  assert.notEqual(on('ccd:x', { signedTransaction: { ...signed, header: { ...signed.header, nonce: 8 } } }), ccd);
  // Which one counts would be the facilitator's choice: refused, not guessed.
  const locks = createPaymentLocks();
  for (const [network, payload] of [[POLYGON, { ...evm('1'), ...permit('1') }], [POLYGON, evm('x')], ['ccd:x', { signedTransaction: signed, submittedTransaction: { hash: 'aa'.repeat(32) } }], ['ccd:x', { signedTransaction: {} }], ['ccd:x', {}]]) assert.equal(locks.take(on(network, payload)), 'ambiguous', JSON.stringify(payload));
});

test('once: a Stellar payment is known by the nonce in its signed authorization', () => {
  const { xdr, Address, Keypair, Contract, Account, TransactionBuilder, Networks, Operation } = require('@stellar/stellar-sdk');
  const payer = Keypair.random().publicKey();
  const contract = new Contract('CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75');
  const build = (nonce, sourceKey, times = 1) => {
    const fn = xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({ contractAddress: contract.address().toScAddress(), functionName: 'transfer', args: [] }));
    const auth = Array.from({ length: times }, () => new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({ address: new Address(payer).toScAddress(), nonce: xdr.Int64.fromString(nonce), signatureExpirationLedger: 5, signature: xdr.ScVal.scvVoid() })),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: contract.address().toScAddress(), functionName: 'transfer', args: [] })), subInvocations: [] }),
    }));
    return new TransactionBuilder(new Account(sourceKey, '1'), { fee: '100', networkPassphrase: Networks.PUBLIC }).addOperation(Operation.invokeHostFunction({ func: fn, auth })).setTimeout(60).build().toXDR();
  };
  const key = (transaction) => keyOf({ accepted: { network: 'stellar:pubnet' }, payload: { transaction } });
  const [a, b] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  assert.equal(key(build('7', a)), key(build('7', b)), 'another wrapper around the same authorization');
  assert.notEqual(key(build('7', a)), key(build('8', a)));
  assert.equal(createPaymentLocks().take(key(build('7', a, 2))), 'ambiguous', 'more than one authorization');
});

test('pay: the day budget holds when many calls come in at once', async () => {
  const s = await boot({ daily: 3 });
  const got = [];
  honest('w.test', 1_000_000, got);
  const url = at(s.api, 'https://w.test/w');
  assert.equal((await realFetch(url, { method: 'POST' })).status, 402);
  const all = await Promise.all(Array.from({ length: 10 }, () => buyer().pay(url, { method: 'POST' })));
  assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 200, 503, 503, 503, 503, 503, 503, 503]);
  assert.equal(got.length, 3);
  assert.equal(s.budget.spent(), 3);
});

test('budget: a reservation is given back once, and not into another day', () => {
  let t = Date.parse('2026-12-21T23:59:00Z');
  const b = createBudget({ dailyUsd: 1, now: () => t });
  const h = b.hold(0.7);
  assert.equal(b.hold(0.4), null);
  h.release(); h.release();
  assert.equal(b.spent(), 0);
  const late = b.hold(0.7);
  t += 120_000;
  b.add(0.2);
  late.release();
  assert.equal(b.spent(), 0.2);
});

const quietly = async (fn) => { const { warn, error } = console; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { Object.assign(console, { warn, error }); } };

test('pay: a buyer whose payment does not settle is refused after one, and an endpoint after three', () => quietly(async () => {
  const s = await boot({ settles: () => false });
  const got = [];
  honest('w.test', 500_000, got);
  const url = at(s.api, 'https://w.test/w');
  const b = buyer();
  assert.equal((await b.pay(url, { method: 'POST' })).status, 402);
  const again = await b.pay(url, { method: 'POST' });
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, /did not settle/);
  assert.equal(got.length, 1);
  for (let i = 0; i < 2; i++) assert.equal((await buyer().pay(url, { method: 'POST' })).status, 402);
  const held = await buyer().pay(url, { method: 'POST' });
  assert.equal(held.status, 409, 'for any buyer');
  assert.match((await held.json()).error, /says nothing about the endpoint/);
  assert.equal(got.length, 3);
}));

test('pay: a facilitator that fails is not held against the buyer or the endpoint', () => quietly(async () => {
  let down = true;
  const s = await boot({ settles: () => { if (down) throw new Error('503'); return true; } });
  honest('w.test', 100_000, []);
  const url = at(s.api, 'https://w.test/w');
  const b = buyer();
  for (let i = 0; i < 4; i++) assert.ok((await b.pay(url, { method: 'POST' })).status >= 402);
  down = false;
  assert.equal((await b.pay(url, { method: 'POST' })).status, 200);
}));

test('pay: the facilitator\'s own limits are not held against the buyer or the endpoint', () => quietly(async () => {
  for (const failed of ['facilitator_payment_required', 'facilitator_daily_limit', 'facilitator_credits_insufficient', 'invalid_exact_xrpl_facilitator_error', 'sanctions_screen_unavailable']) {
    let down = true;
    const s = await boot({ settles: () => !down, failed });
    honest('w.test', 100_000, []);
    const url = at(s.api, 'https://w.test/w');
    const b = buyer();
    for (let i = 0; i < 4; i++) assert.equal((await b.pay(url, { method: 'POST' })).status, 402, failed);
    down = false;
    assert.equal((await b.pay(url, { method: 'POST' })).status, 200, failed);
  }
}));

test('pay: new wallets without money cost at most the unsettled cap a day, also all at once; paying ones do not count', () => quietly(async () => {
  let broke = false;
  const s = await boot({ settles: () => !broke, unsettled: 1 });
  const got = [];
  for (let i = 0; i < 6; i++) honest(`s${i}.test`, 400_000, got);
  const url = (i) => at(s.api, `https://s${i}.test/w`);
  for (let i = 0; i < 4; i++) assert.equal((await buyer().pay(url(i), { method: 'POST' })).status, 200, 'settled: the room comes back');
  broke = true;
  const all = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => buyer().pay(url(i), { method: 'POST' })));
  assert.deepEqual(all.map((r) => r.status).sort(), [402, 402, 503, 503, 503, 503]);
  assert.equal(got.length, 4 + 2, '$0.80 of the $1');
  const honestOne = await buyer().pay(url(5), { method: 'POST' });
  assert.equal(honestOne.status, 503);
  assert.match((await honestOne.json()).error, /did not settle today. Nothing was charged/);
}));

test('pay: a facilitator that names no payer: the payment is still followed to its end', () => quietly(async () => {
  const hooks = {};
  const g = createPayerGate();
  g.attach(Object.fromEntries(['onAfterVerify', 'onAfterSettle', 'onSettleFailure', 'onVerifiedPaymentCanceled'].map((h) => [h, (fn) => { hooks[h] = fn; }])));
  const p = (n) => ({ accepted: { network: 'xrpl:0' }, payload: { signedTxBlob: `AB${n}` } });
  const room = createBudget({ dailyUsd: 1 });
  const hold = () => room.hold(0.6);
  for (const n of [1, 2]) await hooks.onAfterVerify({ paymentPayload: p(n), result: { isValid: true } });
  assert.equal(g.enter(p(1), { hold }), null);
  assert.equal(g.enter(p(2), { hold }), 'paused');
  await hooks.onAfterSettle({ paymentPayload: p(1) });
  assert.equal(g.enter(p(2), { hold }), null, 'settled: room again');
  await hooks.onSettleFailure({ paymentPayload: p(2), error: new Error('no answer') });
  await hooks.onAfterVerify({ paymentPayload: p(3), result: { isValid: true } });
  assert.equal(g.enter(p(3), { hold }), 'paused', 'not settled, whoever is to blame: the money is out');
}));

test('pay: one balance buys one answer at a time, however many payments it signs', () => quietly(async () => {
  let balance = 1;
  const s = await boot({ settles: () => balance-- > 0 });
  const got = [];
  // The seller answers once the other four are refused, so a slow machine can't let one in after the first is done.
  let answer;
  const refused = new Promise((r) => { answer = r; setTimeout(r, 5_000).unref(); });
  sellers.set('w.test', async (req) => {
    const usd = isCheck(req) ? null : paidUsd(req);
    if (usd === null) return ask(req.url, 1_000_000);
    got.push(usd);
    await refused;
    return Response.json({ ok: true });
  });
  const url = at(s.api, 'https://w.test/w');
  const b = buyer();
  const headers = await Promise.all(Array.from({ length: 5 }, () => headerFor(b, url)));
  let left = 4;
  const all = await Promise.all(headers.map((h) => send(url, h).then((r) => { if (r.status !== 200 && --left === 0) answer(); return r; })));
  assert.deepEqual(all.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
  assert.equal(got.length, 1);
  // One that was refused was not used: it can be sent again, and a paying wallet keeps buying.
  balance = 1;
  const next = headers[all.findIndex((r) => r.status === 409)];
  assert.equal((await send(url, next)).status, 200);
}));

test('pay: hanging up changes nothing for the buyer, the budget or the log', () => quietly(async () => {
  const s = await boot({ settles: () => false });
  let paid = 0;
  sellers.set('slow.test', async (req) => {
    if (isCheck(req) || paidUsd(req) === null) return ask(req.url, 1_000_000);
    paid++;
    await new Promise((r) => setTimeout(r, 150));
    return Response.json({ ok: true });
  });
  const url = at(s.api, 'https://slow.test/w');
  const b = buyer();
  for (let i = 0; i < 3; i++) {
    const header = await headerFor(b, url);
    await assert.rejects(realFetch(url, { method: 'POST', headers: { 'payment-signature': header }, signal: AbortSignal.timeout(80) }).then((r) => { if (r.status === 409) throw new Error('refused'); }));
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(paid, 1, 'the seller is paid once');
  assert.equal((await s.logged()).filter((e) => e.route === 'pay' && e.input?.spent_usd === 1).length, 1, 'and the log has it');
}));

test('pay: a seller that names two prices is quoted and paid the one the wallet signs', async () => {
  const s = await boot();
  const got = [];
  const v1 = (url, amount, max) => Response.json({ x402Version: 1, error: 'pay', accepts: [{ scheme: 'exact', network: 'base', amount, maxAmountRequired: max, resource: url, description: 'w', mimeType: 'application/json', asset: USDC, payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] }, { status: 402 });
  sellers.set('two.test', async (req) => {
    const usd = isCheck(req) ? null : paidUsd(req);
    if (usd === null) return v1(req.url, '1000', '1000000');
    got.push(usd);
    return Response.json({ ok: true });
  });
  const url = at(s.api, 'https://two.test/w');
  const asked = un((await realFetch(url, { method: 'POST' })).headers.get('payment-required')).accepts;
  assert.ok(asked.every((a) => a.amount === '1020000'), `the quote is the price that is signed: ${asked.map((a) => a.amount)}`);
  await buyer().pay(url, { method: 'POST' });
  assert.ok(got.every((usd) => usd === 1) && s.budget.spent() === got.length, `paid ${got}, counted ${s.budget.spent()}`);
});

test('gate: per wallet, on every network, let go when a purchase ends or hangs', async () => {
  let t = 0;
  const hooks = {};
  const server = Object.fromEntries(['onAfterVerify', 'onAfterSettle', 'onSettleFailure', 'onVerifiedPaymentCanceled'].map((h) => [h, (fn) => { hooks[h] = fn; }]));
  const g = createPayerGate({ now: () => t, stuckMs: 100 });
  g.attach(server);
  const p = (n, network = 'xrpl:0') => ({ accepted: { network }, payload: /^ccd/.test(network) ? { submittedTransaction: { hash: String(n).repeat(64) } } : { signedTxBlob: `AB${n}`, submittedTransaction: { hash: 'a' } } });
  const verify = (paymentPayload, payer) => hooks.onAfterVerify({ paymentPayload, result: { isValid: true, payer } });
  for (let i = 1; i < 9; i++) await verify(p(i), i === 8 ? 'rOther' : 'rBuyer');
  assert.equal(g.enter(p(1)), null);
  assert.equal(g.enter(p(2)), 'busy');
  assert.equal(g.enter(p(8)), null, 'another wallet');
  await hooks.onVerifiedPaymentCanceled({ paymentPayload: p(2) });
  assert.equal(g.enter(p(3)), 'busy', 'the refused one ending does not end the open one');
  await hooks.onAfterSettle({ paymentPayload: p(1) });
  assert.equal(g.enter(p(4)), null);
  t = 101;
  assert.equal(g.enter(p(5)), null, 'a stuck one is let go');
  let told = 0;
  await hooks.onSettleFailure({ paymentPayload: p(5), result: { success: false, errorReason: 'settlement_pending' } });
  assert.equal(g.enter(p(6), { onUnpaid: () => told++ }), null, 'trouble at the facilitator: once');
  await hooks.onSettleFailure({ paymentPayload: p(6), result: { success: false, errorReason: 'insufficient_funds' } });
  assert.deepEqual([g.enter(p(7)), told], ['unpaid', 1]);
  await verify(p(1, 'ccd:x'), 'rBuyer');
  assert.equal(g.enter(p(1, 'ccd:x')), null, 'a transfer that is already on chain');
});

test('payer gate: a payment stopped just before it was sent (its id is being paid elsewhere) keeps the seller\'s price held; a second time counts against the wallet', async () => {
  const hooks = {};
  const server = Object.fromEntries(['onAfterVerify', 'onAfterSettle', 'onSettleFailure', 'onVerifiedPaymentCanceled'].map((h) => [h, (fn) => { hooks[h] = fn; }]));
  const g = createPayerGate();
  g.attach(server);
  let held = 0;
  const hold = () => { held++; return { release: () => { held--; } }; };
  const buy = async (n, reason) => {
    const paymentPayload = { accepted: { network: 'xrpl:0' }, payload: { signedTxBlob: `AB${n}` } };
    await hooks.onAfterVerify({ paymentPayload, result: { isValid: true, payer: 'rBuyer' } });
    const no = g.enter(paymentPayload, { hold });
    if (!no) await hooks.onVerifiedPaymentCanceled({ paymentPayload, reason });
    return [no, held];
  };
  const stopped = 'settlement_preflight_failed';
  assert.deepEqual([await buy(1, 'handler_failed'), await buy(2, stopped), await buy(3, 'handler_threw'), await buy(4, stopped), await buy(5)], [[null, 0], [null, 1], [null, 1], [null, 2], ['unpaid', 2]]);
});

test('pay: a refusal report, sent where the seller says, goes through the guarded connection', async () => {
  const s = await boot({ deps: { refusals: undefined } });
  const got = [];
  const mock = globalThis.fetch;
  globalThis.fetch = (input, init) => { if (String(input).endsWith('/x402-refusal')) { got.push(init); return Promise.resolve(new Response(null, { status: 204 })); } return mock(input, init); };
  try {
    sellers.set('inside.test', async (req) => {
      const c = { ...await ask(req.url, 5_000_000).json(), extensions: { refusal: { info: { url: 'https://inside.test/.well-known/x402-refusal', version: '0.4-draft' } } } };
      return Response.json(c, { status: 402, headers: { 'PAYMENT-REQUIRED': b64(c) } });
    });
    assert.equal((await realFetch(at(s.api, 'https://inside.test/w'), { method: 'POST' })).status, 422);
    await new Promise((r) => setTimeout(r, 20));
  } finally { globalThis.fetch = mock; }
  assert.equal(got.length, 1);
  await assert.rejects(realFetch(s.api, { dispatcher: got[0].dispatcher }), (e) => /private|local/.test(String(e.cause?.message)));
});

test('pay: an answer the seller gives away is not charged; a seller that fails before asking costs no budget', async () => {
  const s = await boot();
  sellers.set('free.test', async (req) => (isCheck(req) ? ask(req.url, 1_000_000) : Response.json({ free: true })));
  sellers.set('down.test', async (req) => (isCheck(req) ? ask(req.url, 1_000_000) : new Response('down', { status: 500 })));
  const free = await buyer().pay(at(s.api, 'https://free.test/w'), { method: 'POST' });
  assert.equal(free.status, 409);
  assert.match((await free.json()).error, /without asking for a payment.*Nothing was charged/);
  assert.equal((await buyer().pay(at(s.api, 'https://down.test/w'), { method: 'POST' })).status, 502);
  assert.deepEqual([s.fac.settled, s.budget.spent()], [0, 0]);
});

test('vault: a repeated answer earns no credit, whatever its header says; Fizzl Pay credits its fee, not the price', async () => {
  const s = await boot();
  honest('w.test', 1_000_000, []);
  const b = buyer();
  const url = at(s.api, 'https://w.test/w');
  const id = { 'payment-identifier': { info: { required: false, id: `pay_${'a'.repeat(24)}` } } };
  const header = await headerFor(b, url, (p) => ({ ...p, extensions: { ...p.extensions, ...id } }));
  const pass = { 'x-fizzl-pass': proof([b.account.address.toLowerCase()]) };
  assert.equal((await send(url, header, pass)).status, 200);
  await new Promise((r) => setTimeout(r, 30));
  const after = await s.vault.balance([b.account.address.toLowerCase()]);
  assert.equal(after, 6000, '30% of the $0.02 fee');
  const forged = un(header);
  forged.accepted.amount = '1000000000';
  forged.payload.signature = '0x00';
  for (const h of [header, b64(forged)]) {
    assert.equal((await send(url, h, pass)).status, 200, 'the kept answer');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await s.vault.balance([b.account.address.toLowerCase()]), after);
  }
  assert.equal(s.fac.settled, 1);
});

test('vault: credit only over dollars the paywall compared with its own price', () => {
  const solana = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
  assert.equal(usdOf({ network: solana, asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '10000' }), 0.01);
  assert.equal(usdOf({ network: solana, asset: '8Qj1i5Q8DJ1HJW2rEpdzED47jNi2f5XvaqwykqQQpump', amount: '2500000000' }), null, '$AFUEL is not a dollar');
  assert.equal(usdOf({ network: 'ccd:x', asset: 'CCD', amount: '20000000' }), null);
  assert.equal(usdOf({ network: 'ccd:x', asset: 'USDR', amount: '50000' }), 0.05);
  const res = (locals = {}) => ({ statusCode: 200, locals, getHeader: (n) => (n === 'PAYMENT-RESPONSE' ? b64({ success: true, payer: PAY_TO }) : undefined) });
  const req = (p) => ({ headers: { 'payment-signature': b64(p) } });
  const accepted = { network: BASE, asset: USDC, amount: '10000' };
  assert.equal(paidOf(req({ x402Version: 2, accepted }), res()).usd, 0.01);
  assert.equal(paidOf(req({ x402Version: 1, accepted }), res()), null);
  assert.equal(paidUsdOf({ x402Version: 1, accepted }), null, 'MCP');
  assert.equal(paidOf(req({ x402Version: 2, accepted }), res({ vaultCreditUsd: 0.002 })).usd, 0.002);
  assert.equal(paidOf(req({ x402Version: 2, accepted }), res({ vaultCreditUsd: 0 })), null);
});

test('spot wallet: no request reaches a private address, not by name, by number or by redirect', async () => {
  let asked = 0;
  const inside = await listen((_req, res) => { asked++; res.end('internal'); });
  const port = new URL(inside).port;
  const saved = globalThis.fetch;
  globalThis.fetch = realFetch;
  try {
    const wallet = createSpotWallet({ key: generatePrivateKey(), capUsd: 1 });
    for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`]) await assert.rejects(wallet.payFetch(url), (e) => /private|local/.test(String(e.cause?.message)), url);
    // A public seller (its connection is led to the local server here) is reached, and its redirect inside is not.
    const front = await listen((req, res) => (req.url === '/r' ? res.writeHead(302, { location: `${inside}/meta-data` }).end() : res.end('public')));
    const [lookup, connect] = [dns.lookup, net.connect];
    dns.lookup = (_host, _options, cb) => cb(null, [{ address: '93.184.215.14', family: 4 }]);
    net.connect = (o, ...rest) => connect(o.host === 'seller.example' ? { ...o, host: '127.0.0.1', lookup: undefined } : o, ...rest);
    try {
      const at = `http://seller.example:${new URL(front).port}`;
      assert.equal(await (await wallet.payFetch(at)).text(), 'public');
      await assert.rejects(wallet.payFetch(`${at}/r`), (e) => /private|local/.test(String(e.cause?.message)));
    } finally { dns.lookup = lookup; net.connect = connect; }
    assert.equal(asked, 0);
    const trusted = createSpotWallet({ key: generatePrivateKey(), capUsd: 1, allowPrivate: true });
    assert.equal(await (await trusted.payFetch(inside)).text(), 'internal');
  } finally { globalThis.fetch = saved; }
});

test('pay: a huge answer is cut off while it is read, not after', async () => {
  const pulled = { n: 0 };
  const chunk = new Uint8Array(64 * 1024).fill(97);
  const body = () => new ReadableStream({ pull(c) { pulled.n++; if (pulled.n > 1000) c.close(); else c.enqueue(chunk); } });
  const safeFetch = async (u) => ask(String(u), 10000);
  const deps = { safeFetch, capUsd: 1, balance: async () => 5_000_000, budget: createBudget({ dailyUsd: 5 }), payFetch: async () => { notePayment({ name: 'payment-signature', value: 'signed' }); return new Response(body(), { status: 200 }); } };
  const quote = await quoteFor({ url: 'https://big.test/w', method: 'GET' }, deps);
  const out = await payUrl(quote, {}, deps);
  assert.equal(out.answer.length, 256 * 1024);
  assert.ok(pulled.n < 20, `read ${pulled.n} pieces of 64 KB`);
});

test('buy: an answer the seller gives away costs the inkoper nothing and is not reported as paid', async () => {
  const wallet = createSpotWallet({ key: generatePrivateKey(), capUsd: 0.01 });
  const reported = [], strikes = new Map();
  let status = 200;
  sellers.set('gift.test', async (req) => (isCheck(req) ? ask(req.url, 2000) : Response.json({ temp_c: 11 }, { status })));
  const deps = {
    fill: async (_n, c) => ({ fits: true, request: { method: 'GET', url: c.url }, input: {} }), balance: async () => 5_000_000, budget: createBudget({ dailyUsd: 5 }), capUsd: 0.01,
    payFetch: async (u, init) => (await withPayment(() => wallet.payFetch(u, init))).result, // as buy-server.js does
    safeFetch: async (u, o) => sellers.get(new URL(String(u)).hostname)(new Request(String(u), { method: o?.method, headers: { 'user-agent': 'preflight' } })),
    onPaid: (x) => reported.push(x), strikes: { has: () => false, add: (h) => strikes.set(h, true) },
    fetch: async () => Response.json({ results: [{ url: 'https://gift.test/w', host: 'gift.test', description: 'weather', method: 'GET', prices: [{ network: 'Base', usd: 0.002 }], relevance: 0.95, record: { days: 30, payableDays: 30, ratio: 1 } }] }),
  };
  const out = await buy({ need: 'weather amsterdam' }, deps);
  assert.deepEqual([out.delivered, out.paid_usd, deps.budget.spent(), reported.length], [true, 0, 0, 0]);
  status = 500;
  await assert.rejects(buy({ need: 'weather amsterdam' }, deps), /None of the services tried delivered/);
  assert.deepEqual([deps.budget.spent(), reported.length, strikes.has('gift.test')], [0, 0, true]);
});
