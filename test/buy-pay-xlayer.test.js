// Fizzl Pay paid out of an agent vault on X Layer (contracts/agent-vault): the real buy server and paywall, a facilitator and a seller on
// *.test made up. The vault pays only addresses on its seller list, and Fizzl Pay's is one of them: so on X Layer Fizzl Pay buys only
// where that list's own rule holds, or a stolen agent key could be paid out through us. Nothing reaches a chain.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { ExactEvmScheme } = require('@x402/evm/exact/server');
const { x402ResourceServer, paymentMiddleware } = require('@x402/express');
const { createQuotes, quoteFor, payUrl } = require('../lib/buy/pay-url');
const { createBudget } = require('../lib/buy/purchase');
const { notePayment } = require('../lib/spot-wallet');
const { createBuyApp, routesFor } = require('../buy-server');
const { createFacilitatorStart } = require('../lib/facilitator-start');

const BASE = 'eip155:8453', XLAYER = 'eip155:196', USDT0 = '0x779ded0c9e1022225f8e0630b35a9b54be713736';
const SELLER = `0x${'22'.repeat(20)}`, PAY_TO = `0x${'11'.repeat(20)}`, VAULT = `0x${'77'.repeat(20)}`, URL_ = 'https://seller.test/w';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64'), un = (s) => JSON.parse(Buffer.from(s, 'base64').toString());
const { payToMap } = require('../lib/payee-history');
const PT = { a: payToMap([{ network: BASE, pay_to: SELLER }]), s: '2026-10-01' }; // the scan knows the seller's address
const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

const safeFetch = async (url) => {
  const c = { x402Version: 2, resource: { url: String(url), description: 'weather', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
  return new Response(JSON.stringify(c), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(c) } });
};
// What the daily scan says: `good` of `days` days, and any other field of a record.
const record = (good, days = good, over = {}) => ({ days_checked: days, days_payable: good, payable_ratio: good / days, history: 'x'.repeat(days), payto: PT, days: Array.from({ length: days }, (_, i) => day(days - 1 - i)), ...over });
const index = (state) => ({ lookup: async () => state.record });

async function boot(state) {
  const fac = { verified: [], settled: 0 }, paid = [], quotes = createQuotes(), closers = [];
  const facilitator = {
    getSupported: async () => ({ kinds: [BASE, XLAYER].map((network) => ({ x402Version: 2, scheme: 'exact', network })), extensions: [], signers: {} }),
    verify: async (p, q) => { fac.verified.push([q.network, q.amount]); return { isValid: true, payer: p.payload.authorization.from }; },
    settle: async (p, q) => { fac.settled++; return { success: true, transaction: `0x${'cd'.repeat(32)}`, network: q.network, payer: p.payload.authorization.from }; },
  };
  const env = { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO, XLAYER_PAY_TO: PAY_TO, XRPL_XRP: 'off' };
  // As the server starts it: this part leaves an option without a price out of the 402.
  const start = createFacilitatorStart([facilitator]);
  const resourceServer = new x402ResourceServer(start.clients).register(BASE, new ExactEvmScheme()).register(XLAYER, new ExactEvmScheme());
  start.attach(resourceServer, [BASE, XLAYER]);
  await resourceServer.initialize();
  const paywall = paymentMiddleware({ 'POST /v1/pay': routesFor(env, { quotes, publicUrl: env.PUBLIC_URL })['POST /v1/pay'] }, resourceServer, { appName: 'Fizzl Buy', testnet: false }, undefined, false);
  const app = createBuyApp({ env, paywall, resourceServer, deps: { safeFetch, sanctions: null, trustIndex: index(state), lure: null, answerCheck: { enabled: false }, filler: { enabled: false }, wallet: null, signer: null, quotes,
    payWallet: { address: '0xBuy', balance: async () => 5_000_000, payFetch: async (url) => { notePayment({ name: 'payment-signature', value: 'signed' }); paid.push(url); return Response.json({ temp_c: 11 }); } },
    usageLog: { middleware: () => (_q, _s, next) => next(), record() {} } } });
  const base = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)); closers.push(s); });
  const url = `${base}/v1/pay?url=${encodeURIComponent(URL_)}`;
  const ask = async () => { const r = await fetch(url, { method: 'POST' }); return { status: r.status, quote: JSON.parse(r.headers.get('x-fizzl-pay-quote')), accepts: un(r.headers.get('payment-required')).accepts, extensions: un(r.headers.get('payment-required')).extensions }; };
  // As contracts/agent-vault/agent.mjs pays: from the vault's address, with a signature of its own form, some 700 bytes long.
  const pay = (accepted, n = 1, extensions) => fetch(url, { method: 'POST', headers: { 'payment-signature': b64({ x402Version: 2, accepted, ...(extensions ? { extensions } : {}), payload: { signature: `0x${'ab'.repeat(700)}`, authorization: { from: VAULT, to: accepted.payTo, value: accepted.amount, validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: `0x${String(n).padStart(64, '0')}` } } }) } });
  return { fac, paid, ask, pay, close: () => closers.forEach((s) => { s.closeAllConnections?.(); s.close(); }) };
}

test('a vault on X Layer buys at a Base seller through Fizzl Pay', async () => {
  const x = await boot({ record: record(9) });
  try {
    const { status, quote, accepts } = await x.ask();
    assert.equal(status, 402);
    const option = accepts.find((a) => a.network === XLAYER);
    assert.deepEqual([option.asset, option.amount, option.payTo, option.extra], [USDT0, '12000', PAY_TO, { name: 'USD₮0', version: '1' }]);
    assert.equal(quote.x_layer, undefined);
    const r = await x.pay(option), out = await r.json();
    assert.equal(r.status, 200, JSON.stringify(out));
    assert.deepEqual([out.answer, x.paid, x.fac.settled, x.fac.verified], [{ temp_c: 11 }, [URL_], 1, [[XLAYER, '12000']]]);
  } finally { x.close(); }
});

