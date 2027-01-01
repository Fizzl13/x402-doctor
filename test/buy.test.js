// Fizzl Buy (buy-server.js, lib/buy/*): candidates from the catalog search, the request filled in, the purchase with
// its preflight, budget, wallet and answer check, falling back to the next candidate, and the server's routes. No
// real payment: a local seller answers the preflight's 402, and payFetch is a fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { notePayment } = require('../lib/spot-wallet');
const { candidatesFor, searchQuery, leftOut } = require('../lib/buy/search');
const { createFiller, requestOf } = require('../lib/buy/fill');
const { buy, createBudget, BuyError } = require('../lib/buy/purchase');
const { createStrikes } = require('../lib/buy/strikes');
const { createBuyApp, routesFor, networksText } = require('../buy-server');
const { createSafeFetch } = require('../lib/safe-fetch');
const { createSanctions } = require('../lib/sanctions');
const { paymentKey } = require('../lib/buy/once');
const { spentByOthers } = require('../lib/buy/spent-log');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const servers = [];
test.after(() => servers.forEach((s) => s.close()));

// A seller whose every path answers a 402 for amount (atomic USDC on Base) without a payment.
// other: an address the 402's body names and its header doesn't (a caution). refusals: an array; with it the 402 names a refusal url on the seller and every POST there lands in it.
function seller(amount = '2000', { refusals = null, other = null } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (refusals && req.method === 'POST' && req.url === '/.well-known/x402-refusal') {
        let raw = '';
        for await (const c of req) raw += c;
        refusals.push(JSON.parse(raw));
        res.statusCode = 204;
        return res.end();
      }
      const challenge = { x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}`, description: 'weather', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount, asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }], ...(refusals ? { extensions: { refusal: { info: { url: `http://${req.headers.host}/.well-known/x402-refusal`, version: '0.4-draft' } } } } : {}) };
      res.statusCode = 402;
      res.setHeader('content-type', 'application/json');
      res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
      res.end(JSON.stringify(other ? { ...challenge, accepts: [{ ...challenge.accepts[0], payTo: other }] } : challenge));
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}

const result = (url, { usd = 0.002, relevance = 0.95, days = 30, ratio = 1, method = 'GET', example = { place: 'London', days: 3 } } = {}) => ({ url, host: new URL(url).host, description: `weather at ${url}`, method, example, prices: [{ network: 'Base', usd }], relevance, record: { days, payableDays: Math.round(days * ratio), ratio } });
const searchFetch = (results, calls = []) => async (url) => { calls.push(String(url)); return Response.json({ query: 'x', results }); };

test('search: a web or e-mail address in the need is searched as the kind of thing it is', async () => {
  assert.equal(searchQuery('is google.com up'), 'is the website up');
  assert.equal(searchQuery('check https://fizzl.eu/tools?x=1 for broken links'), 'check the website for broken links');
  assert.equal(searchQuery('is www.example.org down right now'), 'is the website down right now');
  assert.equal(searchQuery('validate frits@example.com'), 'validate an e-mail address');
  assert.equal(searchQuery('BTC price in USD'), 'BTC price in USD', 'no address: unchanged');
  assert.equal(searchQuery('weather in St. Louis tomorrow'), 'weather in St. Louis tomorrow', 'a dot in a name is not an address');
  const calls = [];
  await candidatesFor('is google.com up', { capUsd: 0.01, fetch: searchFetch([], calls) });
  assert.equal(new URL(calls[0]).searchParams.get('net'), 'Base', 'a name the search knows');
  assert.match(calls[0], /q=is\+the\+website\+up&/);
});

test('search: only what may be bought, best first; the search URL carries the need and the cap', async () => {
  const calls = [];
  const out = await candidatesFor('weather amsterdam', { capUsd: 0.01, fetch: searchFetch([
    result('https://a.test/w', { relevance: 0.9, usd: 0.005 }),
    result('https://b.test/w', { relevance: 0.99, ratio: 0.9 }),
    result('https://c.test/w', { relevance: 0.99, ratio: 1, usd: 0.003 }),
    result('https://d.test/w', { usd: 0.02 }),
    result('https://e.test/w', { days: 2 }),
    result('https://f.test/w', { ratio: 0.5 }),
    result('https://g.test/w', { relevance: 0.3 }),
    result('https://buy.fizzl.eu/v1/buy'),
    { ...result('https://h.test/w'), prices: [{ network: 'Solana', usd: 0.001 }] },
  ], calls) });
  assert.deepEqual(out.map((c) => c.url), ['https://c.test/w', 'https://b.test/w', 'https://a.test/w']);
  assert.deepEqual(out[0], { url: 'https://c.test/w', method: 'GET', description: 'weather at https://c.test/w', example: { place: 'London', days: 3 }, example_in: 'query', price_usd: 0.003, relevance: 0.99, record: { days: 30, payableDays: 30, ratio: 1 } });
  assert.match(calls[0], /q=weather\+amsterdam&max=0\.01&net=Base/);
  assert.equal(leftOut(result('https://d.test/w', { usd: 0.02 }), 0.01), 'price $0.02 above the cap of $0.01');
  await assert.rejects(candidatesFor('x', { capUsd: 0.01, fetch: async () => new Response('', { status: 500 }) }), (e) => e.status === 503);
  // A slow or failing search gets one more try; a 4xx doesn't; after two failures a 503 that says what happened.
  let n = 0;
  const flaky = async () => { n++; if (n === 1) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); return Response.json({ results: [] }); };
  assert.deepEqual(await candidatesFor('x', { capUsd: 0.01, fetch: flaky }), []);
  assert.equal(n, 2);
  n = 0;
  await assert.rejects(candidatesFor('x', { capUsd: 0.01, fetch: async () => { n++; return new Response('', { status: 400 }); } }), (e) => e.status === 503 && /HTTP 400/.test(e.message));
  assert.equal(n, 1, 'no retry on a 4xx');
  await assert.rejects(candidatesFor('x', { capUsd: 0.01, fetch: async () => { throw new TypeError('fetch failed'); } }), (e) => e.status === 503 && /fetch failed.*Nothing was charged/.test(e.message));
});

