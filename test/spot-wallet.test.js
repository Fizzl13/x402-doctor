// The spot-buy wallet (lib/spot-wallet.js) pays x402 v1 sellers as well as v2, within the same spend cap, against a
// local fake seller. It only signs: nothing reaches a chain. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generatePrivateKey } = require('viem/accounts');
const { createSpotWallet } = require('../lib/spot-wallet');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x98fa9c8afb5c56ad27d24843cabebdd55170dbc0';

// A v1 seller: the price in the 402 body, the payment in X-PAYMENT, the network named "base".
function v1Seller(maxAmountRequired, asset = USDC) {
  const paid = [];
  const server = http.createServer((req, res) => {
    const header = req.headers['x-payment'];
    if (!header) {
      res.writeHead(402, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ x402Version: 1, error: 'X-PAYMENT header is required', accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired, resource: `http://${req.headers.host}${req.url}`, description: 'Bitcoin price', mimeType: 'application/json', payTo: PAY_TO, maxTimeoutSeconds: 60, asset, extra: { name: 'USD Coin', version: '2' } }] }));
    }
    paid.push(JSON.parse(Buffer.from(header, 'base64').toString()));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ price: 67000 }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/price`, paid, close: () => server.close() })));
}

test('spot wallet: pays an x402 v1 seller (network "base", X-PAYMENT) within the cap', async () => {
  const seller = await v1Seller('1000');
  try {
    const wallet = createSpotWallet({ key: generatePrivateKey(), capUsd: 0.05, allowPrivate: true });
    const res = await wallet.payFetch(seller.url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { price: 67000 });
    assert.equal(seller.paid.length, 1);
    const p = seller.paid[0];
    assert.deepEqual([p.x402Version, p.scheme, p.network], [1, 'exact', 'base']);
    assert.equal(p.payload.authorization.value, '1000');
    assert.equal(p.payload.authorization.to.toLowerCase(), PAY_TO);
    assert.equal(p.payload.authorization.from, wallet.address);
  } finally { seller.close(); }
});

test('spot wallet: a v1 price above the cap is refused before anything is signed', async () => {
  const seller = await v1Seller('50001'); // $0.050001, cap $0.05: above our cap, not above the x402 client's own $1
  try {
    const wallet = createSpotWallet({ key: generatePrivateKey(), capUsd: 0.05, allowPrivate: true });
    await assert.rejects(wallet.payFetch(seller.url));
    assert.equal(seller.paid.length, 0);
  } finally { seller.close(); }
});

test('spot wallet: another token than USDC is refused before anything is signed, in x402 v1 and v2', async () => {
  const EURC = '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42', unknown = '0x1111111111111111111111111111111111111111';
  const wallet = createSpotWallet({ key: generatePrivateKey(), capUsd: 0.05, allowPrivate: true });
  let paid = 0, token;
  const v2 = http.createServer((req, res) => {
    if (req.headers['payment-signature']) { paid++; return res.end('{}'); }
    const terms = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '1000', asset: token, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: token === EURC ? 'EURC' : 'USD Coin', version: '2' } }] };
    res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(terms)).toString('base64') }).end(JSON.stringify(terms));
  });
  await new Promise((resolve) => v2.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${v2.address().port}/price`;
  try {
    for (token of [EURC, unknown]) {
      await assert.rejects(wallet.payFetch(url), token);
      const v1 = await v1Seller('1000', token);
      try { await assert.rejects(wallet.payFetch(v1.url), token); assert.equal(v1.paid.length, 0); } finally { v1.close(); }
    }
    assert.equal(paid, 0);
    token = USDC;
    assert.equal((await wallet.payFetch(url)).status, 200);
    assert.equal(paid, 1, 'the same seller is paid in USDC');
  } finally { v2.close(); }
});
