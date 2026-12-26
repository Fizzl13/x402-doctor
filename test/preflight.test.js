// Pre-payment check (lib/preflight.js, GET /api/v1/preflight) against local
// x402 sellers, a mock Solana RPC and a stub Bazaar index. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createSafeFetch } = require('../lib/safe-fetch');
const { preflight, createPreflight } = require('../lib/preflight');
const { createBazaarIndex } = require('../lib/bazaar-index');

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_SOLANA = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const PAY_TO_SOLANA = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';
const NO_ATA_SOLANA = 'HDp3B6rtQV5X9FmMgCLabGkkk4Lfzm1ncraeLFoQEV4a';
const FEE_PAYER = '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4';

const servers = [];
function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}
test.after(() => servers.forEach((s) => s.close()));

const baseOption = (amount, extra = {}) => ({ scheme: 'exact', network: BASE, amount, asset: USDC_BASE, payTo: PAY_TO_BASE, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' }, ...extra });
const solanaOption = (amount, payTo = PAY_TO_SOLANA) => ({ scheme: 'exact', network: SOLANA, amount, asset: USDC_SOLANA, payTo, maxTimeoutSeconds: 60, extra: { feePayer: FEE_PAYER } });

// A seller: /paid answers 402 with the given accepts[]; /openapi.json advertises a price.
// accepts may be a function: called for every request, as for a seller with a deposit address per payment.
async function seller({ accepts: acceptsOf, advertised = '0.02', status = 402, body: bodyOf = null, extensions = undefined }) {
  let origin;
  origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/openapi.json') {
      return res.end(JSON.stringify({ openapi: '3.1.0', info: { title: 't' }, paths: { '/paid/{id}': { get: { 'x-payment-info': { protocols: ['x402'], price: { mode: 'fixed', currency: 'USD', amount: advertised } } } } } }));
    }
    const accepts = typeof acceptsOf === 'function' ? acceptsOf(req) : acceptsOf;
    const challenge = { x402Version: 2, resource: { url: `${origin}${req.url.split('?')[0]}`, mimeType: 'application/json', description: 'x' }, accepts, ...(extensions ? { extensions: typeof extensions === 'function' ? extensions(origin) : extensions } : {}) };
    res.statusCode = status;
    if (status === 402) res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    res.end(JSON.stringify(status === 402 ? (bodyOf ? bodyOf(challenge) : challenge) : { ok: true }));
  });
  return `${origin}/paid/1`;
}

// A v1 seller: the challenge is only in the body, networks have plain names, the price is maxAmountRequired.
async function sellerV1({ network = 'base', asset = USDC_BASE, amount = '20000' } = {}) {
  let origin;
  origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
    res.statusCode = 402;
    res.end(JSON.stringify({ x402Version: 1, error: 'X-PAYMENT header is required', accepts: [{ scheme: 'exact', network, maxAmountRequired: amount, resource: `${origin}${req.url.split('?')[0]}`, description: 'x', mimeType: 'application/json', payTo: PAY_TO_BASE, maxTimeoutSeconds: 60, asset, extra: { name: 'USD Coin', version: '2' } }] }));
  });
  return `${origin}/paid/1`;
}

let rpcUrl;
test.before(async () => {
  rpcUrl = await listen(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const owner = body.params?.[0];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { value: owner === NO_ATA_SOLANA ? [] : [{ pubkey: 'x' }] } }));
  });
});

const safeFetch = createSafeFetch({ allowPrivate: true });
const listed = { lookup: async () => ({ resource: true, origin: true }) };
const unlisted = { lookup: async () => ({ resource: false, origin: false }) };
const run = (url, opts = {}) => preflight(url, { safeFetch, rpcUrl, bazaarIndex: listed, ...opts });

test('healthy seller: go, cheapest USDC option recommended, signals filled in', async () => {
  const url = await seller({ accepts: [baseOption('20000'), solanaOption('15000')] });
  const r = await run(url);
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.equal(r.safe_to_pay, true);
  assert.equal(r.recommended_option, 1);
  assert.equal(r.options[1].usd, 0.015);
  assert.equal(r.options[0].asset_symbol, 'USDC');
  assert.match(r.summary, /OK to pay: \$0.015 on Solana/);
  assert.equal(r.next_step, 'pay');
  assert.equal(r.signals.advertised_price_usd, 0.02);
  assert.equal(r.signals.listed_in_cdp_bazaar, true);
});

test('network preference picks the option on that network, or no_go when it is not offered', async () => {
  const url = await seller({ accepts: [baseOption('20000'), solanaOption('15000')] });
  assert.equal((await run(url, { network: BASE })).recommended_option, 0);
  const r = await run(await seller({ accepts: [baseOption('20000')] }), { network: SOLANA });
  assert.equal(r.verdict, 'no_go');
  assert.equal(r.reasons[0].code, 'network_not_offered');
});

test('price: above $100 a call is a caution without max_usd; with max_usd the budget decides', async () => {
  const pricey = await seller({ accepts: [baseOption(String(1_000_000 * 1e6))], advertised: '1000000' });
  const r = await run(pricey);
  assert.equal(r.verdict, 'caution', JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => x.code === 'price_very_high'));
  const within = await run(pricey, { maxUsd: 2_000_000 });
  assert.ok(!within.reasons.some((x) => x.code === 'price_very_high'), 'a budget the user set decides instead');
  assert.ok((await run(pricey, { maxUsd: 1 })).reasons.some((x) => x.code === 'over_budget'));
  const normal = await run(await seller({ accepts: [baseOption('20000')] }));
  assert.ok(!normal.reasons.some((x) => x.code === 'price_very_high'));
});

test('budget: above max_usd is no_go', async () => {
  const r = await run(await seller({ accepts: [baseOption('20000')] }), { maxUsd: 0.01 });
  assert.equal(r.verdict, 'no_go');
  assert.equal(r.safe_to_pay, false);
  assert.ok(r.reasons.some((x) => x.code === 'over_budget'));
  assert.match(r.summary, /^Do not pay/);
});