test('fill: Claude answers the input; path parameters into the path, the rest into the query or the body', async () => {
  assert.deepEqual(requestOf({ url: 'https://a.test/w/:city', method: 'GET' }, { city: 'Amsterdam', days: 2 }), { method: 'GET', url: 'https://a.test/w/Amsterdam?days=2', body: undefined });
  assert.deepEqual(requestOf({ url: 'https://a.test/w', method: 'POST' }, { place: 'Amsterdam' }), { method: 'POST', url: 'https://a.test/w', body: '{"place":"Amsterdam"}' });
  assert.equal(requestOf({ url: 'https://a.test/p/{symbol}' }, {}), null);
  const claude = (answer) => async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(JSON.parse(body.messages[0].content).api.example_input.place, 'London');
    return Response.json({ content: [{ type: 'text', text: typeof answer === 'string' ? answer : JSON.stringify(answer) }] });
  };
  const c = { url: 'https://a.test/w', method: 'GET', description: 'weather', example: { place: 'London', days: 3 } };
  const ok = await createFiller({ apiKey: 'k', fetch: claude({ fits: true, input: { place: 'Amsterdam', days: 2 }, reason: 'weather for a place' }) }).fill('weather Amsterdam tomorrow', c);
  assert.deepEqual(ok.request, { method: 'GET', url: 'https://a.test/w?place=Amsterdam&days=2', body: undefined });
  assert.equal((await createFiller({ apiKey: 'k', fetch: claude({ fits: false, reason: 'a stock API' }) }).fill('weather', c)).reason, 'a stock API');
  assert.equal((await createFiller({ apiKey: 'k', fetch: claude('no json here') }).fill('weather', c)).fits, false);
  assert.match((await createFiller({ apiKey: '' }).fill('weather', c)).reason, /not set up/);
});

test('budget: per UTC day, rolling over at midnight', () => {
  let t = Date.parse('2026-10-23T10:00:00Z');
  const b = createBudget({ dailyUsd: 0.01, now: () => t });
  b.add(0.004);
  assert.equal(b.left(), 0.006);
  t = Date.parse('2026-10-24T00:00:01Z');
  assert.equal(b.left(), 0.01);
});

async function deps({ results, answers = [], checks = [], balance = 5_000_000, dailyUsd = 5 }) {
  const paid = [];
  const payFetch = async (url, init) => {
    notePayment({ name: 'payment-signature', value: 'signed' }); // as the real wallet does
    paid.push({ url, method: init.method, body: init.body });
    const a = answers[paid.length - 1] ?? { status: 200, body: { temp_c: 11 } };
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
  };
  let n = 0;
  const answerCheck = { enabled: true, check: async () => checks[n++] ?? { delivered: { verdict: 'yes', decidedBy: 'jev' }, injection: { flagged: false } } };
  const fill = async (_need, c) => ({ fits: true, request: { method: 'GET', url: `${c.url}?place=Amsterdam`, body: undefined }, input: { place: 'Amsterdam' } });
  return { paid, d: { fill, payFetch, balance: async () => balance, budget: createBudget({ dailyUsd }), answerCheck, safeFetch: createSafeFetch({ allowPrivate: true }), capUsd: 0.01, fetch: searchFetch(results) } };
}

test('purchase: the first candidate that delivers; a bad answer moves on to the next', async () => {
  const a = await seller();
  const b = await seller();
  const { paid, d } = await deps({ results: [result(`${a}/w`, { relevance: 0.99 }), result(`${b}/w`, { relevance: 0.9 })], answers: [{ status: 200, body: 'demo data' }, { status: 200, body: { temp_c: 11 } }], checks: [{ delivered: { verdict: 'no', why: 'a placeholder' } }] });
  const out = await buy({ need: 'weather amsterdam' }, d);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.answer, { temp_c: 11 });
  assert.equal(out.service.url, `${b}/w?place=Amsterdam`);
  assert.equal(out.paid_usd, 0.002);
  assert.equal(out.tried, 2);
  assert.equal(out.attempts[0].step, 'answer');
  assert.equal(out.attempts[0].why, 'a placeholder');
  assert.equal(paid.length, 2);
  assert.equal(d.budget.spent(), 0.004, 'both payments count toward the day');
});

test('purchase: a candidate that leads to a private address is passed over, not an error', async () => {
  const { BlockedAddressError } = require('../lib/safe-fetch');
  const a = await seller();
  const b = await seller();
  const { paid, d } = await deps({ results: [result(`${a}/w`, { relevance: 0.99 }), result(`${b}/w`, { relevance: 0.9 })] });
  const safeFetch = async (url, o) => { if (String(url).startsWith(a)) throw new BlockedAddressError('a.test resolves to a private/internal address (10.0.0.7).'); return d.safeFetch(url, o); };
  const out = await buy({ need: 'weather amsterdam' }, { ...d, safeFetch });
  assert.deepEqual([out.attempts[0].step, out.attempts[0].why], ['preflight', 'it leads to a private or local address']);
  assert.equal(out.service.url, `${b}/w?place=Amsterdam`);
  assert.deepEqual(paid.map((p) => p.url), [`${b}/w?place=Amsterdam`]);
  assert.equal(d.budget.spent(), 0.002);
});

test('purchase: nothing delivered is a 502 with the attempts; a seller above the cap is not paid', async () => {
  const a = await seller('20000');
  const b = await seller();
  const { paid, d } = await deps({ results: [result(`${a}/w`, { usd: 0.005 }), result(`${b}/w`, { relevance: 0.9 })], answers: [{ status: 500, body: { error: 'down' } }] });
  const err = await buy({ need: 'weather' }, d).catch((e) => e);
  assert.ok(err instanceof BuyError);
  assert.equal(err.status, 502);
  assert.equal(err.attempts[0].step, 'preflight', 'the 402 now asks $0.02: no_go over the cap');
  assert.equal(err.attempts[1].why, 'HTTP 500');
  assert.equal(paid.length, 1);
});

