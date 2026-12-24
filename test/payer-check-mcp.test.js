'use strict';
// The payer cluster check as the paid MCP tool x402_payer_check (lib/mcp.js): the same lookup as
// GET /api/v1/payer-cluster, $0.005, paid in the call or with a credit key; bad input and a chain failure cost nothing.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createApp } = require('../server');
const credits = require('../lib/credits');

const BASE = 'eip155:8453';
const PAY_TO = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const W = '0x3a5db87d8fcf46cca13bd7155982a32e2e24b2b0';
const servers = [];
const json = (res, v) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
const listen = (h) => new Promise((ok) => { const s = http.createServer(h).listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
test.after(() => servers.forEach((s) => s.close()));

let api;
let store;
const lookups = [];
let failNext = false;
test.before(async () => {
  const facilitator = await listen((req, res) => {
    if (req.url.endsWith('/supported')) return json(res, { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} });
    return json(res, { isValid: false });
  });
  const payerCluster = {
    lookup: async (address, opts) => {
      lookups.push({ address, network: opts && opts.network });
      if (failNext) { failNext = false; throw Object.assign(new Error('Base RPC unreachable (timeout)'), { statusCode: 503, code: 'chain_unavailable' }); }
      return { address, network: BASE, verdict: 'caution', reasons: ['small_funding_from_busy_wallet'], funder: { address: '0x6ab0bc1d16a9d59504cfa858def210f9ddadd53d', kind: 'eoa', sent_txs: 498 }, cluster: { same_funder_asked: 1 }, sanctions_screen: 'done' };
    },
  };
  store = credits.memoryStore();
  const app = createApp({ allowPrivate: true, env: { AGENT_PAYOUT_WALLET: PAY_TO, FACILITATOR_URL: facilitator, DOCTOR_WARM_BAZAAR_INDEX: '0' }, bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) }, creditStore: store, vaultStore: null, payerCluster });
  api = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
});

async function clientWith(headers = {}, path = '/mcp') {
  const client = new Client({ name: 'payer-check-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${api}${path}`), { requestInit: { headers } }));
  return client;
}

test('x402_payer_check is listed as a paid tool ($0.005), with an address input; not on /mcp/free', async () => {
  const c = await clientWith();
  const { tools } = await c.listTools();
  const t = tools.find((x) => x.name === 'x402_payer_check');
  assert.ok(t, 'listed');
  assert.equal(t._meta['eu.fizzl/price'].paid, true);
  assert.equal(t._meta['eu.fizzl/price'].amount_usd, 0.005);
  assert.deepEqual(t.inputSchema.required, ['address']);
  assert.match(t.description, /Base only/);
  assert.match(t.outputSchema.properties.sanctions_list.description, /old/);
  await c.close();
  const free = await clientWith({}, '/mcp/free');
  assert.ok(!(await free.listTools()).tools.some((x) => x.name === 'x402_payer_check'));
  await free.close();
});

test('with a credit key: the verdict, paid from credits; bad input and a chain failure cost nothing', async () => {
  const key = credits.newKey();
  await store.issue(credits.hashKey(key), 100, 1);
  const c = await clientWith({ 'x-credit-key': key });
  const cost = Math.round(0.005 / credits.CREDIT_USD);
  assert.equal(cost, 5, '$0.005 is 5 credits');

  const bad = await c.callTool({ name: 'x402_payer_check', arguments: { address: '0x123' } });
  assert.ok(bad.isError);
  assert.equal((await store.balance(credits.hashKey(key))).credits, 100, 'bad input: nothing taken');
  const solana = await c.callTool({ name: 'x402_payer_check', arguments: { address: W, network: 'solana' } });
  assert.ok(solana.isError);
  assert.equal(lookups.length, 0, 'no lookup for bad input');

  const ok = await c.callTool({ name: 'x402_payer_check', arguments: { address: W } });
  assert.ok(!ok.isError, JSON.stringify(ok));
  const body = ok.structuredContent || JSON.parse(ok.content[0].text);
  assert.equal(body.verdict, 'caution');
  assert.deepEqual(lookups.at(-1), { address: W, network: BASE });
  assert.deepEqual(ok._meta['fizzl/credits'], { paid: true, credits: cost, credits_remaining: 100 - cost });

  failNext = true;
  const down = await c.callTool({ name: 'x402_payer_check', arguments: { address: W } });
  assert.ok(down.isError);
  assert.match(down.content[0].text, /given back/);
  assert.equal((await store.balance(credits.hashKey(key))).credits, 100 - cost, 'chain failure: credits given back');
  await c.close();
});

test('without payment or credits: the payment request, no lookup', async () => {
  const before = lookups.length;
  const c = await clientWith();
  const r = await c.callTool({ name: 'x402_payer_check', arguments: { address: W } });
  assert.ok(r.isError);
  assert.ok(r.structuredContent?.accepts?.length || /402|payment/i.test(JSON.stringify(r)), 'the payment requirement');
  assert.equal(lookups.length, before);
  await c.close();
});
