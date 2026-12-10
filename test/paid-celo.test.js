// The Doctor's own paid routes in USDC and USD₮ on Celo, settled by Celo's own x402 facilitator with our API key
// (CELO_X402_API_KEY): only with the key, to the Base payout wallet or CELO_PAY_TO; the key goes to that facilitator only.

process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../server');
const { paymentConfig, celoFacilitator, CELO, CELO_USDT, DEFAULT_CELO_FACILITATOR } = require('../lib/paid-api');

const BASE = 'eip155:8453';
const CELO_USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
const PAY_TO_BASE = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const OTHER = '0x551faCB18b3f173F300c944a3BDcbe1A2847A6AF';
const KEY = { CELO_X402_API_KEY: 'test-celo-key' };

const servers = [];
test.after(() => servers.forEach((s) => s.close()));
const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  servers.push(server);
});
// A facilitator that lists `networks` and records the API keys it was sent.
async function facilitator(networks) {
  const keys = [];
  const url = await listen((req, res) => {
    keys.push(req.headers['x-api-key'] ?? null);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.endsWith('/supported')
      ? { kinds: networks.map((network) => ({ x402Version: 2, scheme: 'exact', network })), extensions: [], signers: {} }
      : { isValid: false }));
  });
  return { url, keys };
}
async function challengeFor(env) {
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) } });
  const api = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
  const res = await fetch(`${api}/api/v1/preflight?url=${encodeURIComponent('https://example.com/')}`);
  assert.equal(res.status, 402);
  return { header: res.headers.get('payment-required'), challenge: JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString('utf8')) };
}

test('paymentConfig: Celo only with the API key; to the Base wallet or CELO_PAY_TO; USD₮ unless CELO_USDT=off', () => {
  const base = { AGENT_PAYOUT_WALLET: PAY_TO_BASE };
  assert.equal(paymentConfig(base).accepts.some((a) => a.network === CELO), false, 'no key: no Celo (settling needs it)');
  const c = paymentConfig({ ...base, ...KEY }).preflightAccepts.filter((a) => a.network === CELO);
  assert.equal(c.length, 2);
  assert.equal(c[0].price, '$0.001', 'USDC: a dollar price, the default asset on Celo');
  assert.deepEqual(c[1].price, { amount: '1000', asset: CELO_USDT, extra: { name: 'Tether USD', version: '1' } }, 'USD₮ by address with its own EIP-712 name');
  assert.ok(c.every((a) => a.payTo === PAY_TO_BASE));
  assert.equal(paymentConfig({ ...base, ...KEY, CELO_PAY_TO: OTHER }).accepts.find((a) => a.network === CELO).payTo, OTHER);
  assert.equal(paymentConfig({ ...base, ...KEY, CELO_PAY_TO: 'off' }).accepts.some((a) => a.network === CELO), false);
  assert.equal(paymentConfig({ ...base, ...KEY, CELO_USDT: 'off' }).accepts.filter((a) => a.network === CELO).length, 1);
  assert.equal(paymentConfig({ ...base, ...KEY }).accepts[0].network, BASE, 'Base stays first');
});

test('celoFacilitator: Celo\'s own by default, https only, only for Celo, with the key', async () => {
  assert.equal(DEFAULT_CELO_FACILITATOR, 'https://api.x402.celo.org');
  assert.equal(celoFacilitator({ AGENT_PAYOUT_WALLET: PAY_TO_BASE }), null, 'no key');
  assert.equal(celoFacilitator({ ...KEY, AGENT_PAYOUT_WALLET: PAY_TO_BASE, CELO_FACILITATOR_URL: 'http://plain.test' }), null, 'never a plain-http facilitator with the key');
  assert.ok(celoFacilitator({ ...KEY, AGENT_PAYOUT_WALLET: PAY_TO_BASE }));
});