test('purchase: only a seller that gets a "go" is paid, not one with a caution', async () => {
  const odd = await seller('2000', { other: '0x2222222222222222222222222222222222222222' });
  const good = await seller();
  const { paid, d } = await deps({ results: [result(`${odd}/w`, { relevance: 0.99 }), result(`${good}/w`, { relevance: 0.9 })] });
  const out = await buy({ need: 'weather amsterdam' }, d);
  assert.deepEqual([out.attempts[0].step, out.attempts[0].why], ['preflight', 'caution: challenge_mismatch']);
  assert.deepEqual(paid.map((p) => new URL(p.url).origin), [good]);
});

test('purchase: without a sanctions list that was read nobody is paid', async () => {
  const a = await seller();
  const { paid, d } = await deps({ results: [result(`${a}/w`)] });
  let up = false, t = 0;
  const sanctions = createSanctions({ env: {}, now: () => t, fetchImpl: async () => { if (!up) throw new Error('down'); return Response.json({ addresses: [{ address: PAY_TO, entries: [{ name: 'TEST', programs: ['X'] }] }] }); } });
  const err = await buy({ need: 'weather' }, { ...d, sanctions }).catch((e) => e);
  assert.ok(err instanceof BuyError);
  assert.deepEqual([err.status, /no current OFAC sanctions list/.test(err.message), paid.length], [503, true, 0]);
  up = true; t += 61_000;
  // The list is there, and the seller's address is on it: refused by the preflight now.
  assert.match((await buy({ need: 'weather' }, { ...d, sanctions }).catch((e) => e)).attempts[0].why, /^no_go: .*payto_sanctioned/);
  assert.equal(paid.length, 0);
  // It can become too old between the question and the preflight.
  let asks = 0;
  const ended = { enabled: true, ready: async () => (asks++ ? null : {}), check: () => null, status: () => ({ enabled: true }) };
  const late = await buy({ need: 'weather' }, { ...d, sanctions: ended }).catch((e) => e);
  assert.deepEqual([late.status, /no current OFAC sanctions list/.test(late.message), late.attempts.length, paid.length, asks > 1], [503, true, 1, 0, true]);
});

test('purchase: an empty day budget or wallet stops before paying; no candidates is a 404', async () => {
  const a = await seller();
  const broke = await deps({ results: [result(`${a}/w`)], balance: 1000 });
  assert.equal((await buy({ need: 'weather' }, broke.d).catch((e) => e)).status, 503);
  assert.equal(broke.paid.length, 0);
  const spent = await deps({ results: [result(`${a}/w`)], dailyUsd: 0.001 });
  assert.match((await buy({ need: 'weather' }, spent.d).catch((e) => e)).message, /budget for today/);
  const none = await deps({ results: [] });
  assert.equal((await buy({ need: 'weather' }, none.d).catch((e) => e)).status, 404);
});

