// A seller priced only in a known stablecoin of another currency (AllUnity's EURAU, CHFAU, SEKAU on Base; Circle's EURC):
// not unknown_asset but priced_in_other_currency, with the currency and the amount in it, and max_usd not checked.
// "Buyer agents: check the asset, not just the amount" (@OpenClawProd, 17 Dec 2026, on AllUnity's x402 facilitator).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { preflight } = require('../lib/preflight');
const { createSafeFetch } = require('../lib/safe-fetch');

const PAY_TO = '0x408C4610F6879a75c25722cfCd18A2Eff99dc20F';
const option = (asset, amount, name) => ({ scheme: 'exact', network: 'eip155:8453', asset, amount, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name, version: '1' } });

function seller(accepts) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      res.setHeader('content-type', 'application/json');
      if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
      const challenge = { x402Version: 2, resource: { url: `${origin}/paid`, mimeType: 'application/json', description: 'x' }, accepts };
      res.statusCode = 402;
      res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
      res.end(JSON.stringify(challenge));
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/paid`));
    server.unref();
  });
}
const safeFetch = createSafeFetch({ allowPrivate: true });
const codes = (r) => r.reasons.map((x) => x.code);
const opts = { safeFetch, payeeCheck: false, payeeName: false };

test('preflight: EURAU-only seller is priced_in_other_currency (EUR 0.01), not unknown_asset', async () => {
  const r = await preflight(await seller([option('0x4933A85b5b5466Fbaf179F72D3DE273c287EC2c2', '10000', 'AllUnity EUR')]), opts);
  assert.ok(!codes(r).includes('unknown_asset'), JSON.stringify(r.reasons));
  const reason = r.reasons.find((x) => x.code === 'priced_in_other_currency');
  assert.ok(reason, JSON.stringify(r.reasons));
  assert.match(reason.message, /Priced in EURAU \(€0\.01, a euro stablecoin on Base\), not in dollars/);
  assert.deepEqual([r.options[0].asset_symbol, r.options[0].currency, r.options[0].amount_in_currency, r.options[0].usd], ['EURAU', 'EUR', 0.01, null]);
});

test('preflight: CHFAU names its currency; an unknown token stays unknown_asset', async () => {
  const chf = await preflight(await seller([option('0xBD4DfC058eb95b8De5ceAF39966A1a70F5556F78', '50000', 'AllUnity CHF')]), opts);
  assert.match(chf.reasons.find((x) => x.code === 'priced_in_other_currency').message, /CHFAU \(CHF 0\.05, a Swiss franc stablecoin/);
  const unknown = await preflight(await seller([option('0x1111111111111111111111111111111111111111', '10000', 'X')]), opts);
  assert.ok(codes(unknown).includes('unknown_asset'));
  assert.ok(!codes(unknown).includes('priced_in_other_currency'));
});

test('preflight: next to a USDC option, the euro option does not trigger the caution', async () => {
  const r = await preflight(await seller([
    option('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', '10000', 'USD Coin'),
    option('0x4933A85b5b5466Fbaf179F72D3DE273c287EC2c2', '10000', 'AllUnity EUR'),
  ]), opts);
  assert.ok(!codes(r).includes('priced_in_other_currency'));
  assert.ok(!codes(r).includes('unknown_asset'));
});