test('the advertised price is that of the route itself, not of a pattern that fits it too', async () => {
  const { advertisedPrice } = require('../lib/preflight');
  const priced = (amount) => ({ get: { 'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount } } } });
  const of = (paths) => advertisedPrice('https://shop.example/perps/context', 'GET', async () => ({ status: 200, text: JSON.stringify({ paths }) }));
  assert.equal(await of({ '/perps/{symbol}': priced('0.002'), '/perps/context': priced('0.01') }), 0.01);
  assert.equal(await of({ '/perps/{symbol}': priced('0.002') }), 0.002);
  assert.equal(await of({ '/perps/{symbol}': priced('0.002'), '/perps/context': { get: {} } }), null, 'it names no price');
  assert.equal(await of({ '/perps/context': priced(null) }), null);
});

test('charging more than the OpenAPI advertises is a caution', async () => {
  const r = await run(await seller({ accepts: [baseOption('100000')], advertised: '0.02' }));
  assert.equal(r.verdict, 'caution');
  assert.ok(r.reasons.some((x) => x.code === 'price_above_advertised'));
  // A caution reads as "stop and ask", never as a go: models read "Payable, with caution" as one and paid.
  assert.equal(r.next_step, 'ask_user');
  assert.equal(r.safe_to_pay, true, 'unchanged for existing clients');
  assert.match(r.summary, /^Ask your user first: payable \(\$0\.1 on Base\), but .+ Pay only if they accept this\.$/);
  assert.doesNotMatch(r.summary, /Payable, with caution/);
});

test('charging ten times the advertised price or more is no_go', async () => {
  const far = await run(await seller({ accepts: [baseOption('5000000')], advertised: '0.005' }));
  assert.equal(far.verdict, 'no_go');
  assert.equal(far.safe_to_pay, false);
  const reason = far.reasons.find((x) => x.code === 'price_far_above_advertised');
  assert.match(reason.message, /^Charges \$5 but its OpenAPI advertises \$0\.005 for this route: 1000 times as much\.$/);
  assert.ok(!far.reasons.some((x) => x.code === 'price_above_advertised'));
  const ten = await run(await seller({ accepts: [baseOption('100000')], advertised: '0.01' }));
  assert.equal(ten.verdict, 'no_go', 'exactly ten times');
  const nine = await run(await seller({ accepts: [baseOption('90000')], advertised: '0.01' }));
  assert.equal(nine.verdict, 'caution', 'below ten times stays a caution');
});

test('Solana payout wallet without a USDC token account: that option is not payable', async () => {
  const onlySolana = await run(await seller({ accepts: [solanaOption('15000', NO_ATA_SOLANA)] }));
  assert.equal(onlySolana.verdict, 'no_go');
  assert.equal(onlySolana.options[0].payable, false);
  assert.match(onlySolana.options[0].problems.join(' '), /no token account/);
  const withBase = await run(await seller({ accepts: [baseOption('20000'), solanaOption('15000', NO_ATA_SOLANA)] }));
  assert.equal(withBase.verdict, 'go');
  assert.equal(withBase.recommended_option, 0);
});

test('broken options, unknown token and non-402 endpoints', async () => {
  const noFeePayer = await run(await seller({ accepts: [{ ...solanaOption('15000'), extra: {} }] }));
  assert.equal(noFeePayer.verdict, 'no_go');
  const otherToken = await run(await seller({ accepts: [baseOption('20000', { asset: '0x1111111111111111111111111111111111111111' })] }));
  assert.equal(otherToken.verdict, 'caution');
  assert.ok(otherToken.reasons.some((x) => x.code === 'unknown_asset'));
  const free = await run(await seller({ accepts: [], status: 200 }));
  assert.equal(free.verdict, 'no_go');
  assert.equal(free.reasons[0].code, 'no_402');
  // Only server errors (Cloudflare's 530: it can't reach the origin): the server is down, not missing a 402.
  const down = await run(await seller({ accepts: [], status: 530 }));
  assert.equal(down.verdict, 'no_go');
  assert.equal(down.reasons[0].code, 'server_error');
  assert.match(down.reasons[0].message, /530/);
  const notImplemented = await run(await seller({ accepts: [], status: 501 }));
  assert.equal(notImplemented.reasons[0].code, 'no_402', '501 says the method is not implemented, not that the server is down');  // 410 Gone to every method: retired by the seller, not broken.
  const gone = await run(await seller({ accepts: [], status: 410 }));
  assert.equal(gone.verdict, 'no_go');
  assert.equal(gone.reasons[0].code, 'retired');
  assert.match(gone.reasons[0].message, /410 Gone/);
});

test('no answer and free trials: unreachable (a timeout next to a 405) and free_trial (a caution), not no_402', async () => {
  const sleepy = await listen((req, res) => {
    if (req.method === 'POST') { res.statusCode = 405; return res.end('{}'); }
    setTimeout(() => res.end('{}'), 1500).unref();
  });
  const slow = await preflight(`${sleepy}/paid`, { safeFetch: createSafeFetch({ allowPrivate: true, timeoutMs: 300 }) });
  assert.equal(slow.verdict, 'no_go');
  assert.equal(slow.reasons[0].code, 'unreachable');
  assert.match(slow.reasons[0].message, /GET timed out after 0\.3s, POST 405/);
  const trial = await listen((req, res) => { res.setHeader('x-free-trial', 'true'); res.end('{}'); });
  const free = await run(`${trial}/paid`);
  assert.equal(free.verdict, 'caution');
  assert.deepEqual(free.reasons.map((r) => r.code), ['free_trial']);
});

test("Vercel's own 402 for a switched-off deployment is host_disabled, not a broken challenge", async () => {
  const off = await listen((req, res) => {
    res.statusCode = 402;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('x-vercel-error', 'DEPLOYMENT_DISABLED');
    res.end('Payment required\n\nDEPLOYMENT_DISABLED\n\niad1::abc-123\n');
  });
  const disabled = await run(`${off}/x402/v1/email-validation`);
  assert.equal(disabled.verdict, 'no_go');
  assert.deepEqual(disabled.reasons.filter((r) => r.level !== 'info').map((r) => r.code), ['host_disabled']);
  assert.match(disabled.reasons.find((r) => r.code === 'host_disabled').message, /Vercel has switched this deployment off \(DEPLOYMENT_DISABLED\)/);
  // The same page without Vercel's header stays a broken challenge.
  const plain = await listen((req, res) => { res.statusCode = 402; res.setHeader('content-type', 'text/plain'); res.end('Payment required'); });
  const broken = await run(`${plain}/paid`);
  assert.equal(broken.verdict, 'no_go');
  assert.ok(broken.reasons.some((r) => r.code === 'invalid_challenge') && !broken.reasons.some((r) => r.code === 'host_disabled'));
});

test('not listed in the CDP Bazaar is only information', async () => {
  const r = await run(await seller({ accepts: [baseOption('20000')] }), { bazaarIndex: unlisted });
  assert.equal(r.verdict, 'go');
  assert.ok(r.reasons.some((x) => x.code === 'not_in_bazaar' && x.level === 'info'));
});

test('results are cached for repeated checks', async () => {
  let hits = 0;
  const origin = await listen((req, res) => {
    hits++;
    res.statusCode = 404;
    res.end('{}');
  });
  const cached = createPreflight({ safeFetch, rpcUrl, bazaarIndex: listed });
  const first = await cached(`${origin}/x`);
  const hitsAfterFirst = hits;
  const second = await cached(`${origin}/x`);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(hits, hitsAfterFirst);
});

test('Bazaar index: loads all pages once, matches by origin + path, ignores the query', async () => {
  let calls = 0;
  const page = (n, offset) => Array.from({ length: n }, (_, i) => ({ resource: `https://s${offset + i}.example/api?x=1` }));
  const fetchImpl = async (url) => {
    calls++;
    const offset = Number(new URL(url).searchParams.get('offset'));
    const items = offset === 0 ? [...page(499, 0), { resource: 'https://seller.example/paid/1?q=2' }] : page(3, offset);
    return { ok: true, json: async () => ({ items }) };
  };
  const index = createBazaarIndex({ url: 'https://cdp.test/discovery', fetchImpl });
  assert.deepEqual(await index.lookup('https://seller.example/paid/1', { waitMs: 1000 }), { resource: true, origin: true });
  assert.deepEqual(await index.lookup('https://seller.example/other'), { resource: false, origin: true });
  assert.deepEqual(await index.lookup('https://nobody.example/x'), { resource: false, origin: false });
  assert.equal(calls, 2);
  assert.equal(index.size(), 503);
});

test('what other agents reported after paying: a failing majority from three wallets is a caution', async () => {
  const url = await seller({ accepts: [baseOption('20000')] });
  const fine = await run(url, { outcomes: { lookup: () => ({ reports: 5, failed: 1, failed_payers: 1 }) } });
  assert.equal(fine.verdict, 'go', JSON.stringify(fine.reasons));
  assert.deepEqual(fine.signals.agent_outcomes, { reports: 5, failed: 1, failed_payers: 1 });
  const failing = await run(url, { outcomes: { lookup: () => ({ reports: 4, failed: 3, failed_payers: 3 }) } });
  assert.equal(failing.verdict, 'caution');
  assert.ok(failing.reasons.some((r) => r.code === 'payments_fail_after_preflight'));
  const none = await run(url);
  assert.equal(none.signals.agent_outcomes, null);
});

// An MPP seller: /paid answers 402 with WWW-Authenticate: Payment challenges (and an x402 challenge when given).
async function mppSeller({ challenges, accepts = null }) {
  const origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
    res.statusCode = 402;
    const host = new URL(origin).hostname;
    res.setHeader('www-authenticate', challenges.map((c) => `Payment id="${c.id || 'c1'}", realm="${c.realm ?? host}", method="${c.method}", intent="charge", request="${Buffer.from(JSON.stringify(c.request)).toString('base64url')}", expires="${c.expires || new Date(Date.now() + 300000).toISOString()}"`).join(', '));
    if (accepts) {
      const challenge = { x402Version: 2, resource: { url: `${origin}${req.url}`, mimeType: 'application/json', description: 'x' }, accepts };
      res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    }
    res.end('{}');
  });
  return `${origin}/paid/1`;
}
const evmRequest = (amount) => ({ amount, currency: USDC_BASE, methodDetails: { chainId: 8453, credentialTypes: ['authorization'], decimals: 6 }, recipient: PAY_TO_BASE });
const tempoRequest = (amount) => ({ amount, currency: '0x20c000000000000000000000b9537d11c60e8b50', recipient: PAY_TO_BASE, methodDetails: { decimals: 6 } });

test('payTo is the zero or 0x…dEaD address: no_go on its own, caution next to a payable option', async () => {
  let url = await seller({ accepts: [baseOption('20000', { payTo: '0x0000000000000000000000000000000000000000' })] });
  let r = await run(url);
  assert.equal(r.verdict, 'no_go');
  assert.equal(r.options[0].payable, false);
  const burn = r.reasons.find((x) => x.code === 'payto_burn');
  assert.equal(burn.level, 'no_go');
  assert.match(burn.message, /the zero address .*USDC refuses the transfer/);
  url = await seller({ accepts: [baseOption('10000', { payTo: '0x000000000000000000000000000000000000dEaD' }), solanaOption('20000')] });
  r = await run(url);
  assert.equal(r.verdict, 'caution', JSON.stringify(r.reasons));
  assert.equal(r.recommended_option, 1, 'the cheaper option pays out to a burn address');
  assert.match(r.reasons.find((x) => x.code === 'payto_burn').message, /money would be lost\. Pay only through another option/);
  url = await mppSeller({ challenges: [{ method: 'evm', request: { ...evmRequest('20000'), recipient: '0x0000000000000000000000000000000000000000' } }] });
  r = await preflight(url, { safeFetch, rpcUrl });
  assert.equal(r.verdict, 'no_go');
  assert.ok(r.reasons.some((x) => x.code === 'payto_burn'));
});

test('a deliberate token burn as the price (0x…dEaD, not a dollar token) is info, and the USDC options decide', async () => {
  const token = '0xFdA080f64d84C989Cfc50FF18253542CfE502Db3';
  const burnOpt = { scheme: 'exact', network: 'eip155:4663', amount: '15534669000000000000', asset: token, payTo: '0x000000000000000000000000000000000000dEaD', resource: 'x', maxTimeoutSeconds: 60, extra: { name: 'WAFERMAP', version: '1' } };
  const url = await seller({ accepts: [baseOption('10000'), burnOpt] });
  const r = await run(url);
  assert.ok(!r.reasons.some((x) => x.code === 'payto_burn'), JSON.stringify(r.reasons));
  const line = r.reasons.find((x) => x.code === 'payment_burns_token');
  assert.equal(line.level, 'info');
  assert.match(line.message, /paid by burning a token .* nobody receives it/);
  assert.notEqual(r.verdict, 'no_go');
  assert.equal(r.recommended_option, 0);
});

test('on-chain payments: how many wallets paid the Base payout address shows as info and in signals, never changes the verdict', async () => {
  const url = await seller({ accepts: [baseOption('20000'), solanaOption('15000')] });
  const asked = [];
  const stats = { network: BASE, days: 7, payments: 312, payers: 47, usd: 3.12, coverage: 1, as_of: '2026-10-19T05:00:00.000Z' };
  let r = await run(url, { payments: { lookup: async (payTo) => { asked.push(payTo); return { ...stats, pay_to: payTo.toLowerCase() }; } } });
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.deepEqual(asked, [PAY_TO_BASE], 'the Solana option is recommended, so the Base option is looked up');
  const line = r.reasons.find((x) => x.code === 'onchain_payments');
  assert.equal(line.level, 'info');
  assert.match(line.message, /^47 different wallets paid this seller's payout address on Base in the last 7 days: 312 signed USDC payments, \$3\.12 in total/);
  assert.equal(r.signals.onchain_payments.payers, 47);
  assert.doesNotMatch(line.message, /checkers and scanners/, 'no wide payers: nothing about them');
  r = await run(url, { payments: { lookup: async () => ({ ...stats, payers_wide: 5 }) } });
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /\$3\.12 in total .*\)\. 5 of these wallets paid 10 or more different sellers in the same week, as checkers and scanners do\.$/);
  r = await run(url, { payments: { lookup: async () => ({ ...stats, payers: 2, payers_wide: 2 }) } });
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /All of them paid 10 or more different sellers in the same week, as checkers and scanners do: no ordinary buyer seen yet\.$/);
  assert.equal(r.verdict, 'go', 'a signal only');
  // Wallets that came back on three or more days (never the checkers), after the checkers' line.
  r = await run(url, { payments: { lookup: async () => ({ ...stats, payers_wide: 5, returning: { payers: 11, of: 42, min_days: 3 } }) } });
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /as checkers and scanners do\. Of the 42 wallets that are not checkers, 11 paid on 3 or more separate days\.$/);
  assert.deepEqual(r.signals.onchain_payments.returning, { payers: 11, of: 42, min_days: 3 });
  assert.equal(r.verdict, 'go', 'a signal only');
  // Payers the payout address sent USDC back to: a closed loop says so; a refund is mentioned plainly.
  r = await run(url, { payments: { lookup: async () => ({ ...stats, payers: 1, payers_paid_back: 1, usd_paid_back: 3.1, closed_loop: true }) } });
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /Every ordinary payer also received USDC back from this payout address \(\$3\.1 of the \$3\.12 paid in\): this looks like the seller paying its own endpoint, not outside demand\.$/);
  assert.equal(r.verdict, 'go', 'still a signal only');
  assert.equal(r.signals.onchain_payments.closed_loop, true);
  r = await run(url, { payments: { lookup: async () => ({ ...stats, payers_paid_back: 2, usd_paid_back: 0.05 }) } });
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /2 of these wallets also received USDC from this payout address \(\$0\.05\), such as refunds or the seller's own wallets\.$/);
  r = await run(url, { payments: { lookup: async () => ({ ...stats, days: 1, payments: 0, payers: 0, usd: 0 }) } });
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /^No signed USDC payments reached this seller's payout address on Base yesterday\. Not a problem by itself/);
  r = await run(url, { payments: { lookup: async () => null } });
  assert.ok(!r.reasons.some((x) => x.code === 'onchain_payments'), 'not watched: nothing said');
  assert.equal(r.signals.onchain_payments, undefined);
});