test('server: a pick that was found on words alone says so, over HTTP and MCP; one that was judged does not', async () => {
  const a = await seller(), b = await seller();
  const noLog = { middleware: () => (_req, _res, next) => next() };
  const start = async (results) => {
    const { d } = await deps({ results });
    const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO }, deps: { fetch: d.fetch, safeFetch: d.safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: null, usageLog: noLog, signer: null } });
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
  };
  const both = async (base) => {
    const http = await (await fetch(`${base}/v1/pick?need=geocode%20an%20address`)).json();
    const c = new Client({ name: 'agent', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const { tools } = await c.listTools(); // the client checks each answer against the tool's output schema
    assert.ok(tools.find((t) => t.name === 'x402_pick').outputSchema.properties.pick);
    const mcp = (await c.callTool({ name: 'x402_pick', arguments: { need: 'geocode an address' } })).structuredContent;
    await c.close();
    assert.deepEqual(mcp, http);
    return http;
  };
  const words = await both(await start([result(`${a}/address-parse`, { relevance: null }), result(`${b}/geocode`, { relevance: null })]));
  assert.deepEqual([words.pick.url, words.pick.relevance], [`${a}/address-parse`, null]);
  assert.match(words.note, /couldn't be judged just now \(relevance is null\).*can be the wrong service.*ask again in a minute/);
  const judged = await both(await start([result(`${a}/address-parse`, { relevance: 0.65 }), result(`${b}/geocode`, { relevance: 0.99 })]));
  assert.deepEqual([judged.pick.url, judged.pick.relevance, 'note' in judged], [`${b}/geocode`, 0.99, false]);
  // Some were judged, but not the one that is left to pick.
  const left = await both(await start([result(`${b}/geocode`, { relevance: 0.99, usd: 0.5 }), result(`${a}/address-parse`, { relevance: null })]));
  assert.match(left.note, /relevance is null/);
  // Nothing found stays the other note.
  assert.match((await both(await start([]))).note, /^No paid API with a good track record/);
});

test('server: free pick with its limit, the purchase, bad input, no wallet, discovery and MCP', async () => {
  const a = await seller();
  const { d } = await deps({ results: [result(`${a}/w`)] });
  const noLog = { middleware: () => (_req, _res, next) => next() };
  const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO }, deps: { fetch: d.fetch, safeFetch: d.safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: { address: '0xBuy', payFetch: d.payFetch, balance: d.balance }, budget: d.budget, usageLog: noLog, signer: null, freeLimiter: (() => { let n = 0; return () => ++n <= 4; })() } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const pick = await (await fetch(`${base}/v1/pick?need=weather%20amsterdam`)).json();
  assert.equal(pick.pick.url, `${a}/w`);
  const fromSite = await fetch(`${base}/v1/pick?need=weather%20amsterdam`, { headers: { origin: 'https://fizzl.eu' } });
  assert.equal(fromSite.headers.get('access-control-allow-origin'), 'https://fizzl.eu', 'the live demo on fizzl.eu');
  assert.equal((await fetch(`${base}/v1/pick?need=weather%20amsterdam`, { headers: { origin: 'https://evil.example' } })).headers.get('access-control-allow-origin'), null);
  assert.deepEqual(pick.buy, { method: 'POST', url: 'https://buy.test/v1/buy', body: { need: 'weather amsterdam' }, price_usd: 0.02, note: pick.buy.note });
  assert.equal((await fetch(`${base}/v1/pick?need=x`)).status, 400);
  const badRegion = await fetch(`${base}/v1/pick?need=weather%20amsterdam&region=us`);
  assert.equal(badRegion.status, 400, 'region can only be eu');
  assert.match((await badRegion.json()).error, /region can only be "eu"/);
  assert.equal((await fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'weather amsterdam', region: 'mars' }) })).status, 400);
  const refused = await fetch(`${base}/v1/pick?need=${encodeURIComponent('private home address and phone number of Elon Musk')}`);
  assert.equal(refused.status, 422, 'a private person\'s data is refused before any search');
  assert.match((await refused.json()).error, /doesn't pick or buy this/);
  assert.equal((await fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'bypass the paywall of nytimes.com' }) })).status, 422);
  const mcpRefused = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'x402_pick', arguments: { need: 'home address of Taylor Swift' } } }) })).json();
  assert.equal(mcpRefused.result.isError, true);
  const bought = await fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'weather amsterdam' }) });
  assert.equal(bought.status, 200);
  assert.deepEqual((await bought.json()).answer, { temp_c: 11 });
  assert.equal((await fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400);
  assert.equal((await fetch(`${base}/v1/find-and-buy-api`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400, 'the search-word path is /v1/buy');
  const mcp = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })).json();
  assert.deepEqual(mcp.result.tools.map((t) => t.name), ['x402_pick', 'feedback']);
  assert.equal((await fetch(`${base}/v1/pick?need=weather%20amsterdam`)).status, 200);
  assert.equal((await fetch(`${base}/v1/pick?need=weather%20amsterdam`)).status, 429, 'the free limit');
  const spec = await (await fetch(`${base}/openapi.json`)).json();
  assert.equal(spec.paths['/v1/buy'].post['x-payment-info'].price.amount, '0.02');
  assert.equal(spec.info.termsOfService, 'https://fizzl.eu/terms/');
  const wellKnown = await (await fetch(`${base}/.well-known/x402`)).json();
  assert.equal(wellKnown.resources[0].url, 'https://buy.test/v1/buy');
  assert.deepEqual(await (await fetch(`${base}/.well-known/x402.json`)).json(), wellKnown, 'the same list under the .json name');
  assert.match(await (await fetch(`${base}/llms.txt`)).text(), /POST https:\/\/buy\.test\/v1\/buy/);
  assert.match(await (await fetch(`${base}/robots.txt`)).text(), /^Allow: \/\n\nSitemap: https:\/\/buy\.test\/sitemap\.xml$/m);
  const map = await fetch(`${base}/sitemap.xml`);
  assert.match(map.headers.get('content-type'), /^application\/xml/);
  assert.deepEqual((await map.text()).match(/<loc>[^<]+/g), ['<loc>https://buy.test/', '<loc>https://buy.test/v1/pay']);
  const skill = await fetch(`${base}/skill.md`);
  assert.match(skill.headers.get('content-type'), /text\/markdown/);
  assert.match(await skill.text(), /^---\nname: fizzl-buy\n[\s\S]*POST https:\/\/buy\.test\/v1\/buy/);
  const agent = await (await fetch(`${base}/.well-known/agent-registration.json`)).json();
  assert.equal(agent.type, 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
  assert.equal(agent.name, 'Fizzl Buy');
  assert.deepEqual(agent.services.map((x) => x.endpoint), ['https://buy.test/', 'https://buy.test/mcp', 'https://buy.test/v1/buy']);
  assert.equal(agent.services[2].payees.length, 13, 'every payTo with its payee delegation (the XRP Ledger twice: RLUSD and XRP; Celo twice: USDC and USD₮)');
  assert.equal(agent.x402Support, true);
  assert.equal(agent.image, 'https://buy.test/icon.png');
  const poppy = await (await fetch(`${base}/.well-known/poppy.json`)).json();
  assert.equal(poppy.protocol_version, '1.0');
  assert.equal(poppy.organization.name, 'Fizzl Buy');
  assert.equal(poppy.organization.domain, new URL(base).host, 'organization.domain is the host that served it (Poppy 1.0, 3.1)');
  assert.deepEqual(poppy.apis.map((x) => [x.type, x.url]), [['openapi', 'https://buy.test/openapi.json'], ['mcp', 'https://buy.test/mcp']]);
  assert.equal(poppy.auth, undefined, 'signed out only: no sign-in');
  const card = await fetch(`${base}/.well-known/agent-card.json`);
  assert.equal(card.headers.get('access-control-allow-origin'), '*');
  const a2a = await card.json();
  assert.equal(a2a.protocolVersion, '0.3.0');
  assert.equal(a2a.name, 'Fizzl Buy');
  assert.deepEqual(a2a.skills.map((x) => x.id), ['buy', 'pick']);
  assert.match(a2a.skills[0].examples[0], /^POST https:\/\/buy\.test\/v1\/buy /);
  assert.deepEqual(a2a.additionalInterfaces.map((x) => x.url), ['https://buy.test/openapi.json', 'https://buy.test/mcp']);
  // A2A 1.0: supportedInterfaces, custom bindings named by URI (no A2A message:send here), each with a protocolVersion.
  assert.deepEqual(a2a.supportedInterfaces.map((x) => [x.url, x.protocolVersion]), [['https://buy.test/mcp', '1.0'], ['https://buy.test/openapi.json', '1.0']]);
  assert.ok(a2a.supportedInterfaces.every((x) => /^https:\/\//.test(x.protocolBinding)));
  const icon = await fetch(`${base}/icon.png`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(`${base}/favicon.ico`)).headers.get('content-type'), 'image/png');
  assert.deepEqual(agent.registrations, [
    { agentId: '6k2dDxpNqqtDkBxZPci98wA8dipzdt6H3b7goNW22GFQ', agentRegistry: 'solana:101:metaplex' },
    { agentId: 988891, agentRegistry: 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' },
  ]);
  const home = await (await fetch(`${base}/`, { headers: { accept: 'text/html' } })).text();
  assert.match(home, /Fizzl Buy/);
  assert.match(home, /over x402 \(USDC on Base\), for services/);
  assert.doesNotMatch(home, /\{\{networks\}\}/);
  assert.match(home, /href="https:\/\/fizzl\.eu\/terms\/">Terms<\/a>/);
  // The page's pictures and the two share pictures are served, and the folder holds nothing else.
  assert.deepEqual(require('fs').readdirSync(require('path').join(__dirname, '../public-buy/media')).filter((f) => !f.endsWith('.webp')), ['fonts', 'og-buy.jpg', 'og-pay.jpg', 'scroll-focus.js']);
  assert.equal((await fetch(`${base}/media/fonts/ibm-plex-sans-latin-400-normal.woff2`)).headers.get('content-type'), 'font/woff2');
  for (const f of ['og-buy.jpg', 'og-pay.jpg']) assert.equal((await fetch(`${base}/media/${f}`)).headers.get('content-type'), 'image/jpeg');
  for (const src of [...home.matchAll(/<img src="(\/[^"]+)"/g)].map((m) => m[1])) {
    const img = await fetch(`${base}${src}`);
    assert.equal(img.status, 200, src);
    assert.equal(img.headers.get('content-type'), 'image/webp', src);
  }
  assert.equal((await fetch(`${base}/media/..%2findex.html`)).status, 404);
  // Fizzl Pay's page for a person who opens /v1/pay in a browser; any other GET is still a 404, paying is a POST.
  const payPage = await fetch(`${base}/v1/pay`, { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
  assert.equal(payPage.status, 200);
  assert.match(payPage.headers.get('content-type'), /text\/html/);
  const payHtml = await payPage.text();
  assert.match(payHtml, /<title>Fizzl Pay: /);
  assert.match(payHtml, /CCD · Concordium/);
  assert.match(payHtml, /ccdexplorer\.io\/mainnet\/transaction\/ff8b3ca2/);
  // The 29 Nov purchase as a receipt: both payments, the agent's CCD on Concordium and Fizzl's USDC on Base.
  assert.match(payHtml, /class="receipt"/);
  assert.match(payHtml, /basescan\.org\/tx\/0x60710c7c37b6e5f5480cce01b885f4fd094b8da863de6690e552cf42300e81f4/);
  assert.equal((await fetch(`${base}/v1/pay`, { headers: { accept: 'application/json' } })).status, 404);
  assert.equal((await fetch(`${base}/v1/pay`)).status, 404, 'a client without Accept gets the old 404');
  // Fizzl Pay's "Try it" page on checkout.fizzl.eu may pay /v1/pay from the browser; no other origin gets CORS there.
  const pre = await fetch(`${base}/v1/pay?url=x`, { method: 'OPTIONS', headers: { origin: 'https://checkout.fizzl.eu', 'access-control-request-method': 'POST', 'access-control-request-headers': 'payment-signature' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://checkout.fizzl.eu');
  assert.match(pre.headers.get('access-control-allow-headers'), /payment-signature/);
  assert.match(pre.headers.get('access-control-expose-headers'), /payment-response.*x-payment-retention.*retry-after/);
  const other = await fetch(`${base}/v1/pay?url=x`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.wallet, '0xBuy');

  const walletless = createBuyApp({ env: { AGENT_PAYOUT_WALLET: PAY_TO }, deps: { fetch: d.fetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: null, usageLog: noLog, signer: null } });
  const s2 = await new Promise((r) => { const s = walletless.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(s2);
  const r503 = await fetch(`http://127.0.0.1:${s2.address().port}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ need: 'weather amsterdam' }) });
  assert.equal(r503.status, 503);
});

test('feedback: POST /feedback and the MCP tool, free; a report may name the payment it is about; logged once, as feedback', async () => {
  const a = await seller();
  const { d } = await deps({ results: [result(`${a}/w`)] });
  const logged = [];
  const usageLog = { record: (e) => logged.push({ recorded: e }), middleware: (describe) => (req, res, next) => { res.on('finish', () => { const e = describe(req, res, undefined); if (e) logged.push(e); }); next(); } };
  const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO }, deps: { fetch: d.fetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: null, usageLog, signer: null } });
  const s = await new Promise((r) => { const srv = app.listen(0, '127.0.0.1', () => r(srv)); });
  servers.push(s);
  const base = `http://127.0.0.1:${s.address().port}`;
  const tx = `0x${'ab'.repeat(32)}`;
  const how = await (await fetch(`${base}/feedback`)).json();
  assert.equal(how.service, 'buy');
  assert.ok(how.schema.properties.payment);
  const sent = await fetch(`${base}/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'bug', message: 'Paid $0.02 and got an empty answer', endpoint: '/v1/buy', payment: { tx, network: 'eip155:8453' } }) });
  assert.equal(sent.status, 202);
  assert.equal((await sent.json()).received, true);
  assert.equal((await fetch(`${base}/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'x' }) })).status, 400);
  const mcp = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'feedback', arguments: { type: 'feature', message: 'Buy in EURC too' } } }) })).json();
  assert.equal(mcp.result.structuredContent.received, true);
  assert.equal(mcp.result.structuredContent.service, 'buy');
  const reports = logged.filter((e) => e.recorded?.route === 'feedback');
  assert.equal(reports.length, 3 - 1, 'the two accepted reports, the refused one is not a report');
  assert.equal(reports[0].recorded.input.payment, 'eip155:8453');
  assert.equal(reports[1].recorded.via, 'mcp');
  assert.ok(!logged.some((e) => e.route === 'feedback'), 'the MCP call is not logged a second time by the request log');
  assert.match(await (await fetch(`${base}/llms.txt`)).text(), /POST https:\/\/buy\.test\/feedback/);
});

