// Fizzl Pay on Concordium (private until the release): USDR at the quote's price, and CCD at the chain's rate.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { routesFor } = require('../buy-server');
const { createQuotes } = require('../lib/buy/pay-url');
const { CONCORDIUM_MAINNET } = require('../lib/concordium-pay');

const OWNER = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';
const RATE = { microGTUPerEuro: { denominator: 35769558433, numerator: 12608753779068010496 } };

test('pay on Concordium: USDR at the quote, CCD after it at the chain rate, at least $0.05 (a smaller quote is raised to it), only when set up', async () => {
  const proxy = await new Promise((r) => { const s = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(RATE)); }).listen(0, '127.0.0.1', () => r(s)); });
  try {
    const quotes = createQuotes();
    quotes.set({ url: 'https://seller.test/a', method: 'GET', seller_usd: 0.1, fee_usd: 0.002, total_usd: 0.102 });
    quotes.set({ url: 'https://seller.test/b', method: 'GET', seller_usd: 0.01, fee_usd: 0.002, total_usd: 0.012 });
    const ctx = (u) => ({ adapter: { getUrl: () => `/v1/pay?url=${encodeURIComponent(u)}` } });
    const env = { AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111', CONCORDIUM_PAY_TO: OWNER, CONCORDIUM_FACILITATOR_URL: 'https://ccd.test', CONCORDIUM_WALLET_PROXY: `http://127.0.0.1:${proxy.address().port}`, CONCORDIUM_CCD: 'on', XRPL_XRP: 'off' };
    const ccdOpts = routesFor(env, { quotes })['POST /v1/pay'].accepts.filter((a) => a.network === CONCORDIUM_MAINNET);
    assert.equal(ccdOpts.length, 2);
    assert.deepEqual(ccdOpts[0].price(ctx('https://seller.test/a')), { amount: '102000', asset: 'USDR', extra: { decimals: 6 } });
    const ccdPrice = await ccdOpts[1].price(ctx('https://seller.test/a'));
    assert.equal(ccdPrice.asset, 'CCD');
    assert.ok(Number(ccdPrice.amount) > 0);
    // Under $0.05: offered on Concordium at $0.05 (the sponsored fee is more than the quote); the other coins keep $0.012.
    assert.deepEqual(ccdOpts[0].price(ctx('https://seller.test/b')), { amount: '50000', asset: 'USDR', extra: { decimals: 6 } });
    const small = await ccdOpts[1].price(ctx('https://seller.test/b'));
    const atMin = await ccdOpts[1].price(ctx('https://seller.test/a'));
    assert.equal(small.asset, 'CCD');
    // CCD amounts are rounded up to two significant digits, so compare within 5%.
    assert.ok(Math.abs(Number(small.amount) / Number(atMin.amount) / (0.05 / 0.102) - 1) < 0.05, 'CCD for $0.05, not for $0.012');
    const base = routesFor(env, { quotes })['POST /v1/pay'].accepts.find((a) => a.network === 'eip155:8453');
    assert.equal(base.price(ctx('https://seller.test/b')), '$0.012', 'Base keeps the quote');
    assert.match(routesFor(env, { quotes })['POST /v1/pay'].description, /On Concordium at least \$0\.05/);
    // CONCORDIUM_PAY_FLOOR=off: none under the minimum, as before.
    const noFloor = routesFor({ ...env, CONCORDIUM_PAY_FLOOR: 'off' }, { quotes })['POST /v1/pay'].accepts.filter((a) => a.network === CONCORDIUM_MAINNET);
    assert.equal(noFloor[0].price(ctx('https://seller.test/b')), null);
    assert.equal(await noFloor[1].price(ctx('https://seller.test/b')), null);
    assert.equal(ccdOpts[0].price(ctx('https://never.test/x')), null);
    assert.equal(routesFor({ ...env, CONCORDIUM_CCD: 'off' }, { quotes })['POST /v1/pay'].accepts.filter((a) => a.network === CONCORDIUM_MAINNET).length, 1, 'USDR only');
    assert.equal(routesFor({ ...env, CONCORDIUM_PAY_TO: '' }, { quotes })['POST /v1/pay'].accepts.filter((a) => a.network === CONCORDIUM_MAINNET).length, 0);
    const tokenOff = routesFor({ ...env, CONCORDIUM_TOKEN: 'off' }, { quotes })['POST /v1/pay'].accepts.filter((a) => a.network === CONCORDIUM_MAINNET);
    assert.equal(tokenOff.length, 1, 'CONCORDIUM_TOKEN=off: CCD only');
    assert.equal((await tokenOff[0].price(ctx('https://seller.test/a'))).asset, 'CCD');
  } finally {
    proxy.close();
  }
});

test('pay on Concordium: the usage log values a CCD payment at the chain rate, not as if microCCD were USDC (29 Nov 2026: 20 CCD logged as $20)', async () => {
  const proxy = await new Promise((r) => { const s = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(RATE)); }).listen(0, '127.0.0.1', () => r(s)); });
  try {
    const { usdOf } = require('../lib/usage-log');
    const quotes = createQuotes();
    quotes.set({ url: 'https://seller.test/b', method: 'GET', seller_usd: 0.01, fee_usd: 0.002, total_usd: 0.012 });
    const ctx = { adapter: { getUrl: () => `/v1/pay?url=${encodeURIComponent('https://seller.test/b')}` } };
    const env = { AGENT_PAYOUT_WALLET: '0x1111111111111111111111111111111111111111', CONCORDIUM_PAY_TO: OWNER, CONCORDIUM_FACILITATOR_URL: 'https://ccd.test', CONCORDIUM_WALLET_PROXY: `http://127.0.0.1:${proxy.address().port}`, CONCORDIUM_CCD: 'on', XRPL_XRP: 'off' };
    const opt = routesFor(env, { quotes })['POST /v1/pay'].accepts.filter((a) => a.network === CONCORDIUM_MAINNET)[1];
    const price = await opt.price(ctx); // the $0.05 minimum, in microCCD
    assert.equal(price.asset, 'CCD');
    const usd = usdOf({ network: CONCORDIUM_MAINNET, asset: 'CCD', amount: price.amount });
    assert.ok(usd > 0.045 && usd < 0.06, `CCD payment logged at about $0.05, got ${usd}`);
  } finally { await new Promise((r) => proxy.close(r)); }
});