test('no payment from X Layer for an endpoint the seller list would not take; the other networks stay', async () => {
  for (const [name, rec] of [['never tested', null], ['six good days', record(6)], ['eight of ten days', record(8, 10)]]) {
    const x = await boot({ record: rec });
    try {
      const { status, quote, accepts } = await x.ask();
      assert.deepEqual([status, accepts.map((a) => a.network)], [402, [BASE]], name);
      assert.match(quote.x_layer, /not for this endpoint/, name);
      // Asked for all the same: nobody is paid.
      const r = await x.pay({ scheme: 'exact', network: XLAYER, asset: USDT0, amount: '12000', payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: 'USD₮0', version: '1' } });
      assert.deepEqual([r.status, x.paid, x.fac.settled], [402, [], 0], name);
    } finally { x.close(); }
  }
});

test('the record is looked at again when it is paid', async () => {
  const state = { record: record(9) }, x = await boot(state);
  try {
    const option = (await x.ask()).accepts.find((a) => a.network === XLAYER);
    state.record = record(3);
    const r = await x.pay(option);
    assert.equal(r.status, 422); assert.match((await r.json()).error, /at least 7 days/);
    assert.deepEqual([x.paid, x.fac.settled], [[], 0]);
  } finally { x.close(); }
});

test('exactly the rule of the list: seven days, 90%, and no payout address that is new or another one each time', async () => {
  const of = async (rec, more = {}) => (await quoteFor({ url: URL_, method: 'GET' }, { safeFetch, capUsd: 1, trustIndex: index({ record: rec }), ...more })).proven ?? false;
  assert.deepEqual([await of(record(7)), await of(record(6)), await of(record(9, 10)), await of(record(17, 19))], [true, false, true, false]);
  // Moved since the scan: the preflight itself says no "go".
  const moved = record(9, 9, { payto: { a: { [BASE]: 'aaaaaaaaaa' } } });
  await assert.rejects(of(moved), (e) => e.status === 422 && /payto_changed/.test(e.message));
  // Never seen on Base, seen there only since this week, or no address kept at all: a "go", but the list would start such an address at zero.
  const other = { 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'bbbbbbbbbb' }, at = (payto) => of(record(20, 20, { payto }));
  assert.deepEqual([await at({ a: other, s: '2026-10-01' }), await at(undefined), await at({ a: { ...other, ...PT.a }, s: '2026-10-01', f: { [BASE]: day(5) } }), await at({ ...PT, s: day(3) })], [false, false, false, false]);
  assert.deepEqual([await at({ a: { ...other, ...PT.a }, s: '2026-10-01', f: { [BASE]: day(6) } }), await at({ ...PT, s: day(6) })], [true, true], 'six days ago is the seventh day');
  // Taken off the list by hand: not through here either.
  const BLOCKED = require('../lib/seller-list-blocked.json');
  BLOCKED[SELLER] = 'its key was stolen'; try { assert.equal(await at(PT), false); } finally { delete BLOCKED[SELLER]; }
  // Another address on every request: a "go", but nobody the list could name.
  let n = 0;
  const perRequest = async (url) => { const r = await safeFetch(url), c = await r.json(); c.accepts[0].payTo = `0x${String(++n).padStart(40, '4')}`; return new Response(JSON.stringify(c), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(c) } }); };
  const q = await quoteFor({ url: URL_, method: 'GET' }, { safeFetch: perRequest, capUsd: 1, trustIndex: index({ record: moved }) });
  assert.equal(q.proven, undefined);
});

test('the check itself points an agent on X Layer here, for a proven endpoint only', async () => {
  const { preflight } = require('../lib/preflight');
  const of = async (rec) => (await preflight(URL_, { safeFetch, network: XLAYER, trustIndex: index({ record: rec }) })).pay_via?.network ?? null;
  assert.deepEqual([await of(record(9)), await of(record(6)), await of(record(9, 9, { payto: undefined }))], [XLAYER, null, null]);
});

test('an answer that got lost: the same payment with its id gets it back, and nobody is paid twice', async () => {
  const x = await boot({ record: record(9) });
  try {
    const { accepts, extensions } = await x.ask(), option = accepts.find((a) => a.network === XLAYER), id = extensions['payment-identifier'];
    const mine = { 'payment-identifier': { ...id, info: { ...id.info, id: 'vault_0123456789abcdef' } } };
    const one = await x.pay(option, 1, mine), two = await x.pay(option, 1, mine);
    assert.deepEqual([one.status, two.status, (await two.json()).answer, x.paid.length, x.fac.settled], [200, 200, { temp_c: 11 }, 1, 1]);
  } finally { x.close(); }
});

test('paid on another network nothing changes: such an endpoint is still paid', async () => {
  const deps = { safeFetch, capUsd: 1, trustIndex: index({ record: null }), balance: async () => 5_000_000, budget: createBudget({ dailyUsd: 1 }), payFetch: async () => { notePayment({ name: 'payment-signature', value: 'signed' }); return Response.json({ ok: true }); } };
  const q = await quoteFor({ url: URL_, method: 'GET' }, deps);
  assert.equal((await payUrl(q, { network: 'eip155:137' }, deps)).delivered, true);
  await assert.rejects(payUrl(q, { network: XLAYER }, deps), (e) => e.status === 422 && e.spent === 0);
});