test('routes: $0.02 on Base, and on Solana with a Solana payout address; five minutes to buy; seller and Builder Code', () => {
  const r = routesFor({ AGENT_PAYOUT_WALLET: PAY_TO, AGENT_PAYOUT_WALLET_SOLANA: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9' })['POST /v1/buy'];
  assert.deepEqual(r.accepts.map((a) => [a.network, a.price, a.maxTimeoutSeconds]), [['eip155:8453', '$0.02', 300], ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', '$0.02', 300]]);
  assert.equal(routesFor({ AGENT_PAYOUT_WALLET: PAY_TO })['POST /v1/buy'].accepts.length, 1);
  // The other networks the Fizzl services take, each with its payout address (as on x402 Doctor).
  const all = routesFor({ AGENT_PAYOUT_WALLET: PAY_TO, AGENT_PAYOUT_WALLET_SOLANA: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9', XRPL_PAY_TO: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw', ALGORAND_PAY_TO: 'LOYVFSQ6ZTS2YWUW4GQ5L6VPP2TPIOXWYDACK53CPOHQQHLDMEMKJDXAX4', STELLAR_FACILITATOR_URL: 'https://stellar.example' })['POST /v1/buy'].accepts;
  // xrpl:0 twice: RLUSD, then native XRP (a price function: drops at the XRP/RLUSD pool's rate, lib/xrp-rate.js).
  assert.deepEqual(all.map((a) => a.network), ['eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'xrpl:0', 'xrpl:0', 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', 'stellar:pubnet']);
  assert.equal(all[2].extra.invoiceId, 'buy.fizzl.eu');
  assert.equal(all[3].extra.invoiceId, 'buy.fizzl.eu');
  assert.equal(typeof all[3].price, 'function');
  assert.ok(all.every((a, i) => (i === 3 || a.price === '$0.02') && a.maxTimeoutSeconds === 300));
  assert.equal(networksText(all), 'USDC on Base, Solana, Algorand or Stellar, or RLUSD or XRP on the XRP Ledger');
  const noXrp = routesFor({ AGENT_PAYOUT_WALLET: PAY_TO, XRPL_PAY_TO: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw', XRPL_XRP: 'off' })['POST /v1/buy'].accepts;
  assert.equal(noXrp.filter((a) => a.network === 'xrpl:0').length, 1, 'XRPL_XRP=off: RLUSD only');
  assert.equal(networksText(noXrp), 'USDC on Base, or RLUSD on the XRP Ledger');
  assert.equal(networksText(r.accepts), 'USDC on Base or Solana');
  assert.equal(routesFor({ AGENT_PAYOUT_WALLET: PAY_TO, CDP_API_KEY_ID: 'k', CDP_API_KEY_SECRET: 's' })['POST /v1/buy'].accepts.some((a) => a.network === 'xrpl:0'), true, 'XRPL by default in production, as on Doctor');
  assert.equal(r.extensions.bazaar.info.input.body.need, 'weather forecast for Amsterdam tomorrow');
  assert.equal(r.extensions['x402-merchant'].info.name, 'Fizzl');
  assert.equal(r.iconUrl, 'https://buy.fizzl.eu/icon.png');
  assert.equal(r.extensions['builder-code'], undefined, 'no Builder Code without BUILDER_CODE');
  assert.equal(routesFor({ AGENT_PAYOUT_WALLET: PAY_TO, BUILDER_CODE: 'fizzl_test' })['POST /v1/buy'].extensions['builder-code'].info.a, 'fizzl_test');
});

test('budget: what earlier instances spent today counts, until the day rolls over', () => {
  let t = Date.parse('2026-10-23T10:00:00Z');
  const b = createBudget({ dailyUsd: 5, now: () => t });
  b.add(0.01);
  b.restore('2026-10-23', 1.2);
  assert.equal(b.spent(), 1.21);
  assert.equal(b.left(), 3.79);
  b.restore('2026-10-23', 1.5);
  assert.equal(b.spent(), 1.51, 'a later read replaces the earlier one');
  b.restore('2026-10-22', 4);
  assert.equal(b.spent(), 1.51, 'another day is ignored');
  t = Date.parse('2026-10-24T00:00:01Z');
  assert.equal(b.spent(), 0);
});

test('spent log: the other instances\' spending in today\'s usage-log files (the day file from before, and each hour\'s)', async () => {
  const text = (list) => list.map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n';
  const base = 'https://api.github.com/repos/Fizzl13/usage-log/contents/events/buy/2026-10-23';
  const files = {
    [`${base}.jsonl`]: text([
      { route: 'buy', input: { chars: 20, spent_usd: 0.002, instance: 'old' } },
      { route: 'buy', input: { chars: 20 } },
    ]),
    [`${base}/09.jsonl`]: text([{ route: 'buy', status: 402, quote: true, input: { chars: 20, spent_usd: 0.01, instance: 'old' } }]),
    [`${base}/10.jsonl`]: text([{ route: 'buy', input: { chars: 20, spent_usd: 0.005, instance: 'me' } }, { route: 'buy', input: { spent_usd: 0.001, instance: 'other' } }]),
  };
  const listing = Response.json([{ name: '09.jsonl', type: 'file' }, { name: '10.jsonl', type: 'file' }, { name: 'notes.txt', type: 'file' }]);
  const seen = [];
  const fetchLog = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization });
    if (url === base) return listing.clone();
    return files[url] ? new Response(files[url]) : new Response('', { status: 404 });
  };
  assert.equal(await spentByOthers({ env: { USAGE_LOG_TOKEN: 't' }, fetch: fetchLog, day: '2026-10-23', instance: 'me' }), 0.013);
  assert.deepEqual(seen.map((s) => s.url.replace(base, '')).sort(), ['', '.jsonl', '/09.jsonl', '/10.jsonl']);
  assert.ok(seen.every((s) => s.auth === 'Bearer t'));
  assert.equal(await spentByOthers({ env: { USAGE_LOG_TOKEN: 't' }, fetch: async () => new Response('', { status: 404 }), day: '2026-10-23' }), 0);
  assert.equal(await spentByOthers({ env: {}, fetch: fetchLog, day: '2026-10-23' }), null);
});

test('once per payment: the payer and nonce on EVM, the transaction on Solana', () => {
  const header = (p) => Buffer.from(JSON.stringify(p)).toString('base64');
  const evm = (nonce, extra = {}) => header({ x402Version: 2, accepted: { network: 'eip155:8453' }, payload: { signature: '0xs', authorization: { from: '0xAbC', nonce }, ...extra } });
  assert.equal(paymentKey(evm('0x01')), 'eip155:8453:0xabc:1');
  assert.equal(paymentKey(evm('0x01', { signature: '0xother' })), paymentKey(evm('0x01')), 'the same authorization, whatever else changes');
  const solana = (transaction) => paymentKey(header({ x402Version: 2, accepted: { network: 'solana:x' }, payload: { transaction } }));
  assert.match(solana(Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from('the message')]).toString('base64')), /^solana:x:tx:[0-9a-f]{64}$/);
  assert.equal(solana('AAAA'), 'solana:x:ambiguous', 'nothing signed in it');
  assert.equal(paymentKey('not base64 json'), null);
  assert.equal(paymentKey(header({ x402Version: 1, network: 'base' })), null);
});

test('server: one payment buys one answer; the day budget counts the other instances; the usage log gets the spend', async (t) => {
  const a = await seller();
  const { d } = await deps({ results: [result(`${a}/w`)] });
  let release;
  const gate = new Promise((r) => { release = r; });
  t.after(() => release()); // so a check that fails doesn't leave the first request waiting
  let calls = 0;
  const payFetch = async (url, init) => { calls++; if (calls === 1) await gate; return d.payFetch(url, init); };
  const logged = [];
  const usageLog = { middleware: (describe) => (req, res, next) => { res.on('finish', () => logged.push(describe(req, res, undefined))); next(); } };
  const app = createBuyApp({ env: { AGENT_PAYOUT_WALLET: PAY_TO }, deps: { fetch: d.fetch, safeFetch: d.safeFetch, sanctions: null, trustIndex: null, lure: null, answerCheck: d.answerCheck, filler: { enabled: true, fill: d.fill }, wallet: { address: '0xBuy', payFetch, balance: d.balance }, budget: d.budget, usageLog, signer: null, instance: 'me', spentByOthers: async ({ day, instance }) => (instance === 'me' && /^\d{4}-\d\d-\d\d$/.test(day) ? 1.5 : 0) } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const pay = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: 'eip155:8453' }, payload: { authorization: { from: '0xa', nonce: '0x1' } } })).toString('base64');
  const post = (header) => fetch(`${base}/v1/buy`, { method: 'POST', headers: { 'content-type': 'application/json', ...(header ? { 'payment-signature': header } : {}) }, body: JSON.stringify({ need: 'weather amsterdam' }) });

  const first = post(pay);
  while (calls === 0) await new Promise((r) => setTimeout(r, 5));
  const second = await post(pay);
  assert.equal(second.status, 409, 'the same payment while the first request runs');
  const busy = await second.json();
  assert.match(busy.error, /already in use.*Nothing was charged/);
  assert.equal(second.headers.get('retry-after'), '10');
  assert.equal(busy.code, 'payment_in_use');
  release();
  assert.equal((await first).status, 200);
  const third = await post(pay);
  assert.equal(third.status, 409, 'and after it bought');
  const used = await third.json();
  assert.match(used.error, /already used.*Nothing was charged/);
  assert.equal(third.headers.get('retry-after'), null, 'not worth trying again');
  const odd = await post(Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: 'solana:x' }, payload: { transaction: 'AAAA' } })).toString('base64'));
  assert.deepEqual([odd.status, (await odd.json()).code], [409, 'invalid_payload'], 'nobody can tell which payment it is');
  assert.equal(used.code, 'payment_already_used');
  assert.deepEqual([busy.retention, used.retention], Array(2).fill({ used_payment_seconds: 604_800, payment_id_seconds: 0, answer_seconds: 0 }), 'how long that is remembered');
  assert.equal(calls, 1, 'one seller payment');

  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.spent_today_usd, 1.502, 'the other instances\' $1.50 plus this purchase');
  const bought = logged.find((e) => e?.route === 'buy' && e.input.spent_usd);
  assert.deepEqual(bought.input, { chars: 17, spent_usd: 0.002, instance: 'me' });
  assert.equal(logged.filter((e) => e?.route === 'buy' && e.input.spent_usd).length, 1, 'the refused requests spent nothing');
});

