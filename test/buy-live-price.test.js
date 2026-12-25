// The free pick shows what a seller asks now, not what its listing says (lib/buy/live-price.js, buy-server.js pickFor).
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createLivePrices, askedOnBase } = require('../lib/buy/live-price');
const { createSafeFetch } = require('../lib/safe-fetch');
const { searchQuery } = require('../lib/buy/search');
const { createBuyApp } = require('../buy-server');

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const servers = [];
test.after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`));
  servers.push(s);
});

const option = (amount, more = {}) => ({ scheme: 'exact', network: 'eip155:8453', amount, asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' }, ...more });
const answer402 = (res, accepts, version = 2) => {
  res.statusCode = 402;
  res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify({ x402Version: version, resource: { url: 'https://a.test/' }, accepts })).toString('base64'));
  res.end('{}');
};
const in402 = (accepts, { header = true, status = 402, version = 2 } = {}) => {
  const c = { x402Version: version, accepts };
  return { status, headers: new Headers(header ? { 'payment-required': Buffer.from(JSON.stringify(c)).toString('base64') } : {}), text: header ? '{}' : JSON.stringify(c) };
};

test('the price in a 402: USDC on Base by an ordinary payment, the lowest one', async () => {
  assert.equal(await askedOnBase(in402([option('2000')])), 0.002);
  assert.equal(await askedOnBase(in402([option('5000'), option('2000'), option('1', { network: 'eip155:137' })])), 0.002);
  assert.equal(await askedOnBase(in402([{ ...option(undefined), network: 'base', maxAmountRequired: '3000' }], { header: false, version: 1 })), 0.003, 'x402 v1, in the body');
  assert.equal(await askedOnBase(in402([option('100', { payTo: '0x123' }), option('9000')])), 0.009, 'an option nobody can pay is no price');
  for (const [why, res] of [
    ['no 402', in402([option('2000')], { status: 200 })],
    ['another network', in402([option('2000', { network: 'eip155:137' })])],
    ['another token', in402([option('2000', { asset: PAY_TO })])],
    ['another scheme', in402([option('2000', { scheme: 'upto' })])],
    ['a Circle Gateway balance', in402([option('2000', { extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: PAY_TO } })])],
    ['no payout address', in402([option('2000', { payTo: undefined })])],
    ['a payout address that is none', in402([option('2000', { payTo: '0x123' })])],
    ['no token name to sign with', in402([option('2000', { extra: undefined })])],
    ['free', in402([option('0')])],
    ['not a number', in402([option('cheap')])],
    ['no options', in402([])],
    ['no options at all', in402(undefined)],
    ['an option that is nothing', in402([null])],
    ['not readable', { status: 402, headers: new Headers({ 'payment-required': '%%' }), text: 'pay me' }],
    ['no answer', undefined],
  ]) assert.equal(await askedOnBase(res), null, why);
});

test('one unpaid request with the example; kept ten minutes; the listing price when there is no answer', async () => {
  const seen = [];
  const url = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, body, paid: Object.keys(req.headers).some((h) => /payment/.test(h)) });
    if (req.url.startsWith('/down')) return req.socket.destroy();
    if (req.url.startsWith('/slow')) return undefined;
    // The price goes by the request.
    return answer402(res, [option(/count=5|"count":5/.test(req.url + body) ? '3000' : '30000')]);
  });
  let t = 0;
  const priced = createLivePrices({ safeFetch: createSafeFetch({ allowPrivate: true }), waitMs: 400, now: () => t });
  const c = (path, more = {}) => ({ url: `${url}${path}`, method: 'GET', example: { q: 'x402 payments', count: 5 }, price_usd: 0.001, relevance: 1, ...more });

  const get = await priced(c('/search'));
  assert.deepEqual([get.price_usd, get.price_from, get.relevance], [0.003, 'seller', 1]);
  assert.deepEqual(seen, [{ method: 'GET', url: '/search?q=x402+payments&count=5', body: '', paid: false }]);
  assert.equal((await priced(c('/search', { method: 'POST' }))).price_usd, 0.003);
  assert.deepEqual([seen[1].method, seen[1].url, JSON.parse(seen[1].body)], ['POST', '/search', { q: 'x402 payments', count: 5 }]);
  assert.equal((await priced(c('/search', { example: null }))).price_usd, 0.03, 'another request, another price');
  assert.equal((await priced(c('/city/:place', { example: { place: 'Paris', count: 5 } }))).price_usd, 0.003);
  assert.equal(seen[3].url, '/city/Paris?count=5');

  await priced(c('/search'));
  assert.equal(seen.length, 4, 'the same request within ten minutes is not sent again');
  t = 10 * 60 * 1000;
  await priced(c('/search'));
  assert.equal(seen.length, 5);

  for (const path of ['/down', '/slow', '/city/:place']) {
    const out = await priced(c(path));
    assert.deepEqual([path, out.price_usd, out.price_from], [path, 0.001, 'listing']);
  }
  const n = seen.length;
  await priced(c('/down'));
  assert.equal(seen.length, n + 1, 'no answer is not kept');
});

test('a listing cannot send the price request to a private address', async () => {
  let asked = 0;
  const url = await listen((_req, res) => { asked++; answer402(res, [option('2000')]); });
  const out = await createLivePrices({ safeFetch: createSafeFetch() })({ url: `${url}/x`, method: 'GET', example: null, price_usd: 0.004 });
  assert.deepEqual([out.price_usd, out.price_from, asked], [0.004, 'listing', 0]);
});

test('GET /v1/pick: the price asked now; a service over the cap now is named apart', async () => {
  const prices = { '/a': '30000', '/b': '2000', '/c': '3000', '/d': '1000' };
  const asked = [];
  const url = await listen((req, res) => { const p = req.url.split('?')[0]; asked.push(p); answer402(res, [option(prices[p])]); });
  const start = async (paths) => {
    const results = paths.map((p, i) => ({ url: `${url}${p}`, description: `weather ${p}`, method: 'GET', example: { place: 'London' }, prices: [{ network: 'Base', usd: 0.004 }], relevance: 1 - i * 0.1, record: { days: 30, payableDays: 30, ratio: 1 } }));
    const app = createBuyApp({ env: { PUBLIC_URL: 'https://buy.test', AGENT_PAYOUT_WALLET: PAY_TO }, deps: { fetch: async () => Response.json({ results }), safeFetch: createSafeFetch({ allowPrivate: true }), sanctions: null, trustIndex: null, lure: null, answerCheck: { enabled: false }, filler: { enabled: false }, wallet: null, usageLog: { middleware: () => (_req, _res, next) => next() } } });
    const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    servers.push(s);
    return (await fetch(`http://127.0.0.1:${s.address().port}/v1/pick?need=weather%20amsterdam`)).json();
  };
  const out = await start(['/a', '/b', '/c', '/d']);
  assert.deepEqual([out.pick.url, out.pick.price_usd, out.pick.price_from], [`${url}/b`, 0.002, 'seller']);
  assert.deepEqual(out.alternatives.map((c) => [c.url, c.price_usd]), [[`${url}/c`, 0.003]], 'a purchase tries three, the one over the cap included');
  assert.deepEqual(out.over_price, [{ url: `${url}/a`, price_usd: 0.03 }]);
  assert.match(out.buy.note, /the ones in over_price included/);
  assert.deepEqual(asked.sort(), ['/a', '/b', '/c'], 'only what a purchase would try is asked');

  const none = await start(['/a']);
  assert.equal(none.pick, null);
  assert.match(none.note, /ask more than \$0\.01 now for their example request.*a purchase asks for that/);
  const fine = await start(['/b']);
  assert.equal('over_price' in fine, false);
  assert.match(fine.buy.note, /^Buys the pick/);
});

