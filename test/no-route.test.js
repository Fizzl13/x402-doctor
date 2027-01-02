// lib/no-route.js (JSON for a wrong method or an unknown path under /api/) and the addresses refused before the 402.
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createApp } = require('../server');
const { noApiRoute, methodsOf } = require('../lib/no-route');
const { createSafeFetch } = require('../lib/safe-fetch');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const BASE = 'eip155:8453';
const servers = [], paid = [];
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
test.after(() => servers.forEach((s) => s.close()));

let api, app;
test.before(async () => {
  const facilitator = await listen((req, res) => {
    if (!req.url.endsWith('/supported')) paid.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: BASE }], extensions: [], signers: {} }));
  });
  app = createApp({
    env: { AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25', FACILITATOR_URL: facilitator, RECEIPT_SIGNER_SECRET: 'no-route-test-secret-long-enough-0123456789', DOCTOR_WARM_BAZAAR_INDEX: '0' },
    bazaarIndex: { lookup: async () => ({ resource: false, origin: false }) },
    trustIndex: { lookup: async () => null, seller: async () => null, refresh: async () => {}, summary: () => ({ latest: {} }) },
  });
  api = await listen(app);
});

const ask = async (path, method = 'GET', body) => {
  const res = await fetch(api + path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, allow: res.headers.get('allow'), type: res.headers.get('content-type') || '', text, json: () => JSON.parse(text) };
};

test('a wrong method under /api/ is a JSON 405 with Allow, the list Express gives to OPTIONS', async () => {
  for (const [method, path] of [['POST', '/api/v1/diagnose'], ['PUT', '/api/v1/preflight'], ['DELETE', '/api/v1/fix'], ['POST', '/api/v1/payer-cluster'], ['GET', '/api/v1/verify'], ['DELETE', '/api/v1/tool/a2a-card-check'], ['PUT', '/api/v1/rob'], ['POST', '/api/v1/diagnose/']]) {
    const res = await ask(path, method, method === 'GET' ? undefined : {}), options = await ask(path, 'OPTIONS'), known = options.allow;
    assert.equal(options.status, 200, `OPTIONS ${path} stays Express's own answer`);
    assert.equal(res.status, 405, `${method} ${path}`);
    assert.match(res.type, /^application\/json/);
    assert.ok(known, path);
    assert.deepEqual(res.allow.split(', ').sort(), known.split(/, ?/).sort(), path);
    assert.deepEqual(res.json().allow, res.allow.split(', '));
    assert.match(res.json().error, new RegExp(`, not ${method}$`));
  }
  assert.equal((await ask('/api/v1/verify')).allow, 'POST');
  assert.equal((await ask('/api/v1/nothing', 'OPTIONS')).status, 404);
  assert.equal((await ask('/api/v1/diagnose', 'POST', {})).allow, 'GET, HEAD');
  assert.match((await ask('/api/v1/rob', 'DELETE', {})).json().error, /takes GET or POST, not DELETE/);
});

test('an unknown path under /api/ is a JSON 404; pages keep their own; routes that exist answer as before', async () => {
  for (const path of ['/api/v1/nothing', '/api/', '/api/v1/diagnose/more', '/api/v1/%E0%A4%A']) {
    const res = await ask(path);
    assert.ok(res.status === 404 || (path.includes('%E0') && res.status === 400), `${path} ${res.status}`);
    assert.equal(res.allow, null);
    if (res.status === 404) assert.deepEqual(res.json(), { error: 'no such route', openapi: '/openapi.json' });
  }
  assert.match((await ask('/no-such-page')).type, /^text\/html/);
  assert.equal((await ask('/no-such-page')).status, 404);
  assert.equal((await ask('/api/health')).status, 200);
  assert.equal((await ask('/api/v1/diagnose', 'HEAD')).status, 402);
  assert.deepEqual((await ask('/api/v1/verify', 'POST', {})).json(), { valid: false, reason: 'no receipt.signature in the body' });
});

test('a route that steps aside, one that takes every method and one in a mounted router', async () => {
  const small = express(), inner = express.Router();
  small.get('/api/off', (_req, _res, next) => next());
  small.all('/api/any', (_req, _res, next) => next());
  inner.post('/thing/:id', (_req, res) => res.json({}));
  small.use('/api/in', inner);
  small.use(noApiRoute(small));
  const at = await listen(small), status = async (path, method) => { const r = await fetch(at + path, { method }); await r.text(); return [r.status, r.headers.get('allow')]; };
  assert.deepEqual(await status('/api/off', 'GET'), [404, null], 'the route exists for GET and did not answer: no 405 that says "use GET"');
  assert.deepEqual(await status('/api/off', 'HEAD'), [404, null]);
  assert.deepEqual(await status('/api/off', 'POST'), [405, 'GET, HEAD']);
  assert.deepEqual(await status('/api/any', 'PATCH'), [404, null]);
  assert.deepEqual(await status('/api/in/thing/7', 'GET'), [405, 'POST']);
  assert.deepEqual(await status('/api/in/thing', 'GET'), [404, null]);
  assert.deepEqual([...methodsOf(small._router.stack, '/api/in/thing/7')], ['POST']);
});