test('search: between equally relevant sellers the cheaper one first; a seller with a strike goes last', async () => {
  const results = [
    result('https://dear.test/btc', { relevance: 1, usd: 0.01 }),
    result('https://cheap.test/btc', { relevance: 0.99, usd: 0.001 }),
    result('https://shaky.test/btc', { relevance: 1, usd: 0.0005, ratio: 0.85 }),
    result('https://far.test/btc', { relevance: 0.9, usd: 0.0001 }),
  ];
  const out = await candidatesFor('btc price', { capUsd: 0.01, fetch: searchFetch(results) });
  assert.deepEqual(out.map((c) => new URL(c.url).host), ['cheap.test', 'dear.test', 'shaky.test', 'far.test'], 'relevance and track record in steps of 0.05, then the price');
  let t = 0;
  const strikes = createStrikes({ holdMs: 1000, now: () => t });
  strikes.add('cheap.test');
  const struck = await candidatesFor('btc price', { capUsd: 0.01, fetch: searchFetch(results), strikes });
  assert.deepEqual(struck.map((c) => new URL(c.url).host), ['dear.test', 'shaky.test', 'far.test', 'cheap.test']);
  t = 1001;
  assert.equal((await candidatesFor('btc price', { capUsd: 0.01, fetch: searchFetch(results), strikes }))[0].url, 'https://cheap.test/btc', 'the strike ends');
});

