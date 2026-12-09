'use strict';
// Prepaid credit keys over MCP (lib/mcp.js + lib/credits.js): x-credit-key, or Authorization: Bearer xdc_… (what a
// Claude Managed Agents vault credential sends). Paid from the credits with no x402 payment; a key that can't pay is
// refused with the reason and never charged; any other Bearer token gets the normal payment request.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createApp } = require('../server');
const credits = require('../lib/credits');
const { creditKeyOf } = require('../lib/mcp');

const BASE = 'eip155:8453';
const PAY_TO = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const servers = [];
const listen = (h) => new Promise((ok) => { const s = http.createServer(h).listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
const json = (res, v) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
test.after(() => servers.forEach((s) => s.close()));

const state = { settle: 0 };
let api;
let target;
let store;
test.before(async () => {
  const facilitator = await listen((req, res) => {
    if (req.url.endsWith('/supported')) return json(res, { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} });
    if (req.url.endsWith('/settle')) state.settle++;
    return json(res, { isValid: false });
  });
  target = await listen((_req, res) => {
    const ch = { x402Version: 2, accepts: [{ scheme: 'exact', network: BASE, amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
    res.statusCode = 402; res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(ch)).toString('base64')); json(res, ch);
  });
  store = credits.memoryStore();
  const app = createApp({ allowPrivate: true, env: { AGENT_PAYOUT_WALLET: PAY_TO, FACILITATOR_URL: facilitator }, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, creditStore: store, vaultStore: null });
  api = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
});

async function clientWith(headers) {
  const client = new Client({ name: 'credit-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`), { requestInit: { headers } }));
  return client;
}

test('credit key: which header counts', () => {
  const key = credits.newKey();
  assert.equal(creditKeyOf({ headers: { authorization: `Bearer ${key}` } }), key);
  assert.equal(creditKeyOf({ headers: { 'x-credit-key': key } }), key);
  assert.equal(creditKeyOf({ headers: { 'x-credit-key': 'nope' } }), 'nope', 'a bad x-credit-key is refused later, not ignored');
  assert.equal(creditKeyOf({ headers: { authorization: 'Bearer some-partner-or-oauth-token' } }), null);
  assert.equal(creditKeyOf({ headers: {} }), null);
});

test('credit key as Bearer pays a paid tool from credits, without an x402 payment; too few credits is refused', async () => {
  const key = credits.newKey();
  await store.issue(credits.hashKey(key), 12, 1);
  const client = await clientWith({ authorization: `Bearer ${key}` });
  const settled = state.settle;
  const r = await client.callTool({ name: 'x402_diagnose', arguments: { url: target } });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.deepEqual(r._meta['fizzl/credits'], { paid: true, credits: 10, credits_remaining: 2 });
  assert.equal(state.settle, settled, 'no payment');
  const again = await client.callTool({ name: 'x402_diagnose', arguments: { url: target } });
  assert.ok(again.isError);
  assert.match(again.content[0].text, /2 credits left; this call costs 10\. Nothing was charged/);
  assert.equal((await store.balance(credits.hashKey(key))).credits, 2);
  await client.close();
});

test('credit key: unknown and malformed keys are refused; other Bearer tokens get the payment request', async () => {
  const unknown = await clientWith({ authorization: `Bearer ${credits.newKey()}` });
  const u = await unknown.callTool({ name: 'x402_diagnose', arguments: { url: target } });
  assert.ok(u.isError);
  assert.match(u.content[0].text, /no credits/);
  await unknown.close();
  const bad = await clientWith({ 'x-credit-key': 'not-a-key' });
  const b = await bad.callTool({ name: 'x402_diagnose', arguments: { url: target } });
  assert.match(b.content[0].text, /not an x402 Doctor credit key/);
  await bad.close();
  const other = await clientWith({ authorization: 'Bearer not-a-credit-key-at-all' });
  const o = await other.callTool({ name: 'x402_diagnose', arguments: { url: target } });
  assert.ok(o.isError);
  assert.equal(o._meta?.['fizzl/credits'], undefined);
  assert.ok(o.structuredContent?.accepts?.length || /402|payment/i.test(JSON.stringify(o)), 'the payment requirement');
  await other.close();
});