const LOCAL = ['http://127.0.0.1/', 'https://127.0.0.1:8080/paid', 'http://localhost/', 'http://LOCALHOST./x', 'http://app.localhost/', 'http://metadata.google.internal/', 'http://10.1.2.3/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'http://0x7f.1/'];
test('a local address is a 400 before the 402, on every route that takes an address; public ones and the bare route are not', async () => {
  for (const route of ['/api/v1/diagnose', '/api/v1/preflight', '/api/v1/preflight/deep', '/api/v1/fix', '/api/v1/preflight/batch']) {
    for (const url of LOCAL) {
      const res = await ask(`${route}?url=${encodeURIComponent(url)}`);
      assert.equal(res.status, 400, `${route} ${url}`);
      assert.match(res.json().error, /is a local\/internal address; only public endpoints can be checked$/);
    }
    for (const url of ['https://api.example.com/paid', 'https://8.8.8.8/', 'https://localhost.example.com/', 'https://internal.example.com/']) assert.equal((await ask(`${route}?url=${encodeURIComponent(url)}`)).status, 402, `${route} ${url}`);
    assert.equal((await ask(route)).status, 402, `${route} without an address still shows its price: indexers register it that way`);
    assert.equal((await ask(`${route}?url=`)).status, 402);
  }
  const batch = await ask('/api/v1/preflight/batch?url=https://api.example.com/a&url=http://10.0.0.8/b');
  assert.equal(batch.status, 400);
  assert.match(batch.json().error, /^url http:\/\/10\.0\.0\.8\/b is a local/);
  assert.deepEqual(paid, [], 'the payment processor was never asked anything');
});

test('the same over MCP, free and paid tools, before the payment step', async () => {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`)));
  for (const [name, args] of [['x402_quick_check', { url: LOCAL[0] }], ['x402_preflight', { url: LOCAL[0] }], ['x402_diagnose', { url: LOCAL[8] }], ['x402_preflight_batch', { urls: ['https://api.example.com/a', LOCAL[7]] }]]) {
    const out = await client.callTool({ name, arguments: args });
    assert.ok(out.isError, name);
    assert.match(out.content[0].text, /local\/internal address; only public endpoints/, name);
    assert.ok(!out.structuredContent?.accepts, `${name}: no price asked`);
  }
  const open = await client.callTool({ name: 'x402_preflight', arguments: { url: 'https://api.example.com/a' } });
  assert.ok(open.structuredContent?.accepts?.length, 'a public address gets the price');
  await client.close();
});

test('safeFetch.isLocal: off where local sellers are allowed (tests, the command line)', () => {
  const url = new URL('http://127.0.0.1/');
  assert.equal(createSafeFetch().isLocal(url), true);
  assert.equal(createSafeFetch({ allowPrivate: true }).isLocal(url), false);
  assert.equal(createSafeFetch().isLocal(new URL('https://1.1.1.1/')), false);
});

test('openapi.json has the free receipt check', async () => {
  const spec = (await ask('/openapi.json')).json(), verify = spec.paths['/api/v1/verify'].post;
  assert.deepEqual(verify.security, []);
  assert.deepEqual(Object.keys(verify.requestBody.content['application/json'].schema.properties), ['response', 'route', 'input']);
  assert.ok(!('x-payment-info' in verify));
});

test('/.well-known/x402 points to the free list of Forge tools', async () => {
  const known = (await ask('/.well-known/x402')).json(), spec = (await ask('/openapi.json')).json();
  assert.ok(spec.paths['/api/v1/tools']);
  assert.equal(known.tools, `${api}/api/v1/tools`);
  assert.ok(known.resources.every((r) => !r.url.includes('/api/v1/tool')), 'resources holds the checks, each payable as it stands');
});

test('the routes that need https refuse a local address before the price too', async () => {
  for (const route of ['/api/v1/delivery-check', '/api/v1/pay-once/look']) {
    const res = await ask(`${route}?url=${encodeURIComponent('https://127.0.0.1/paid')}`);
    assert.ok(res.status === 400 || (res.status === 200 && res.json().ready === false), `${route} ${res.status} ${res.text.slice(0, 200)}`);
  }
});