test('search: x.com in a need is the social network, unless it is the website itself', () => {
  assert.equal(searchQuery('search posts on x.com about bitcoin'), 'search posts on X (Twitter) about bitcoin');
  assert.equal(searchQuery('latest posts from https://x.com/'), 'latest posts from X (Twitter)');
  assert.equal(searchQuery('posts on twitter.com.'), 'posts on X (Twitter).');
  assert.equal(searchQuery('latest posts from x.com/elonmusk about AI'), 'latest posts from X (Twitter) about AI');
  assert.equal(searchQuery('posts on "x.com?lang=en"'), 'posts on X (Twitter)');
  assert.equal(searchQuery('posts on x.com about SEO'), 'posts on X (Twitter) about SEO');
  assert.equal(searchQuery('a screenshot of a post on x.com'), 'a screenshot of a post on X (Twitter)');
  assert.equal(searchQuery('subdomains from x.com'), 'subdomains from the website');
  assert.equal(searchQuery('is x.com up'), 'is the website up');
  assert.equal(searchQuery('WHOIS info on x.com'), 'WHOIS info on the website');
  assert.equal(searchQuery('DNS records from x.com'), 'DNS records from the website');
  assert.equal(searchQuery('check the SSL certificate on twitter.com'), 'check the SSL certificate on the website');
  assert.equal(searchQuery('the text of the page on x.com/solana'), 'the text of the page on the website');
  assert.equal(searchQuery('read the news on xx.com'), 'read the news on the website');
});