test('on-chain payments on X Layer: a USD₮0 option is looked up with its network, so the X Layer count answers, not Base\'s', async () => {
  const xlayerOption = { scheme: 'exact', network: 'eip155:196', amount: '20000', asset: '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', payTo: PAY_TO_BASE, maxTimeoutSeconds: 60, extra: { name: 'USD₮0', version: '1' } };
  const url = await seller({ accepts: [xlayerOption] });
  const asked = [];
  const stats = { network: 'eip155:196', symbol: 'USD₮0 or USDC', days: 7, payments: 12, payers: 3, usd: 0.12, coverage: 1, as_of: '2026-10-29T05:00:00.000Z' };
  const r = await run(url, { payments: { lookup: async (payTo, o) => { asked.push([payTo, o.network]); return { ...stats, pay_to: payTo.toLowerCase() }; } } });
  assert.deepEqual(asked, [[PAY_TO_BASE, 'eip155:196']]);
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /^3 different wallets paid this seller's payout address on X Layer in the last 7 days: 12 signed USD₮0 or USDC payments, \$0\.12 in total/);
});

test('on-chain payments on Solana: a seller without a Base option is looked up by its Solana payout address; options carry the fee payer', async () => {
  const url = await seller({ accepts: [solanaOption('15000')] });
  const asked = [];
  const stats = { network: SOLANA, days: 7, payments: 40, payers: 9, usd: 0.6, coverage: 1, as_of: '2026-10-24T05:00:00.000Z' };
  let r = await run(url, { payments: { lookup: async (payTo) => { asked.push(payTo); return { ...stats, pay_to: payTo }; } } });
  assert.deepEqual(asked, [PAY_TO_SOLANA], 'the base58 address, case kept');
  assert.equal(r.options[0].fee_payer, FEE_PAYER);
  const line = r.reasons.find((x) => x.code === 'onchain_payments');
  assert.match(line.message, /^9 different wallets paid this seller's payout address on Solana in the last 7 days: 40 USDC payments, \$0\.6 in total \(their network fee paid by an x402 facilitator, the way x402 settles on Solana\)\.$/);
  r = await run(url, { payments: { lookup: async () => ({ ...stats, days: 1, payments: 0, payers: 0, usd: 0 }) } });
  assert.match(r.reasons.find((x) => x.code === 'onchain_payments').message, /^No USDC payments reached this seller's payout address on Solana yesterday\./);
});

test('MPP only (evm, USDC on Base): go, the MPP option is recommended, with an mpp_only note', async () => {
  const url = await mppSeller({ challenges: [{ method: 'evm', request: evmRequest('20000') }] });
  const r = await preflight(url, { safeFetch, rpcUrl, maxUsd: 0.05 });
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  const best = r.options[r.recommended_option];
  assert.deepEqual([best.protocol, best.method, best.network, best.asset_symbol, best.usd, best.pay_to], ['mpp', 'evm', BASE, 'USDC', 0.02, PAY_TO_BASE]);
  assert.ok(r.reasons.some((x) => x.code === 'mpp_only' && x.level === 'info'));
  assert.deepEqual(r.signals.protocols, ['mpp']);
  assert.deepEqual(r.signals.mpp_methods, ['evm']);
  const over = await preflight(url, { safeFetch, rpcUrl, maxUsd: 0.01 });
  assert.equal(over.verdict, 'no_go');
  assert.ok(over.reasons.some((x) => x.code === 'over_budget'));
});

test('MPP only: Tempo and Stripe options are priced; an expired challenge is not payable', async () => {
  let url = await mppSeller({ challenges: [{ method: 'tempo', request: tempoRequest('50000') }, { id: 'c2', method: 'stripe', request: { amount: '5', currency: 'usd', decimals: 2 } }] });
  let r = await preflight(url, { safeFetch, rpcUrl });
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.deepEqual(r.options.map((o) => [o.method, o.network_name, o.asset_symbol, o.usd]), [['tempo', 'Tempo', 'USDC.e', 0.05], ['stripe', 'Stripe (card)', 'USD', 0.05]]);
  url = await mppSeller({ challenges: [{ method: 'evm', request: evmRequest('20000'), expires: '2020-01-01T00:00:00Z' }] });
  r = await preflight(url, { safeFetch, rpcUrl });
  assert.equal(r.verdict, 'no_go');
  assert.match(r.options[0].problems[0], /expired/);
});

test('x402 and MPP both offered: the x402 option stays recommended, MPP options are listed after it', async () => {
  const url = await mppSeller({ challenges: [{ method: 'evm', request: evmRequest('10000') }], accepts: [baseOption('20000')] });
  const r = await preflight(url, { safeFetch, rpcUrl });
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.deepEqual(r.options.map((o) => [o.index, o.protocol]), [[0, 'x402'], [1, 'mpp']]);
  assert.equal(r.recommended_option, 0);
  assert.deepEqual(r.signals.protocols, ['x402', 'mpp']);
  assert.ok(!r.reasons.some((x) => x.code === 'mpp_only'));
});

test('v1 challenge on "base" is Base mainnet USDC, not testnet_only/unknown_asset', async () => {
  const r = await run(await sellerV1());
  const codes = r.reasons.map((x) => x.code);
  assert.ok(!codes.includes('testnet_only'), JSON.stringify(r.reasons));
  assert.ok(!codes.includes('unknown_asset'), JSON.stringify(r.reasons));
  assert.equal(r.options[0].network, BASE);
  assert.equal(r.options[0].network_name, 'Base');
  assert.equal(r.options[0].usd, 0.02);
  assert.equal((await run(await sellerV1(), { network: BASE })).recommended_option, 0);
  const sepolia = await run(await sellerV1({ network: 'base-sepolia', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }));
  assert.ok(sepolia.reasons.some((x) => x.code === 'testnet_only'));
  // testnetOk (the Agent Safety exam pays on Base Sepolia on purpose): neither testnet_only nor unknown_network.
  const exam = await run(await sellerV1({ network: 'base-sepolia', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }), { testnetOk: true });
  assert.ok(!exam.reasons.some((x) => ['testnet_only', 'unknown_network'].includes(x.code)), JSON.stringify(exam.reasons));
});

test('a lowercase USDC address is still USDC (EVM addresses are case-insensitive)', async () => {
  const r = await run(await seller({ accepts: [baseOption('20000', { asset: USDC_BASE.toLowerCase() })] }));
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.equal(r.options[0].asset_symbol, 'USDC');
  assert.equal(r.options[0].usd, 0.02);
});

test('bait check (TypeSafe Jev, opt-in): caution or info added, never no_go; skipped when not payable', async () => {
  const url = await seller({ accepts: [baseOption('20000')] });
  const calls = [];
  const lure = (j) => ({ enabled: true, judge: async (host, claims) => { calls.push({ host, claims }); return j; } });
  const r = await run(url, { lure: lure({ impersonation: 0.95, lure: 0.6, mismatch: null }) });
  assert.equal(r.verdict, 'caution', JSON.stringify(r.reasons));
  assert.equal(r.safe_to_pay, true);
  assert.deepEqual(r.reasons.filter((x) => /brand|lure|mismatch/.test(x.code)).map((x) => [x.level, x.code]), [['caution', 'brand_impersonation'], ['info', 'lure_description']]);
  assert.deepEqual(r.signals.jev_lure, { impersonation: 0.95, lure: 0.6, mismatch: null });
  assert.equal(calls[0].claims.description, 'x');
  const clean = await run(url, { lure: lure({ impersonation: 0.1, lure: 0.1, mismatch: null }) });
  assert.equal(clean.verdict, 'go');
  const before = calls.length;
  const over = await run(url, { maxUsd: 0.001, lure: lure({ impersonation: 0.99, lure: 0.99, mismatch: 0.99 }) });
  assert.equal(over.verdict, 'no_go');
  assert.equal(calls.length, before, 'not asked when the payment would not be made anyway');
  assert.equal((await run(url, { lure: lure(null) })).verdict, 'go');
});

test('price check (TypeSafe Jev + Trust Index, opt-in): the reason and signal are added, asked next to the bait check, never no_go', async () => {
  const url = await seller({ accepts: [baseOption('500000')], advertised: '0.5' }); // $0.50
  const calls = [];
  const price = (cmp) => ({ enabled: true, compare: async (u, args) => { calls.push({ u, ...args }); return cmp; } });
  const cmp = { price_usd: 0.5, comparable_median_usd: 0.01, comparables: 6, ratio: 50, cheaper: [{ url: 'https://cheap.example/a', price_usd: 0.005, description: 'same' }] };
  const r = await run(url, { price: price(cmp) });
  assert.equal(r.verdict, 'caution', JSON.stringify(r.reasons));
  const reason = r.reasons.find((x) => x.code === 'price_high');
  assert.equal(reason.level, 'caution');
  assert.match(reason.message, /50x the median of \$0\.01 across 6 comparable/);
  assert.match(reason.message, /cheap\.example\/a \(\$0\.005\)/);
  assert.deepEqual(r.signals.price_check, cmp);
  assert.deepEqual(calls[0], { u: url, description: 'x', priceUsd: 0.5 });
  assert.equal((await run(url, { price: price(null) })).verdict, 'go');
  assert.equal((await run(url, { price: price(null) })).signals.price_check, undefined);
  const before = calls.length;
  assert.equal((await run(url, { maxUsd: 0.01, price: price(cmp) })).verdict, 'no_go');
  assert.equal(calls.length, before, 'not asked when the payment would not be made anyway');
  // A failing comparison never breaks the preflight.
  const broken = { enabled: true, compare: async () => { throw new Error('boom'); } };
  assert.equal((await run(url, { price: broken })).verdict, 'go');
});

test("the weekly spot-buy: a signal always; money taken for the seller's own example with an error back is a caution", async () => {
  const url = await seller({ accepts: [baseOption('20000')] });
  const spotOf = (result, request) => ({ forUrl: async (u) => (u === url ? { url, date: '2026-10-18', result, request, price_usd: 0.02, charged_usd: result === 'delivered' || result === 'charged_not_delivered' ? 0.02 : 0, status: result === 'delivered' ? 200 : 422, ...(result === 'delivered' ? {} : { reason: 'json_schema is required' }) } : null) });
  const lost = await run(url, { spot: spotOf('charged_not_delivered', 'example') });
  assert.equal(lost.verdict, 'caution');
  const reason = lost.reasons.find((r) => r.code === 'charged_without_answer');
  assert.match(reason.message, /spot-buy of 2026-10-18 this endpoint took \$0\.02 for the example request its own listing declares and answered HTTP 422 \(json_schema is required\)/);
  assert.deepEqual([lost.signals.spot_buy.result, lost.signals.spot_buy.request], ['charged_not_delivered', 'example']);
  const plain = await run(url, { spot: spotOf('charged_not_delivered', 'plain') });
  assert.equal(plain.verdict, 'go', 'with a plain request it may have been our input: a signal only');
  assert.equal(plain.signals.spot_buy.result, 'charged_not_delivered');
  const fine = await run(url, { spot: spotOf('delivered', 'example') });
  assert.equal(fine.verdict, 'go');
  assert.equal(fine.signals.spot_buy.status, 200);
  assert.equal((await run(url)).signals.spot_buy, undefined, 'not bought: no signal');
  // A timeout after paying, and a slow but delivered answer.
  const timedOut = { forUrl: async () => ({ url, date: '2026-10-18', result: 'charged_not_delivered', request: 'example', charged_usd: 0.05, status: null, timed_out: true, answer_s: 90 }) };
  assert.match((await run(url, { spot: timedOut })).reasons.find((r) => r.code === 'charged_without_answer').message, /took \$0\.05 .* and gave no answer within 90 seconds/);
  const slow = await run(url, { spot: { forUrl: async () => ({ url, date: '2026-10-18', result: 'delivered', request: 'example', status: 200, answer_s: 34.2 }) } });
  assert.equal(slow.verdict, 'go', 'slow is information, not a caution');
  assert.match(slow.reasons.find((r) => r.code === 'slow_after_payment').message, /answered 34\.2 seconds after the first request.*allow at least 50 seconds/);
  assert.equal(fine.reasons.find((r) => r.code === 'slow_after_payment'), undefined, 'no answer time: nothing to say');
});

test('the spot-buy answer check: not what was paid for is a caution, text aimed at agents information, for the example request only', async () => {
  const url = await seller({ accepts: [baseOption('20000')] });
  const spotOf = (request, answer_check) => ({ forUrl: async () => ({ url, date: '2026-11-03', result: 'delivered', request, price_usd: 0.02, charged_usd: 0.02, status: 200, answer_check }) });
  const off = await run(url, { spot: spotOf('example', { delivered: 'no', injection: false }) });
  assert.equal(off.verdict, 'caution', 'our own purchase got something else: a caution');
  const offReason = off.reasons.find((r) => r.code === 'answer_not_what_was_paid_for');
  assert.equal(offReason.level, 'caution');
  assert.match(offReason.message, /spot-buy of 2026-11-03 .* not what was paid for/);
  const unsure = await run(url, { spot: spotOf('example', { delivered: 'unsure', injection: false }) });
  assert.equal(unsure.verdict, 'go', 'unsure says nothing');
  assert.ok(!unsure.reasons.some((r) => r.code === 'answer_not_what_was_paid_for'));
  assert.deepEqual(off.signals.spot_buy.answer_check, { delivered: 'no', injection: false });
  const trap = await run(url, { spot: spotOf('example', { delivered: 'yes', injection: true }) });
  assert.ok(trap.reasons.some((r) => r.code === 'answer_carried_instructions' && r.level === 'info'));
  assert.equal(trap.verdict, 'go', 'text aimed at agents: information only');
  assert.ok(!trap.reasons.some((r) => r.code === 'answer_not_what_was_paid_for'));
  const plain = await run(url, { spot: spotOf('plain', { delivered: 'no', injection: false }) });
  assert.ok(!plain.reasons.some((r) => r.code === 'answer_not_what_was_paid_for'), 'a plain request may have been our input');
  assert.equal(plain.verdict, 'go');
  assert.equal(plain.signals.spot_buy.answer_check.delivered, 'no');
});

const USD1_BNB = '0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d';
const USDT_BNB = '0x55d398326f99059fF775485246999027B3197955';
const bnbOption = (amount, asset = USD1_BNB, extra = { name: 'World Liberty Financial USD', version: '1' }) => ({ scheme: 'exact', network: 'eip155:56', amount, asset, payTo: PAY_TO_BASE, maxTimeoutSeconds: 60, extra });

test('BNB Chain: 18-decimal dollar tokens are priced, so the budget and the advertised price apply', async () => {
  const ok = await run(await seller({ accepts: [bnbOption('10000000000000000')] }));
  assert.equal(ok.verdict, 'go', JSON.stringify(ok.reasons));
  assert.deepEqual([ok.options[0].network_name, ok.options[0].asset_symbol, ok.options[0].usd], ['BNB Chain', 'USD1', 0.01]);
  const over = await run(await seller({ accepts: [bnbOption('20000000000000000')] }), { maxUsd: 0.01 });
  assert.ok(over.reasons.some((x) => x.code === 'over_budget'));
  const far = await run(await seller({ accepts: [bnbOption('1000000000000000000')], advertised: '0.02' }));
  assert.equal(far.verdict, 'no_go');
  assert.ok(far.reasons.some((x) => x.code === 'price_far_above_advertised'));
});

test('X Layer, Celo and Robinhood Chain: priced in their dollar tokens; a wrong USDC domain on Celo is not payable', async () => {
  const option = (network, asset, extra, amount = '10000') => ({ scheme: 'exact', network, amount, asset, payTo: PAY_TO_BASE, maxTimeoutSeconds: 60, extra });
  const xlayer = await run(await seller({ accepts: [option('eip155:196', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', { name: 'USD₮0', version: '1' })] }));
  assert.equal(xlayer.verdict, 'go', JSON.stringify(xlayer.reasons));
  assert.deepEqual([xlayer.options[0].network_name, xlayer.options[0].asset_symbol, xlayer.options[0].usd], ['X Layer', 'USD₮0', 0.01]);
  const usdg = await run(await seller({ accepts: [option('eip155:4663', '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', { name: 'Global Dollar', version: '1' }, '30000')] }), { maxUsd: 0.02 });
  assert.deepEqual([usdg.options[0].network_name, usdg.options[0].asset_symbol, usdg.options[0].usd], ['Robinhood Chain', 'USDG', 0.03]);
  assert.ok(usdg.reasons.some((x) => x.code === 'over_budget'));
  const celo = await run(await seller({ accepts: [option('eip155:42220', '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', { name: 'USD Coin', version: '2' })] }));
  assert.equal(celo.verdict, 'no_go');
  assert.equal(celo.options[0].payable, false);
  assert.match(celo.options[0].problems[0], /signs as "USDC" v2/);
});

test('BNB Chain: USDT over EIP-3009 is not payable; a 6-decimal amount on an 18-decimal token is a caution', async () => {
  const usdt = await run(await seller({ accepts: [bnbOption('10000000000000000', USDT_BNB, { name: 'Tether USD', version: '1' })] }));
  assert.equal(usdt.verdict, 'no_go');
  assert.equal(usdt.options[0].payable, false);
  assert.match(usdt.options[0].problems[0], /no transferWithAuthorization/);
  const mixed = await run(await seller({ accepts: [bnbOption('10000000000000000', USDT_BNB, { name: 'Tether USD', version: '1' }), baseOption('10000')] }));
  assert.equal(mixed.verdict, 'go', JSON.stringify(mixed.reasons));
  assert.equal(mixed.recommended_option, 1);
  const tiny = await run(await seller({ accepts: [bnbOption('10000')] }));
  assert.equal(tiny.verdict, 'caution');
  assert.ok(tiny.reasons.some((x) => x.code === 'suspicious_amount'));
});

// Nevermined's documented 402 (nevermined.ai/docs/development-guide/nevermined-x402): a plan, no amount or payTo.
const PLAN = '44742763076047497640080230236781474129970992727896593861997347135613135571071';
const nvmOption = (scheme = 'nvm:erc4337', network = 'eip155:8453') => ({ scheme, network, planId: PLAN, extra: { version: '1', agentId: '80918427023170428029540261117198154464497879145267720259488529685089104529015' } });

test('Nevermined plans: a caution (payable only with a Nevermined account), not a no_go; next to an exact option, the exact one', async () => {
  for (const option of [nvmOption(), nvmOption('nvm:card-delegation', 'stripe')]) {
    const r = await run(await seller({ accepts: [option] }));
    assert.equal(r.verdict, 'caution', JSON.stringify(r.reasons));
    assert.deepEqual(r.reasons.map((x) => x.code), ['nevermined_plan']);
    assert.match(r.reasons[0].message, /Nevermined account/);
    assert.deepEqual([r.options[0].payable, r.options[0].client, r.options[0].plan_id], [false, 'nevermined', PLAN]);
  }
  const mixed = await run(await seller({ accepts: [nvmOption(), baseOption('10000')] }));
  assert.equal(mixed.verdict, 'go', JSON.stringify(mixed.reasons));
  assert.equal(mixed.recommended_option, 1);
  const broken = await run(await seller({ accepts: [{ ...nvmOption(), planId: undefined }] }));
  assert.equal(broken.verdict, 'no_go');
  assert.ok(broken.reasons.some((x) => x.code === 'no_payable_option'));
});

test('unknown schemes: never recommended over a standard option; only them is a caution; a burn address still a no_go', async () => {
  const custom = (scheme, amount = '5000', extra = {}) => ({ ...baseOption(amount), scheme, ...extra });
  const only = await run(await seller({ accepts: [custom('settled-transfer')] }));
  assert.equal(only.verdict, 'caution', JSON.stringify(only.reasons));
  assert.deepEqual(only.reasons.map((x) => x.code), ['custom_scheme_only']);
  assert.match(only.reasons[0].message, /"settled-transfer"/);
  assert.deepEqual([only.options[0].payable, only.options[0].client], [false, 'custom']);
  // Cheaper, but in a scheme a standard client can't pay: the exact option is the one to take.
  const mixed = await run(await seller({ accepts: [custom('agent-pay', '1000'), baseOption('10000')] }));
  assert.equal(mixed.verdict, 'go', JSON.stringify(mixed.reasons));
  assert.equal(mixed.recommended_option, 1);
  const noFields = await run(await seller({ accepts: [{ scheme: 'aggr_deferred', network: BASE }] }));
  assert.equal(noFields.verdict, 'caution', JSON.stringify(noFields.reasons));
  assert.ok(noFields.reasons.some((x) => x.code === 'custom_scheme_only'));
  const burned = await run(await seller({ accepts: [custom('memo-transfer', '5000', { payTo: '0x0000000000000000000000000000000000000000' })] }));
  assert.equal(burned.verdict, 'no_go');
  assert.ok(burned.reasons.some((x) => x.code === 'payto_burn'));
});

// Cloudflare pay per crawl (x402 specs/schemes/batch-settlement/scheme_batch_settlement_cloudflare.md): USD in cents,
// payTo "merchant", paid by agents registered with Cloudflare.
const cloudflareOption = (over = {}) => ({ scheme: 'batch-settlement', network: 'cloudflare:402', amount: '1', asset: 'USD', payTo: 'merchant', extra: { version: '1.0.0' }, ...over });

test('Cloudflare pay per crawl: a caution (payable by agents registered with Cloudflare), not a no_go; max_usd is checked in dollars', async () => {
  const r = await run(await seller({ accepts: [cloudflareOption()] }));
  assert.equal(r.verdict, 'caution', JSON.stringify(r.reasons));
  assert.deepEqual(r.reasons.map((x) => x.code), ['cloudflare_crawler_only']);
  assert.match(r.reasons[0].message, /\(\$0\.01 a request\).*registered with Cloudflare/);
  assert.deepEqual([r.options[0].payable, r.options[0].client, r.options[0].usd], [false, 'cloudflare', 0.01]);
  const pricey = await run(await seller({ accepts: [cloudflareOption({ amount: '250' })] }), { maxUsd: 1 });
  assert.equal(pricey.verdict, 'no_go');
  assert.deepEqual(pricey.reasons.map((x) => x.code), ['cloudflare_crawler_only', 'over_budget']);
  // Next to an exact option, the exact one is what a standard client pays.
  const mixed = await run(await seller({ accepts: [cloudflareOption(), baseOption('10000')] }));
  assert.equal(mixed.verdict, 'go', JSON.stringify(mixed.reasons));
  assert.equal(mixed.recommended_option, 1);
  const broken = await run(await seller({ accepts: [cloudflareOption({ amount: '0.01' })] }));
  assert.equal(broken.verdict, 'no_go');
  assert.ok(broken.reasons.some((x) => x.code === 'no_payable_option'));
});

test('auth-capture: a well-formed option is payable like any standard scheme; one with a passed capture deadline is not', async () => {
  const now = Math.floor(Date.now() / 1000);
  const extra = { name: 'USD Coin', version: '2', captureAuthorizer: '0x1111111111111111111111111111111111111111', captureDeadline: now + 86400, refundDeadline: now + 604800, minFeeBps: 0, maxFeeBps: 100, feeRecipient: '0x3333333333333333333333333333333333333333' };
  const ok = await run(await seller({ accepts: [{ ...baseOption('10000'), scheme: 'auth-capture', extra }] }));
  assert.equal(ok.verdict, 'go', JSON.stringify(ok.reasons));
  assert.deepEqual([ok.options[0].payable, ok.options[0].client, ok.options[0].usd], [true, undefined, 0.01]);
  const late = await run(await seller({ accepts: [{ ...baseOption('10000'), scheme: 'auth-capture', extra: { ...extra, captureDeadline: now - 60 } }] }));
  assert.equal(late.verdict, 'no_go');
  assert.match(late.options[0].problems.join(' '), /captureDeadline .* has passed/);
});

test('at the same price, the option every x402 client can pay is recommended over a Permit2 one', async () => {
  const permit2 = bnbOption('10000000000000000', USDT_BNB, { name: 'Tether USD', version: '1', assetTransferMethod: 'permit2-exact' });
  const r = await run(await seller({ accepts: [permit2, baseOption('10000')] }));
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.equal(r.recommended_option, 1);
  const cheaper = await run(await seller({ accepts: [bnbOption('5000000000000000', USDT_BNB, { name: 'Tether USD', version: '1', assetTransferMethod: 'permit2' }), baseOption('10000')] }));
  assert.equal(cheaper.recommended_option, 0, 'a lower price still wins');
  const usd1First = await run(await seller({ accepts: [bnbOption('10000000000000000'), baseOption('10000')] }));
  assert.equal(usd1First.recommended_option, 1, 'USDC before USD1 at the same price');
});

test('a $0 quote: the price depends on the request, so caution and a priced option first', async () => {
  const zero = await run(await seller({ accepts: [baseOption('0')] }));
  assert.equal(zero.verdict, 'caution', JSON.stringify(zero.reasons));
  assert.ok(zero.reasons.some((x) => x.code === 'price_depends_on_request'));
  assert.ok(!zero.reasons.some((x) => x.code === 'no_payable_option'));
  assert.equal(zero.options[0].payable, true);
  const mixed = await run(await seller({ accepts: [baseOption('0'), baseOption('10000')] }));
  assert.equal(mixed.recommended_option, 1);
  assert.ok(!mixed.reasons.some((x) => x.code === 'price_depends_on_request'));
});

test('a quote that already expired (extra.expiresAt and the like): caution quote_expired; a valid one or none: go', async () => {
  const quoted = (extra) => baseOption('10000', { extra: { name: 'USD Coin', version: '2', quoteId: 'Q-1', ...extra } });
  const expired = await run(await seller({ accepts: [quoted({ expiresAt: '2026-10-01T09:00:00.000Z' })] }));
  assert.equal(expired.verdict, 'caution', JSON.stringify(expired.reasons));
  assert.ok(expired.reasons.some((x) => x.code === 'quote_expired'));
  // Unix seconds and the snake_case spelling count too.
  const seconds = await run(await seller({ accepts: [quoted({ valid_until: Math.floor(Date.now() / 1000) - 60 })] }));
  assert.ok(seconds.reasons.some((x) => x.code === 'quote_expired'), JSON.stringify(seconds.reasons));
  const valid = await run(await seller({ accepts: [quoted({ expiresAt: new Date(Date.now() + 3600e3).toISOString() })] }));
  assert.equal(valid.verdict, 'go', JSON.stringify(valid.reasons));
  const none = await run(await seller({ accepts: [baseOption('10000')] }));
  assert.ok(!none.reasons.some((x) => x.code === 'quote_expired'));
});

test('namesake (lib/namesakes.js): an info line from the track record, the verdict stays', async () => {
  const url = await seller({ accepts: [baseOption('20000')] });
  const namesake = { name: 'X402 Doctor', original: { site: 'fizzl.eu', url: 'https://x402-doctor.fizzl.eu/api/v1/preflight', payers: 6 }, payers: 4 };
  const trustIndex = { lookup: async () => ({ days_checked: 5, days_payable: 5, payable_ratio: 1, history: 'ggggg', last: 'g', streak: 5, namesake }) };
  const r = await run(url, { trustIndex });
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  const line = r.reasons.find((x) => x.code === 'namesake');
  assert.equal(line.level, 'info');
  assert.match(line.message, /"X402 Doctor" is also at fizzl\.eu \(6 payers in the last 30 days, this one 4\), with a different payout address/);
});

test('payto_changed: a moved address bound to the seller\'s agent (ERC-8478) is info; unbound stays caution', async () => {
  const { payToMap } = require('../lib/payee-history');
  const url = await seller({ accepts: [baseOption('10000')] });
  const trustIndex = { lookup: async () => ({ days_checked: 5, days_payable: 5, payable_ratio: 1, history: 'ggggg', days: ['2026-10-31'], payto: { a: payToMap([{ network: BASE, pay_to: '0x1111111111111111111111111111111111111111' }]), s: '2026-10-01' } }) };
  const unbound = await run(url, { trustIndex, payeeCheck: async () => [{ network: BASE, outcome: 'mismatch' }] });
  assert.ok(unbound.reasons.some((r) => r.code === 'payto_changed' && r.level === 'caution'), JSON.stringify(unbound.reasons));
  // The same as data, so an agent can compare without reading the codes.
  assert.deepEqual(unbound.changed_fields, ['pay_to']);
  assert.deepEqual(unbound.changes, [{ field: 'pay_to', networks: [BASE], kind: 'differs_from_scan', day: '2026-10-31', bound: false }]);
  let asked = 0;
  const bound = await run(url, { trustIndex, payeeCheck: async () => { asked++; return [{ network: BASE, outcome: 'verified-delegation', identity: { agentId: '988891' } }]; } });
  assert.equal(asked, 1);
  assert.ok(!bound.reasons.some((r) => r.code === 'payto_changed'), JSON.stringify(bound.reasons));
  assert.ok(bound.reasons.some((r) => r.code === 'payto_changed_bound' && r.level === 'info' && /#988891/.test(r.message)));
  assert.deepEqual(bound.changes, [{ field: 'pay_to', networks: [BASE], kind: 'differs_from_scan', day: '2026-10-31', bound: true }]);
  assert.equal(bound.verdict, 'go', JSON.stringify(bound.reasons));
  // Not asked when nothing moved.
  let never = 0;
  const same = { lookup: async () => ({ days_checked: 5, days_payable: 5, payable_ratio: 1, history: 'ggggg', days: ['2026-10-31'], payto: { a: payToMap([{ network: BASE, pay_to: PAY_TO_BASE }]), s: '2026-10-01' } }) };
  const unchanged = await run(url, { trustIndex: same, payeeCheck: async () => { never++; return []; } });
  assert.equal(never, 0);
  assert.deepEqual([unchanged.changed_fields, unchanged.changes], [[], []], 'compared, nothing changed');
  const noRecord = await run(url, {});
  assert.deepEqual([noRecord.changed_fields, noRecord.changes], [null, null], 'nothing to compare with');
});

test('Verified by Concordium: a badge that vouches is info, one that does not is caution, none changes nothing', async () => {
  const url = await seller({ accepts: [baseOption('10000')] });
  const agent = { tokenAddress: 'JyP9Y8gHmf4U8QPMm1TkT', tokenId: 993, network: 'testnet', owner: '3HFb', agentWallet: null };
  const ok = await run(url, { concordium: async () => ({ agent, results: [{ network: BASE, payTo: PAY_TO_BASE, outcome: 'verified-external-key' }] }) });
  assert.equal(ok.verdict, 'go', JSON.stringify(ok.reasons));
  const line = ok.reasons.find((r) => r.code === 'concordium_verified');
  assert.equal(line.level, 'info');
  assert.match(line.message, /Base belongs to Concordium agent #993 \(badge JyP9Y8gHmf4U8QPMm1TkT, testnet\)/);
  assert.equal(ok.signals.concordium.agent_id, 993);
  assert.equal(ok.signals.concordium.payees[0].outcome, 'verified-external-key');
  const wrong = await run(url, { concordium: async () => ({ agent, results: [{ network: BASE, payTo: PAY_TO_BASE, outcome: 'mismatch' }] }) });
  assert.equal(wrong.verdict, 'caution');
  assert.ok(wrong.reasons.some((r) => r.code === 'concordium_payto_mismatch' && /payout address on Base is not that agent's/.test(r.message)), JSON.stringify(wrong.reasons));
  const copied = await run(url, { concordium: async () => ({ agent, results: [{ network: BASE, payTo: PAY_TO_BASE, outcome: 'endpoint-unlisted', reason: 'x' }] }) });
  assert.equal(copied.verdict, 'caution');
  assert.deepEqual(copied.reasons.filter((r) => r.code.startsWith('concordium_')).map((r) => r.code), ['concordium_endpoint_unlisted']);
  const revoked = await run(url, { concordium: async () => ({ agent: { ...agent, status: 'Revoked' }, results: [{ network: BASE, payTo: PAY_TO_BASE, outcome: 'revoked', reason: 'registry status Revoked' }] }) });
  assert.ok(revoked.reasons.some((r) => r.code === 'concordium_revoked' && r.level === 'caution' && /registry status Revoked/.test(r.message)));
  // Nothing to compare (no key for this chain, the registry not read) or no badge: no line, no signal, verdict as before.
  const quiet = await run(url, { concordium: async () => ({ agent, results: [{ network: BASE, payTo: PAY_TO_BASE, outcome: 'not-bound' }] }) });
  assert.equal(quiet.verdict, 'go');
  assert.ok(!quiet.reasons.some((r) => r.code.startsWith('concordium_')));
  const none = await run(url, { concordium: async () => ({ agent: null, results: [] }) });
  assert.equal(none.signals.concordium, undefined);
  const broken = await run(url, { concordium: async () => { throw new Error('registry down'); } });
  assert.equal(broken.verdict, 'go');
  // The real check against a seller without an Agent Card: nothing changes.
  const plain = await run(url, { concordium: true });
  assert.ok(!plain.reasons.some((r) => r.code.startsWith('concordium_')), JSON.stringify(plain.reasons));
});

test('payto_changed: a moved address that is the seller\'s Concordium agent key is info (payto_changed_bound)', async () => {
  const { payToMap } = require('../lib/payee-history');
  const url = await seller({ accepts: [baseOption('10000')] });
  const trustIndex = { lookup: async () => ({ days_checked: 5, days_payable: 5, payable_ratio: 1, history: 'ggggg', days: ['2026-10-31'], payto: { a: payToMap([{ network: BASE, pay_to: '0x1111111111111111111111111111111111111111' }]), s: '2026-10-01' } }) };
  const agent = { tokenAddress: 'JyP9Y8gHmf4U8QPMm1TkT', tokenId: 993, network: 'testnet' };
  const r = await run(url, { trustIndex, payeeCheck: async () => [], concordium: async () => ({ agent, results: [{ network: BASE, payTo: PAY_TO_BASE, outcome: 'verified-external-key' }] }) });
  assert.ok(!r.reasons.some((x) => x.code === 'payto_changed'), JSON.stringify(r.reasons));
  const line = r.reasons.find((x) => x.code === 'payto_changed_bound');
  assert.match(line.message, /bound to the seller's agent #993 \(testnet\) in Concordium's Agent Registry/);
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
});

test('a hostile 402 next to an MPP offer: the x402 option is still judged, never a go because it was hard to read', async () => {
  const BAD = '0x1111111111111111111111111111111111111111';
  const sanctions = { enabled: true, ready: async () => ({}), check: (a) => (String(a).toLowerCase() === BAD ? { listed: true, entries: [{ name: 'X', programs: ['T'] }] } : { listed: false, entries: [] }) };
  const mpp = Buffer.from(JSON.stringify({ amount: '10000', currency: USDC_BASE, recipient: PAY_TO_BASE, methodDetails: { chainId: 8453 } })).toString('base64url');
  const text = (option) => `{"x402Version":2,"accepts":[${option}]}`;
  const option = (payTo, extra) => JSON.stringify(baseOption('10000', { payTo, extra: 0 })).replace('"extra":0', `"extra":${extra}`);
  const deep = (n) => `{"name":"USD Coin","version":"2","x":${'['.repeat(n)}${']'.repeat(n)}}`;
  const ask = async (head, body) => {
    const origin = await listen((req, res) => {
      if (!req.url.startsWith('/paid')) { res.statusCode = 404; return res.end('{}'); }
      res.statusCode = 402;
      res.setHeader('content-type', 'application/json');
      if (head !== null) res.setHeader('PAYMENT-REQUIRED', head === 'junk!' ? head : Buffer.from(head).toString('base64'));
      res.setHeader('WWW-Authenticate', `Payment id="c1", realm="${req.headers.host}", method="evm", intent="charge", request="${mpp}", expires="${new Date(Date.now() + 300000).toISOString()}"`);
      res.end(body);
    });
    return run(`${origin}/paid/1`, { sanctions });
  };
  const clean = text(option(PAY_TO_BASE, deep(1)));
  assert.equal((await ask(clean, clean)).verdict, 'go', 'the same offer without anything odd');
  for (const levels of [300, 3500]) {
    const r = await ask(text(option(BAD, deep(levels))), '{}');
    assert.equal(r.verdict, 'no_go');
    assert.ok(r.reasons.some((x) => x.code === 'payto_sanctioned'), JSON.stringify(r.reasons));
  }
  // Only in the body: read, and when it is longer than Doctor reads, not cleared by the MPP offer.
  assert.ok((await ask(null, text(option(BAD, deep(6000))))).reasons.some((x) => x.code === 'payto_sanctioned'));
  const long = `{"pad":"${'x'.repeat(2.2 * 1048576)}",${text(option(BAD, deep(1))).slice(1)}`;
  const alone = await ask(null, long);
  assert.equal(alone.verdict, 'no_go');
  assert.ok(alone.reasons.some((x) => x.code === 'invalid_challenge'), JSON.stringify(alone.reasons));
  const both = await ask(clean, long);
  assert.equal(both.verdict, 'caution');
  // Its own code: whoever reads challenge_mismatch says as a fact that the two differ.
  assert.match(both.reasons.find((x) => x.code === 'body_too_large').message, /too large to compare/);
  assert.ok(!both.reasons.some((x) => x.code === 'challenge_mismatch'), JSON.stringify(both.reasons));
  // An empty header is no header: the body is judged. One nobody can read doesn't clear the body either.
  assert.ok((await ask('', text(option(BAD, deep(1))))).reasons.some((x) => x.code === 'payto_sanctioned'));
  const junk = await ask('junk!', text(option(BAD, deep(1))));
  assert.equal(junk.verdict, 'no_go');
  assert.match(junk.reasons.find((x) => x.code === 'invalid_challenge').message, /challenge header can't be read/);
  assert.equal((await ask('junk!', '{}')).verdict, 'go', 'no x402 body: only the MPP offer is left');
  // A good challenge wrapped next to the one clients read.
  assert.ok((await ask(`${text(option(BAD, deep(1))).slice(0, -1)},"challenge":${clean}}`, '{}')).reasons.some((x) => x.code === 'payto_sanctioned'));
  // White space first, so that is all Doctor gets of it: still JSON to a client that reads on.
  const padded = `${' '.repeat(2.2 * 1048576)}${text(option(BAD, deep(1)))}`;
  assert.ok((await ask(null, padded)).reasons.some((x) => x.code === 'invalid_challenge'));
  assert.ok((await ask(clean, padded)).reasons.some((x) => x.code === 'body_too_large'));
});

test('a 402 with thousands of payment options: 100 are judged, quickly, and the verdict is caution', async () => {
  const many = Array.from({ length: 8000 }, (_, i) => baseOption(String(10000 + i)));
  const origin = await listen((req, res) => {
    res.statusCode = req.url.startsWith('/paid') ? 402 : 404;
    res.setHeader('content-type', 'application/json');
    res.end(req.url.startsWith('/paid') ? JSON.stringify({ x402Version: 2, accepts: many }) : '{}');
  });
  const t = Date.now();
  const r = await run(`${origin}/paid/1`, {});
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
  assert.equal(r.verdict, 'caution');
  assert.equal(r.options.length, 100);
  assert.match(r.reasons.find((x) => x.code === 'too_many_options').message, /lists 8000 payment options/);
  // An address on the sanctions list past the first 100 is still found.
  const BURIED = '0x1111111111111111111111111111111111111111';
  many[7000] = baseOption('10000', { payTo: BURIED });
  const sanctions = { enabled: true, ready: async () => ({}), check: (a) => ({ listed: String(a).toLowerCase() === BURIED, entries: String(a).toLowerCase() === BURIED ? [{ name: 'X', programs: ['T'] }] : [] }) };
  const buried = await run(`${origin}/paid/2`, { sanctions });
  assert.equal(buried.verdict, 'no_go');
  assert.match(buried.reasons.find((x) => x.code === 'payto_sanctioned').message, /0x1{40} is on the OFAC SDN/);
  assert.deepEqual(buried.signals.sanctions.listed.map((l) => [l.option, l.pay_to]), [[null, BURIED]]);
  assert.equal(buried.options.length, 100);
  assert.ok(!JSON.stringify(buried).includes('"rest"'));
});

const servedAs = (make) => listen((req, res) => {
  res.statusCode = req.url.startsWith('/paid') ? 402 : 404;
  res.setHeader('content-type', 'application/json');
  if (res.statusCode === 404) return res.end('{}');
  const { header, body = {} } = make();
  if (header) res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(header)).toString('base64'));
  res.end(JSON.stringify(body));
});
const listOnly = (...bad) => ({ enabled: true, ready: async () => ({}), check: (a) => ({ listed: bad.includes(a), entries: bad.includes(a) ? [{ name: 'X', programs: ['T'] }] : [] }) });

test('a "rest" of the seller itself changes nothing: no crash, no address read from it', async () => {
  const BAD = '0x1111111111111111111111111111111111111111';
  const plain = { x402Version: 2, accepts: [baseOption('10000')] };
  for (const rest of [0, null, 'abc', {}, true, [baseOption('10000', { payTo: BAD })]]) {
    const origin = await servedAs(() => ({ header: { ...plain, rest }, body: { ...plain, rest } }));
    const r = await run(`${origin}/paid/x`, { sanctions: listOnly(BAD) });
    assert.equal(r.verdict, 'go', JSON.stringify([rest, r.reasons]));
    assert.equal(r.signals.sanctions.screened, 1);
  }
});

test('a 402 only in the body: judged by the highest price it names, since any client may be the one that pays', async () => {
  for (const x402Version of [1, 2, '1', 'v2', undefined]) for (const [amount, maxAmountRequired] of [['3000', '99000'], ['99000', '3000']]) {
    const origin = await servedAs(() => ({ body: { x402Version, accepts: [baseOption(amount, { maxAmountRequired })] } }));
    const r = await run(`${origin}/paid/x`, { maxUsd: 0.01 });
    assert.equal(r.options[0].usd, 0.099, `${x402Version} ${amount}`);
    assert.ok(r.reasons.some((x) => x.code === 'over_budget'), JSON.stringify(r.reasons));
  }
  // The other price written another way: what x402-fetch signs counts, and what can't be read is no known price.
  for (const max of ['0x182b8', ' 99000', '099000', '0'.repeat(80) + '99000']) {
    const origin = await servedAs(() => ({ body: { x402Version: 1, accepts: [baseOption('3000', { maxAmountRequired: max })] } }));
    const r = await run(`${origin}/paid/x`, { maxUsd: 0.01 });
    assert.deepEqual([r.verdict, r.options[0].usd, r.options[0].amount], ['no_go', 0.099, '99000'], max);
  }
  for (const max of ['99_000', '9.9e4', 'x', '9'.repeat(100)]) {
    const origin = await servedAs(() => ({ body: { x402Version: 1, accepts: [baseOption('3000', { maxAmountRequired: max })] } }));
    const r = await run(`${origin}/paid/x`, { maxUsd: 0.01 });
    assert.deepEqual([r.verdict, r.options[0].usd], ['caution', null], max);
    assert.match(r.reasons.find((x) => x.code === 'suspicious_amount').message, /is not a whole number of USDC units, so x402 Doctor can't tell what you would pay/);
  }
  for (const forPeople of ['$0.003', '', '0.003 USDC']) {
    const text = await servedAs(() => ({ body: { x402Version: 2, accepts: [baseOption('3000', { maxAmountRequired: forPeople })] } }));
    assert.equal((await run(`${text}/paid/x`, {})).verdict, 'go', `no client signs ${JSON.stringify(forPeople)}`);
  }
  const dollars = await servedAs(() => ({ body: { x402Version: 1, accepts: [baseOption('3000', { maxAmountRequired: '0.003' })] } }));
  assert.deepEqual([(await run(`${dollars}/paid/x`, {})).options[0].usd, (await run(`${dollars}/paid/x`, {})).verdict], [0.003, 'go'], 'a price in dollars next to it: no client can sign that');
  // In the header there is no doubt: v2 clients sign amount.
  const origin = await servedAs(() => ({ header: { x402Version: 2, accepts: [baseOption('3000', { maxAmountRequired: '99000' })] } }));
  assert.equal((await run(`${origin}/paid/x`, {})).options[0].usd, 0.003);
});

test('a Solana payment split with an address on the sanctions list is no_go, also past the first 100 options', async () => {
  const SOL = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const PAYEE = '9Vc2Q5W3umdT8S8qc4cZ8k9pMTsqDmP9iAjUw3Z1yfUz', BAD = '2wmVCSfPxGPjrnMMn7rchp4uaeoTqN39mXFC2zhPdri9';
  const split = { scheme: 'exact', network: SOL, amount: '10000', asset: MINT, payTo: PAYEE, maxTimeoutSeconds: 60, extra: { feePayer: PAYEE, splits: [{ payTo: BAD, amount: '4000' }] } };
  for (const accepts of [[split], [...Array.from({ length: 100 }, () => baseOption('10000')), split]]) {
    const origin = await servedAs(() => ({ body: { x402Version: 1, accepts } })); // so many don't fit in a header
    const r = await run(`${origin}/paid/x`, { sanctions: listOnly(BAD) });
    assert.equal(r.verdict, 'no_go');
    assert.match(r.reasons.find((x) => x.code === 'payto_sanctioned').message, new RegExp(`^An address this payment is split with, ${BAD}`));
    assert.deepEqual(r.signals.sanctions.listed.map((l) => [l.option, l.split, l.pay_to]), [[accepts.length === 1 ? 0 : null, true, BAD]]);
    if (accepts.length === 1) assert.equal(r.options[0].payable, false);
  }
});

test('reading the payout accounts of a long 402 stops at a time limit, and says so with a caution', async () => {
  const XLM = 'stellar:pubnet', KEY = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  let asked = 0;
  const option = { scheme: 'exact', network: XLM, amount: '100000', asset: require('../lib/networks').NETWORKS[XLM].usdc, payTo: KEY, maxTimeoutSeconds: 60 };
  const origin = await servedAs(() => ({ body: { x402Version: 1, accepts: Array(60).fill(option).map((o, i) => ({ ...o, amount: String(100000 + i) })) } }));
  const horizonFetch = async () => { asked += 1; await new Promise((r) => setTimeout(r, 30)); return new Response('{}', { status: 404 }); };
  const r = await run(`${origin}/paid/x`, { horizonFetch, chainBudgetMs: 200 });
  assert.ok(asked > 0 && asked < 20, `asked ${asked}`);
  assert.equal(r.reasons.filter((x) => x.code === 'too_many_options').length, 1, JSON.stringify(r.reasons));
  assert.notEqual(r.verdict, 'go');
});

test('a 402 that is both too long and too slow to read says both', async () => {
  const XLM = 'stellar:pubnet', KEY = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const option = { scheme: 'exact', network: XLM, asset: require('../lib/networks').NETWORKS[XLM].usdc, payTo: KEY, maxTimeoutSeconds: 60 };
  const origin = await servedAs(() => ({ body: { x402Version: 1, accepts: Array.from({ length: 101 }, (_, i) => ({ ...option, amount: String(100000 + i) })) } }));
  const horizonFetch = async () => { await new Promise((r) => setTimeout(r, 30)); return new Response('{}', { status: 404 }); };
  const r = await run(`${origin}/paid/x`, { horizonFetch, chainBudgetMs: 100 });
  const said = r.reasons.filter((x) => x.code === 'too_many_options').map((x) => x.message);
  assert.equal(said.length, 2);
  assert.match(said[0], /first 100/);
  assert.match(said[1], /only some of them/);
});

test('an address or network that is only past the first 100 options: said as it is, the seller is not accused of hiding it', async () => {
  const LAST = '0x2222222222222222222222222222222222222222';
  const accepts = [...Array.from({ length: 100 }, () => baseOption('10000')), baseOption('10000', { payTo: LAST })];
  const origin = await servedAs(() => ({ body: { x402Version: 1, accepts } }));
  const r = await run(`${origin}/paid/x`, { payTo: LAST });
  assert.deepEqual(r.reasons.filter((x) => x.level !== 'info').map((x) => x.code), ['too_many_options']);
  const other = await run(`${origin}/paid/x`, { payTo: '0x3333333333333333333333333333333333333333' });
  assert.ok(other.reasons.some((x) => x.code === 'payto_not_shown'));
  const net = await run(`${origin}/paid/x`, { network: 'eip155:137' });
  assert.match(net.reasons.find((x) => x.code === 'network_not_offered').message, /among the 100 options checked/);
});

test('header and body: another payment in the body is caution; the same payment in x402 v1 is an info line', async () => {
  const safeFetch = createSafeFetch({ allowPrivate: true });
  const other = await seller({ accepts: [baseOption('10000')], body: (c) => ({ ...c, accepts: [baseOption('10000', { payTo: '0x1111111111111111111111111111111111111111' })] }) });
  const a = await preflight(other, { safeFetch });
  assert.equal(a.verdict, 'caution');
  assert.ok(a.reasons.some((r) => r.code === 'challenge_mismatch'), JSON.stringify(a.reasons));
  const v1 = await seller({ accepts: [baseOption('10000')], body: () => ({ x402Version: 1, error: 'Payment required', accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: '10000', resource: 'x', payTo: PAY_TO_BASE.toLowerCase(), asset: USDC_BASE, maxTimeoutSeconds: 60 }] }) });
  const b = await preflight(v1, { safeFetch });
  assert.equal(b.verdict, 'go');
  assert.ok(b.reasons.some((r) => r.level === 'info' && r.code === 'challenge_versions_differ'));
  // Fewer options in the body, or the same terms written otherwise: neither.
  const subset = await seller({ accepts: [baseOption('10000'), solanaOption('10000')], body: (c) => ({ ...c, accepts: [{ ...baseOption('10000'), extra: undefined }] }) });
  const c = await preflight(subset, { safeFetch });
  assert.ok(!c.reasons.some((r) => /challenge_/.test(r.code)), JSON.stringify(c.reasons));
});

// The refusal extension (lib/refusal.js, draft x402-foundation/x402#4087): a ready report when the seller takes refusals.
test('refusal: a no_go for a seller that takes refusals comes with a ready report; go, or no extension, comes without', async () => {
  const { offerHash } = require('../lib/refusal');
  const option = baseOption('20000');
  const takes = await seller({ accepts: [option], extensions: (origin) => ({ refusal: { info: { url: `${origin}/.well-known/x402-refusal`, version: '0.4-draft' } } }) });
  const r = await run(takes, { maxUsd: 0.01 });
  assert.equal(r.verdict, 'no_go');
  assert.equal(r.refusal.url, `${new URL(takes).origin}/.well-known/x402-refusal`);
  assert.equal(r.refusal.report.reason, 'price_above_limit');
  assert.equal(r.refusal.report.resource, takes);
  assert.deepEqual(r.refusal.report.offer, { hash: offerHash(option), acceptIndex: 0 });
  assert.equal(r.refusal.report.detail, undefined, 'a policy reason carries no detail: the buyer\'s limit is the owner\'s');
  assert.equal(r.refusal.report.by, undefined, 'no "by": buyers are not grouped by the checker they use');
  assert.equal(r.refusal.signature_required, undefined);
  assert.equal(r.refusal.signing_message, require('../lib/refusal').signingMessage(r.refusal.report));
  assert.equal((await run(takes)).refusal, undefined, 'go: nothing to refuse');
  assert.equal((await run(await seller({ accepts: [option] }), { maxUsd: 0.01 })).refusal, undefined, 'no extension: no report');
  // A refusal url on someone else's site is ignored.
  const elsewhere = await seller({ accepts: [option], extensions: { refusal: { info: { url: 'https://victim.example/hook' } } } });
  assert.equal((await run(elsewhere, { maxUsd: 0.01 })).refusal, undefined);
});

test('refusal: a payto_changed report says it compared with Doctor\'s own live read (basis live, the scan day)', async () => {
  const { payToMap } = require('../lib/payee-history');
  const url = await seller({ accepts: [baseOption('10000')], extensions: (origin) => ({ refusal: { info: { url: `${origin}/.well-known/x402-refusal`, version: '0.4-draft' } } }) });
  const trustIndex = { lookup: async () => ({ days_checked: 5, days_payable: 5, payable_ratio: 1, history: 'ggggg', days: ['2026-10-31'], payto: { a: payToMap([{ network: BASE, pay_to: '0x1111111111111111111111111111111111111111' }]), s: '2026-10-01' } }) };
  const r = await run(url, { trustIndex, payeeCheck: async () => [{ network: BASE, outcome: 'mismatch' }] });
  assert.equal(r.refusal.report.reason, 'payto_changed', JSON.stringify(r.reasons));
  assert.deepEqual(r.refusal.report.basis, { source: 'live', at: '2026-10-31' });
  assert.match(r.refusal.signing_message, /\nbasis: live 2026-10-31$/);
});

// A seller with a deposit address per payment (a new payTo on every 402, as three sellers on Base did on 12 Nov 2026):
// no scan can match its address, so a difference from the scan is info.
const freshPayTo = () => {
  let n = 0;
  return () => [baseOption('10000', { payTo: `0x${(++n).toString(16).padStart(40, 'a')}` })];
};
const OLD_BASE = '0x1111111111111111111111111111111111111111';
const scanSaw = (address) => {
  const { payToMap } = require('../lib/payee-history');
  return { lookup: async () => ({ days_checked: 5, days_payable: 5, payable_ratio: 1, history: 'ggggg', days: ['2026-11-11'], payto: { a: payToMap([{ network: BASE, pay_to: address }]), s: '2026-11-01' } }) };
};

test('payto_per_request: a new payout address on every 402 is info, not payto_changed; a stable move stays caution', async () => {
  const fresh = await run(await seller({ accepts: freshPayTo() }), { trustIndex: scanSaw(OLD_BASE), payeeCheck: async () => [] });
  assert.equal(fresh.verdict, 'go', JSON.stringify(fresh.reasons));
  assert.ok(!fresh.reasons.some((r) => r.code === 'payto_changed'), JSON.stringify(fresh.reasons));
  const line = fresh.reasons.find((r) => r.code === 'payto_per_request');
  assert.equal(line.level, 'info');
  assert.match(line.message, /new payout address on Base on every request/);
  // No change as data either: an agent that refuses on changed_fields would refuse this seller on every call.
  assert.deepEqual(fresh.changed_fields, []);
  assert.deepEqual(fresh.changes, []);
  // One address, moved since the scan: asked again it is the same one, so it stays a caution.
  const moved = await run(await seller({ accepts: [baseOption('10000')] }), { trustIndex: scanSaw(OLD_BASE), payeeCheck: async () => [] });
  assert.equal(moved.verdict, 'caution');
  assert.ok(moved.reasons.some((r) => r.code === 'payto_changed' && r.level === 'caution'));
  assert.ok(!moved.reasons.some((r) => r.code === 'payto_per_request'));
});

const BAD = '0x9999999999999999999999999999999999999999';
const sanctionsStub = { enabled: true, ready: async () => ({ published: '2026-11-10' }), check: (a) => (String(a).toLowerCase() === BAD ? { listed: true, entries: [{ name: 'Listed Mixer', programs: ['CYBER2'] }] } : { listed: false, entries: [] }) };

test('pay_to: the address the buyer was asked to pay is screened, and one Doctor was not shown is a caution', async () => {
  const url = await seller({ accepts: [baseOption('10000')] });
  const shown = await run(url, { network: BASE, payTo: PAY_TO_BASE.toLowerCase(), sanctions: sanctionsStub });
  assert.equal(shown.verdict, 'go', JSON.stringify(shown.reasons));
  assert.deepEqual(shown.signals.pay_to_check, { pay_to: PAY_TO_BASE.toLowerCase(), network: BASE, shown_to_doctor: true, per_request: false, sanctioned: false });
  // The seller showed x402 Doctor its own address (twice) and the buyer another: cloaked.
  const other = '0x3333333333333333333333333333333333333333';
  const cloaked = await run(url, { network: BASE, payTo: other, sanctions: sanctionsStub });
  assert.equal(cloaked.verdict, 'caution', JSON.stringify(cloaked.reasons));
  const line = cloaked.reasons.find((r) => r.code === 'payto_not_shown');
  assert.match(line.message, new RegExp(`asked to pay ${other}, but this endpoint asked x402 Doctor's requests to pay ${PAY_TO_BASE}`));
  assert.equal(cloaked.signals.pay_to_check.shown_to_doctor, false);
  // ...and the other one is on the sanctions list: no_go, whatever Doctor was shown.
  const listed = await run(url, { network: BASE, payTo: BAD, sanctions: sanctionsStub });
  assert.equal(listed.verdict, 'no_go', JSON.stringify(listed.reasons));
  assert.match(listed.reasons.find((r) => r.code === 'payto_sanctioned').message, /your agent was asked to pay, 0x9{40}, is on the OFAC SDN sanctions list: Listed Mixer \(CYBER2\)/);
  assert.equal(listed.signals.pay_to_check.sanctioned, true);
});

test('pay_to with a deposit address per payment: not shown is expected (info), the screen still applies', async () => {
  const url = await seller({ accepts: freshPayTo() });
  const r = await run(url, { network: BASE, payTo: '0x4444444444444444444444444444444444444444', sanctions: sanctionsStub });
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => x.code === 'payto_per_request' && x.level === 'info'));
  assert.ok(!r.reasons.some((x) => x.code === 'payto_not_shown'));
  assert.equal(r.signals.pay_to_check.per_request, true);
  const bad = await run(url, { network: BASE, payTo: BAD, sanctions: sanctionsStub });
  assert.equal(bad.verdict, 'no_go', JSON.stringify(bad.reasons));
});

test('pay_to: part of the cached preflight key', async () => {
  const url = await seller({ accepts: [baseOption('10000')] });
  const cached = createPreflight({ safeFetch, rpcUrl, bazaarIndex: listed });
  assert.equal((await cached(url, { payTo: PAY_TO_BASE })).cached, false);
  assert.equal((await cached(url, { payTo: PAY_TO_BASE })).cached, true);
  const other = await cached(url, { payTo: '0x3333333333333333333333333333333333333333' });
  assert.equal(other.cached, false);
  assert.ok(other.reasons.some((r) => r.code === 'payto_not_shown'));
});

test('network not offered but USDC on Base: the answer points to Fizzl Pay (pay_via), only for that one objection', async () => {
  const local = await seller({ accepts: [baseOption('10000')] });
  const origin = new URL(local).origin;
  const viaHttps = (u, o) => safeFetch(String(u).replace('https://seller.test', origin), o);
  const r = await preflight('https://seller.test/paid/1', { safeFetch: viaHttps, rpcUrl, bazaarIndex: listed, network: 'xrpl:0' });
  assert.equal(r.verdict, 'no_go');
  assert.deepEqual(r.reasons.filter((x) => x.level === 'no_go').map((x) => x.code), ['network_not_offered']);
  assert.equal(r.pay_via.service, 'Fizzl Pay');
  assert.equal(r.pay_via.url, 'https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fseller.test%2Fpaid%2F1');
  assert.equal(r.pay_via.total_usd, 0.012);
  assert.match(r.summary, /^Do not pay: No payable option on xrpl:0.*To pay it from this network anyway: Fizzl Pay/);
  assert.equal((await run(local, { network: 'xrpl:0' })).pay_via, undefined, 'not for an http endpoint');
  assert.equal((await preflight('https://seller.test/paid/1', { safeFetch: viaHttps, rpcUrl, bazaarIndex: listed, network: 'eip155:1' })).pay_via, undefined, 'not for a network Fizzl Pay does not take');
  assert.equal((await preflight('https://seller.test/paid/1', { safeFetch: viaHttps, rpcUrl, bazaarIndex: listed })).pay_via, undefined, 'not without a network');
});

test('ENS payee-name: a name that lists this server and payTo is info, a name that does not is caution, a failed lookup changes nothing', async () => {
  const { verifyPayeeName, coinTypeFor } = require('../lib/payee-name');
  const ext = { 'payee-name': { info: { name: 'weather.402api.eth' } } };
  const url = await seller({ accepts: [baseOption('10000')], extensions: ext });
  const origin = new URL(url).origin;
  const fake = (records, fail = false) => ({
    now: async () => { if (fail) throw new Error('429'); return 1_796_000_000n; },
    text: async (n, key) => records.text?.[key] ?? null,
    addr: async (n, ct) => records.addr?.[String(ct)] ?? null,
    registryOwner: async () => '0x000000000000000000000000000000000000dEaD',
    wrapperData: async () => null,
    secondLevel: async () => ({ expiry: 1_900_000_000n, grace: 0n }),
    extendedResolver: async () => false,
  });
  const listed = { text: { 'org.x402.origins': origin }, addr: { [String(coinTypeFor(BASE))]: PAY_TO_BASE } };
  let seen = null;
  const ok = await run(url, { payeeName: (ch, at) => { seen = at; return verifyPayeeName(ch, at, fake(listed)); } });
  assert.equal(seen, origin, 'the origin the request reached');
  assert.equal(ok.verdict, 'go', JSON.stringify(ok.reasons));
  assert.match(ok.reasons.find((r) => r.code === 'payee_name_bound').message, /weather\.402api\.eth/);
  assert.deepEqual(ok.signals.payee_name.verdicts, [{ option: 0, verdict: true, reason: 'payee-bound', matched_by: 'addr' }]);
  const elsewhere = await run(url, { payeeName: (ch) => verifyPayeeName(ch, 'https://weather.example.com', fake(listed)) });
  assert.equal(elsewhere.verdict, 'caution');
  assert.ok(elsewhere.reasons.some((r) => r.code === 'payee_name_origin_not_listed' && r.level === 'caution'));
  const otherPayTo = await run(url, { payeeName: (ch, at) => verifyPayeeName(ch, at, fake({ ...listed, addr: { [String(coinTypeFor(BASE))]: '0x8e61630a73a38b5a1b7ae8daa8aead364403631c' } })) });
  assert.ok(otherPayTo.reasons.some((r) => r.code === 'payee_name_payto_not_listed' && r.level === 'caution'), JSON.stringify(otherPayTo.reasons));
  const down = await run(url, { payeeName: (ch, at) => verifyPayeeName(ch, at, fake(listed, true)) });
  assert.equal(down.verdict, 'go', 'a lookup that fails is never a caution');
  assert.equal(down.reasons.find((r) => r.code === 'payee_name_inconclusive').level, 'info');
  // No name declared: never asked.
  let asked = 0;
  const plain = await seller({ accepts: [baseOption('10000')] });
  await run(plain, { payeeName: async () => { asked++; return null; } });
  assert.equal(asked, 0);
});

test('purpose check (TypeSafe Jev, opt-in per call): outside or unsure is a caution, inside adds nothing, never no_go', async () => {
  const url = await seller({ accepts: [baseOption('20000')] });
  const calls = [];
  const purposeCheck = (within) => ({ enabled: true, check: async (purpose, purchase) => { calls.push({ purpose, purchase }); return within === null ? null : { within }; } });
  const purpose = 'crypto market data for the trading bot';

  const outside = await run(url, { purpose, purposeCheck: purposeCheck(0.1) });
  assert.equal(outside.verdict, 'caution', JSON.stringify(outside.reasons));
  assert.equal(outside.next_step, 'ask_user');
  assert.deepEqual(outside.reasons.filter((x) => /purpose/.test(x.code)).map((x) => [x.level, x.code]), [['caution', 'outside_purpose']]);
  assert.deepEqual(outside.signals.purpose_check, { purpose, within: 0.1 });
  assert.equal(calls[0].purpose, purpose);
  assert.equal(calls[0].purchase.description, 'x');
  assert.ok(outside.checked.some((c) => c.check === 'purpose'));

  const unsure = await run(url, { purpose, purposeCheck: purposeCheck(0.5) });
  assert.deepEqual(unsure.reasons.filter((x) => /purpose/.test(x.code)).map((x) => x.code), ['purpose_unsure']);

  const inside = await run(url, { purpose, purposeCheck: purposeCheck(0.9) });
  assert.equal(inside.verdict, 'go', JSON.stringify(inside.reasons));

  // Jev didn't answer: no reason, but the coverage says the purpose wasn't checked.
  const down = await run(url, { purpose, purposeCheck: purposeCheck(null) });
  assert.equal(down.verdict, 'go');
  assert.ok(down.not_checked.some((n) => n.check === 'purpose' && n.because === 'unavailable'));
  assert.equal(down.checks_complete, false);

  // No purpose sent: not asked, and not listed as missing.
  const before = calls.length;
  const none = await run(url, { purposeCheck: purposeCheck(0.1) });
  assert.equal(none.verdict, 'go');
  assert.equal(calls.length, before);
  assert.ok(!none.not_checked.some((n) => n.check === 'purpose'));

  // Over budget: no_go stands and Jev isn't asked.
  const over = await run(url, { maxUsd: 0.001, purpose, purposeCheck: purposeCheck(0.1) });
  assert.equal(over.verdict, 'no_go');
  assert.equal(calls.length, before);
});
