// Partner API keys (lib/partner-keys.js): a marketplace that bills its own buyers (Orthogonal) calls a paid route with
// its key instead of an x402 payment, at the route's own price.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { partnerKeys, parsePartnerKeys } = require('../lib/partner-keys');

const KEY = 'orth_test_key_0123456789abcdef';

test('parse and middleware: a good key skips the paywall, a wrong key is 401, credits and payments go their own way', () => {
  assert.deepEqual(parsePartnerKeys(`orthogonal=${KEY}, x=short`).map((p) => p.name), ['orthogonal']);
  const mw = partnerKeys({ value: `orthogonal=${KEY}`, priceOf: () => 0.001 });
  const run = (headers) => { const req = { method: 'GET', path: '/api/v1/preflight', headers }; const res = { statusCode: 200, set() { return this; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } }; let next = false; mw(req, res, () => { next = true; }); return { req, res, next }; };
  let r = run({ 'x-api-key': KEY });
  assert.equal(r.next, true);
  assert.deepEqual(r.req.fizzlCredits, { partner: 'orthogonal', usd: 0.001, cost: 0 });
  r = run({ 'x-api-key': `${KEY}x` });
  assert.equal(r.res.statusCode, 401);
  for (const other of [{ 'x-credit-key': 'c', 'x-api-key': KEY }, { 'x-fizzl-pass': 'p', 'x-api-key': KEY }, { 'payment-signature': 's', 'x-api-key': KEY }]) {
    r = run(other);
    assert.equal(r.next, true);
    assert.equal(r.req.fizzlCredits, undefined);
  }
});

test('Doctor: the partner key pays a preflight; a wrong key is refused; without a key the 402', async (t) => {
  const servers = [];
  t.after(() => servers.forEach((s) => s.close()));
  const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
  const facilitatorUrl = await listen((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(req.url.endsWith('/supported') ? { kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }], extensions: [], signers: {} } : { isValid: false })); });
  const target = await listen((_q, r) => { r.statusCode = 200; r.end('{}'); });
  const { createApp } = require('../server');
  const env = { USAGE_LOG_TOKEN: '', PARTNER_API_KEYS: `orthogonal=${KEY}`, AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25', FACILITATOR_URL: facilitatorUrl, DOCTOR_WARM_BAZAAR_INDEX: '0' };
  const app = createApp({ allowPrivate: true, env, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, usageReader: { load: async () => ({ events: [] }) } });
  const base = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
  const url = `${base}/api/v1/preflight?url=${encodeURIComponent(`${target}/paid`)}`;
  const keyed = await fetch(url, { headers: { 'x-api-key': KEY } });
  assert.equal(keyed.status, 200);
  const body = await keyed.json();
  assert.ok(body && typeof body === 'object' && Object.keys(body).length > 0);
  assert.equal((await fetch(url, { headers: { 'x-api-key': `${KEY}-wrong` } })).status, 401);
  assert.equal((await fetch(url)).status, 402);
});