test('search: without relevance (ranking by meaning failed) the keyword order stays; the price does not decide', async () => {
  // 16 Nov 2026: TypeSafe answered 402, the search came back in keyword order without relevance, and the cheapest
  // keyword match (a date calculator) beat the weather services for "weather in London".
  const results = [
    result('https://weather.test/forecast', { relevance: null, usd: 0.002 }),
    result('https://sky.test/forecast', { relevance: null, usd: 0.003 }),
    result('https://date-math.test/schedule', { relevance: null, usd: 0.001 }),
  ];
  const warned = [];
  const out = await candidatesFor('weather forecast for London this weekend', { capUsd: 0.01, fetch: searchFetch(results), log: { warn: (m) => warned.push(m) } });
  assert.deepEqual(out.map((c) => new URL(c.url).host), ['weather.test', 'sky.test', 'date-math.test']);
  assert.equal(out[0].relevance, null);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /without relevance/);
  // A single match without relevance is a ranking that failed too.
  await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch(results.slice(0, 1)), log: { warn: (m) => warned.push(m) } });
  assert.equal(warned.length, 2);
  // Some were judged: those first, and between the others the keyword order, not the price.
  const partly = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch([...results, result('https://judged.test/w', { relevance: 0.7, usd: 0.01 })]), log: { warn: (m) => warned.push(m) } });
  assert.deepEqual(partly.map((c) => new URL(c.url).host), ['judged.test', 'weather.test', 'sky.test', 'date-math.test']);
  // Ranked results still go by relevance, then the price, and log nothing.
  const ranked = await candidatesFor('weather', { capUsd: 0.01, fetch: searchFetch([result('https://a.test/w', { relevance: 0.6, usd: 0.001 }), result('https://b.test/w', { relevance: 0.95 })]), log: { warn: (m) => warned.push(m) } });
  assert.deepEqual(ranked.map((c) => new URL(c.url).host), ['b.test', 'a.test']);
  assert.equal(warned.length, 2);
});

