// The general JSON limit is 4 kB. A route that promises more (100 URLs, a 16 kB example body, a whole payment header)
// reads its own body: here every one of them gets a request above 4 kB and answers it, and still refuses one that is
// too large for that route.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createTrustIndex } = require('../lib/trust-index');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createApp } = require('../server.js');

const KB = 1024;
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s)); });
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;

async function start(t, opts = {}) {
  const server = await listen(createApp({
    env: {},
    allowPrivate: true,
    status: { snapshot: async () => ({}) },
    cdpValidate: null,
    trustIndex: createTrustIndex({ url: 'http://index.test', categoriesUrl: 'http://cat.test', fetchImpl: async () => new Response(JSON.stringify({ updated: '2026-10-14T01:00:00Z', days: ['2026-10-14'], resources: {} })) }),
    executive: { ready: Promise.resolve(), enabled: true, authorized: (h) => h === 'Bearer yes', sign: async (r) => ({ status: 200, got: r.note.length }), status: async () => ({}) },
    ...opts,
  }));
  t.after(() => server.close());
  return async (route, body, headers = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(urlOf(server) + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: text });
    return { status: res.status, json: await res.json().catch(() => null), size: Buffer.byteLength(text) };
  };
}

test('trust batch: 100 ordinary URLs', async (t) => {
  const post = await start(t);
  const urls = Array.from({ length: 100 }, (_, i) => `https://api${i}.example/v1/some/ordinary/x402/endpoint-${i}?city=amsterdam`);
  for (const route of ['/api/trust/batch', '/api/trust/batch/', '/API/trust/batch']) {
    const res = await post(route, { urls });
    assert.ok(res.size > 4 * KB);
    assert.equal(res.status, 200, route);
    assert.equal(res.json.results.length, 100);
  }
  assert.equal((await post('/api/trust/batch', { urls, more: 'x'.repeat(64 * KB) })).status, 413);
});

test('diagnose: an example body of 16 kB reaches the endpoint, a larger one is named', async (t) => {
  const seen = [];
  const seller = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push(body.length);
    res.writeHead(402, { 'content-type': 'application/json' }).end(JSON.stringify({ x402Version: 1, accepts: [] }));
  });
  t.after(() => seller.close());
  const post = await start(t, { safeFetch: createSafeFetch({ allowPrivate: true }) });
  const body = { text: '"'.repeat(8000) }; // each quote takes two characters: just under 16 kB
  const ok = await post('/api/diagnose', { url: `${urlOf(seller)}/paid`, method: 'POST', body: JSON.stringify(body) });
  assert.equal(ok.status, 200);
  assert.ok(seen.includes(JSON.stringify(body).length), `the endpoint got the whole example (${seen})`);
  const large = await post('/api/diagnose', { url: `${urlOf(seller)}/paid`, body: { text: 'x'.repeat(17 * KB) } });
  assert.equal(large.status, 400);
  assert.match(large.json.error, /max 16 KB/);
  assert.equal((await post('/api/diagnose', { url: 'x'.repeat(65 * KB) })).status, 413);
});