test('402 offers USDC and USD₮ on Celo through its facilitator; the key goes to it and to no other', async () => {
  const payai = await facilitator([BASE]);
  const celo = await facilitator([CELO, BASE]); // lists Base too: it must not claim it
  const { header, challenge } = await challengeFor({ AGENT_PAYOUT_WALLET: PAY_TO_BASE, FACILITATOR_URL: payai.url, ...KEY, CELO_FACILITATOR_URL: celo.url });
  const c = challenge.accepts.filter((a) => a.network === CELO);
  assert.equal(c.length, 2, `Celo options: ${JSON.stringify(challenge.accepts.map((a) => a.network))}`);
  assert.equal(c[0].asset.toLowerCase(), CELO_USDC.toLowerCase());
  assert.deepEqual([c[0].amount, c[0].extra.name, c[0].extra.version], ['1000', 'USDC', '2']);
  assert.equal(c[1].asset, CELO_USDT);
  assert.deepEqual([c[1].amount, c[1].extra.name, c[1].extra.version], ['1000', 'Tether USD', '1']);
  assert.ok(c.every((a) => a.payTo === PAY_TO_BASE));
  assert.ok(celo.keys.length && celo.keys.every((k) => k === KEY.CELO_X402_API_KEY), 'every call to Celo\'s facilitator carries the key');
  assert.ok(payai.keys.every((k) => k === null), 'no other facilitator ever gets it');
  assert.ok(challenge.accepts.some((a) => a.network === BASE), 'Base stays');
  assert.ok(Buffer.byteLength(header) < 16000, `402 header ${Buffer.byteLength(header)} bytes`);
});

test('a plain-http facilitator elsewhere never gets the key: Celo is left out', async () => {
  const payai = await facilitator([BASE]);
  assert.equal(celoFacilitator({ ...KEY, AGENT_PAYOUT_WALLET: PAY_TO_BASE, CELO_FACILITATOR_URL: 'http://example.com' }), null);
  const { challenge } = await challengeFor({ AGENT_PAYOUT_WALLET: PAY_TO_BASE, FACILITATOR_URL: payai.url });
  assert.equal(challenge.accepts.some((a) => a.network === CELO), false, 'no key: nothing on Celo');
});

test('Fizzl Buy and Fizzl Pay: Celo next to the others, USD₮ also for a per-request price, named in the text', () => {
  const { routesFor, networksText } = require('../buy-server');
  const env = { AGENT_PAYOUT_WALLET: PAY_TO_BASE, ...KEY };
  const routes = routesFor(env, { quotes: { quoteFor: () => null, get: () => null } });
  for (const [route, r] of Object.entries(routes)) {
    const c = r.accepts.filter((a) => a.network === CELO);
    assert.equal(c.length, 2, route);
    assert.ok(c.every((a) => a.payTo === PAY_TO_BASE && a.maxTimeoutSeconds === 300), route);
    const usdt = c[1].price;
    const at = typeof usdt === 'function' ? usdt({ adapter: {} }) : usdt;
    if (at) assert.deepEqual([at.asset, at.extra], [CELO_USDT, { name: 'Tether USD', version: '1' }], route);
  }
  const text = networksText(routes[Object.keys(routes)[0]].accepts);
  assert.match(text, /Celo/);
  assert.match(text, /USD₮ on Celo/);
  assert.equal((text.match(/Celo/g) || []).length, 2, `Celo named once in the USDC list: ${text}`);
  assert.equal(routesFor({ AGENT_PAYOUT_WALLET: PAY_TO_BASE }, { quotes: { quoteFor: () => null, get: () => null } })[Object.keys(routes)[0]].accepts.some((a) => a.network === CELO), false, 'no key: no Celo');
});

test('celoUsdtPrice through a price function: no quote, no option', () => {
  const { celoAccepts } = require('../lib/paid-api');
  const [, usdt] = celoAccepts({ AGENT_PAYOUT_WALLET: PAY_TO_BASE, ...KEY }, (ctx) => ctx.usd);
  assert.equal(usdt.price({ usd: null }), null);
  assert.equal(usdt.price({ usd: '$0.1234567' }), null, 'more than 6 decimals: left out, not an error');
  assert.deepEqual(usdt.price({ usd: '$0.25' }), { amount: '250000', asset: CELO_USDT, extra: { name: 'Tether USD', version: '1' } });
});