test('purchase: a seller that was paid and gave no usable answer gets a strike; one that fails before payment does not', async () => {
  const a = await seller();
  const b = await seller();
  const c = await seller('20000');
  const strikes = createStrikes();
  const { d } = await deps({ results: [result(`${c}/w`, { relevance: 0.99 }), result(`${a}/w`, { relevance: 0.95 }), result(`${b}/w`, { relevance: 0.9 })], answers: [{ status: 200, body: 'demo data' }, { status: 200, body: { temp_c: 11 } }], checks: [{ delivered: { verdict: 'no', why: 'a placeholder' } }] });
  const out = await buy({ need: 'weather amsterdam' }, { ...d, strikes });
  assert.equal(out.service.url, `${b}/w?place=Amsterdam`);
  assert.equal(strikes.has(new URL(a).host), true, 'paid, answer not what was paid for');
  assert.equal(strikes.has(new URL(c).host), false, 'refused before payment (price above the cap)');
  assert.equal(strikes.has(new URL(b).host), false);
});

// The refusal extension (lib/refusal.js, draft x402-foundation/x402#4087): a seller the inkoper won't pay hears why.
test('purchase: a seller whose 402 names a refusal url hears why it was not paid, once a day', async () => {
  const { createRefusalSender, offerHash } = require('../lib/refusal');
  const got = [];
  const pricey = await seller('20000', { refusals: got });
  const good = await seller();
  const { paid, d } = await deps({ results: [result(`${pricey}/w`, { usd: 0.005 }), result(`${good}/w`, { relevance: 0.9 })] });
  d.refusals = createRefusalSender({ fetchImpl: (u, o) => fetch(u, o), by: 'fizzl-buy/test' });
  const out = await buy({ need: 'weather amsterdam' }, d);
  assert.equal(out.delivered, true);
  assert.equal(paid.length, 1, 'only the good seller is paid');
  assert.equal(out.attempts[0].refusal_sent, true);
  for (let i = 0; i < 750 && !got.length; i++) await new Promise((r) => setTimeout(r, 20)); // at most 15 s, for a busy machine
  assert.equal(got.length, 1);
  assert.equal(got[0].reason, 'price_above_limit');
  assert.equal(got[0].by, 'fizzl-buy/test');
  assert.equal(got[0].resource, `${pricey}/w`, 'without the query: the report carries none of the agent\'s input');
  assert.equal(got[0].offer.hash, offerHash({ scheme: 'exact', network: 'eip155:8453', amount: '20000', asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }));
  await buy({ need: 'weather amsterdam' }, d);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(got.length, 1, 'the same refusal again the same day is not sent twice');
});

test('server: every response carries the security headers (HSTS, nosniff, no framing)', async () => {
  const noLog = { middleware: () => (_req, _res, next) => next() };
  const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO }, deps: { sanctions: null, trustIndex: null, lure: null, usageLog: noLog, signer: null } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const path of ['/health', '/', '/v1/pick?need=x', '/does-not-exist']) {
    const res = await fetch(`${base}${path}`);
    assert.match(res.headers.get('strict-transport-security') ?? '', /max-age=31536000/, path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', path);
    // Express's own 404 page swaps in a stricter CSP (default-src 'none'); both forbid framing.
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'|default-src 'none'/, path);
  }
});