test('settlement: a header above 4 kB is read', async (t) => {
  const post = await start(t);
  const res = await post('/api/settlement', { header: 'x'.repeat(8 * KB) });
  assert.equal(res.status, 400);
  assert.doesNotMatch(res.json.error, /too large|Send \{/);
  assert.equal((await post('/api/settlement', { header: 'x'.repeat(33 * KB) })).status, 413);
});

test('executive sign: 16 kB, and nothing is read without the token', async (t) => {
  const post = await start(t);
  const auth = { authorization: 'Bearer yes' };
  const res = await post('/api/v1/executive/sign', { note: 'x'.repeat(10 * KB) }, auth);
  assert.deepEqual([res.status, res.json.got], [200, 10 * KB]);
  assert.equal((await post('/api/v1/executive/sign', { note: 'x'.repeat(17 * KB) }, auth)).status, 413);
  assert.equal((await post('/api/v1/executive/sign', { note: 'x'.repeat(17 * KB) })).status, 401);
});

test('Concordium seller, destinations and badge: their largest valid request is read', async (t) => {
  const post = await start(t);
  // Every one ends in a mistake that only its own route can name, so nothing is looked up.
  const long = 'a'.repeat(200);
  const seller = await post('/api/v1/concordium/seller', { url: `https://s.example/${'p'.repeat(1900)}`, accepts: [...Array(9).fill({ network: long, payTo: long, asset: long }), { network: long }] });
  assert.ok(seller.size > 4 * KB);
  assert.deepEqual([seller.status, seller.json.error], [400, 'each payment option needs network and payTo (strings), asset optional']);
  const destinations = await post('/api/v1/concordium/destinations', { urls: [...Array.from({ length: 9 }, (_, i) => `https://s${i}.example/${'p'.repeat(1900)}`), 'ftp://x'] });
  assert.deepEqual([destinations.status, destinations.json.error], [400, 'each url must be an http or https URL']);
  const badge = await post('/api/v1/concordium/badge', { mandate: { text: 'x'.repeat(8000) } });
  assert.equal(badge.status, 400);
  assert.match(badge.json.error, /^badge/);
  for (const [route, size] of [['seller', 17], ['destinations', 33], ['badge', 17]]) assert.equal((await post(`/api/v1/concordium/${route}`, { x: 'x'.repeat(size * KB) })).status, 413, route);
});

test('the rate limit comes before the body: an oversized request over the limit is a 429', async (t) => {
  const max = 10; // trust batch has a limit of its own, 10 a minute; three of the routes allow six times this
  const post = await start(t, { rateLimit: { windowMs: 60_000, max } });
  const auth = { authorization: 'Bearer yes' };
  const large = 'x'.repeat(65 * KB);
  for (const [route, times] of [['/api/diagnose', 1], ['/api/settlement', 1], ['/api/trust/batch', 1], ['/api/v1/executive/sign', 1], ['/api/v1/concordium/seller', 6], ['/api/v1/concordium/destinations', 1], ['/api/v1/concordium/badge', 6]]) {
    for (let i = 0; i < max * times; i++) await post(route, {}, auth);
    assert.equal((await post(route, { x: large }, auth)).status, 429, route);
  }
});

test('JSON nested thousands deep is refused, not an internal error', async (t) => {
  const post = await start(t);
  const deep = '['.repeat(20_000) + ']'.repeat(20_000);
  const diagnose = await post('/api/diagnose', `{"url":"https://a.example/paid","body":${deep}}`);
  assert.deepEqual([diagnose.status, diagnose.json.error], [400, 'body is nested too deeply']);
  const batch = await post('/api/trust/batch', `{"urls":[${deep},{"toString":1,"valueOf":1},"https://a.example/paid"]}`);
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.json.results.map((r) => r.error ?? r.found), ['not a valid URL', 'not a valid URL', false]);
});

test('every other route keeps the 4 kB limit', async (t) => {
  const post = await start(t);
  for (const route of ['/api/trust/submit', '/api/payer-check', '/api/v1/concordium/cards']) assert.equal((await post(route, { url: 'x'.repeat(5 * KB) })).status, 413, route);
});

test('a route with a limit of its own above 4 kB is on the list that skips the general one', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const [before, after] = source.split('const smallJson = ');
  const list = before.slice(before.lastIndexOf('app.post([')).match(/'\/api[^']*'/g).map((s) => s.slice(1, -1)).sort();
  const own = [...after.matchAll(/app\.post\('([^']+)'.*express\.json\(\{ limit: '(\d+)kb' \}\)/g)].filter((m) => Number(m[2]) > 4).map((m) => m[1]).sort();
  // An x402 Forge tool's body is read in the paid router, before the payment id (lib/forge-resale.js, MAX_BODY).
  const inRouter = ['/api/v1/tool/:slug'];
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'forge-resale.js'), 'utf8'), /const MAX_BODY = '256kb';/);
  assert.deepEqual(own, list.filter((r) => !inRouter.includes(r)));
});
