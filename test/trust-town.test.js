// Trust City (/trust/city): the map the daily scan writes (lib/trust-town.js), the doors (lib/homes.js), how the server hands it out, and the
// ground plan the page makes of it (public/town/plan.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { createTown, quarterOf, nameOf, MIN_SELLERS } = require('../lib/trust-town');
const { isPage, lookAt, refreshHomes } = require('../lib/homes');
const { buildViews } = require('../lib/trust-views');
const { createTrustReader } = require('../lib/trust-reader');
const { siteOf } = require('../lib/site');
const { createApp } = require('../server.js');

const PUBLIC = path.join(__dirname, '..', 'public');
const SOL = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const row = (url, payable = true, extra = {}) => ({ url, host: new URL(url).hostname, category: 'crypto', payable, verdict: payable ? 'go' : 'no_go', problem: null, ...extra });
const many = (n, name) => Array.from({ length: n }, (_, i) => row(`https://${name}${i}.example/x`));

test('town: a quarter per network, a house per seller on it, counts as in the network view', () => {
  const keys = ['eip155', 'eip155:8453', 'eip155:84532', 'solana', SOL, 'xrpl'];
  const t = createTown({ keys, updated: '2026-12-29T00:00:00Z' });
  t.add('eip155', { resources: many(50, 'family') }); // the EVM family is no network of its own
  t.add('eip155:84532', { resources: many(50, 'testnet') });
  t.add('eip155:8453', { resources: [...many(MIN_SELLERS, 'b'), row('https://pay.big.example/1'), row('https://api.big.example/2', false, { problem: 'no signature domain' }), row('https://api.big.example/3', false, { problem: 'no signature domain' }), row('https://api.big.example/4', false), row('https://api.big.example/4')] });
  t.add('solana', { resources: [...many(MIN_SELLERS, 's'), row('https://api.big.example/2', true)] });
  t.add(SOL, { resources: many(50, 'double') }); // the same network again under its full name
  t.add('xrpl', { resources: [row('https://few.example/x', false, { verdict: 'unreachable' })] });
  const town = t.build({ homes: { sites: { 'big.example': { door: 1 }, 'b0.example': { door: 0 } } }, atlas: { sellers: [['big.example', 0, 4], ['retired.example', 0, 2], ['broken.example', 0, 3]], endpoints: [[0, '-n'], [1, 'g-'], [1, 'n-'], [2, '-n'], [2, 'gx'], [2, 'g-']] } });
  assert.deepEqual(town.quarters.map((q) => [q.id, q.name, q.sellers, q.endpoints, q.payable]), [
    ['eip155:8453', 'Base', MIN_SELLERS + 1, MIN_SELLERS + 4, MIN_SELLERS + 1],
    ['solana', 'Solana', MIN_SELLERS + 1, MIN_SELLERS + 1, MIN_SELLERS + 1],
    ['small', 'Smaller networks', 1, 1, 0],
  ]);
  const site = (h) => town.sites[h[0]];
  const [big] = town.quarters[0].houses;
  assert.deepEqual([...site(big), big[2], big[3], town.why[big[4]]], ['big.example', 1, 1, 1, 4, 1, 'no signature domain'], 'largest first, all hosts of a site in one house, the reason seen most');
  assert.deepEqual(town.sites.find((s) => s[0] === 'b0.example'), ['b0.example', 0, 0, 0]);
  assert.deepEqual(town.sites.find((s) => s[0] === 'b1.example'), ['b1.example', null, 0, 0], 'not looked at yet');
  const [few] = town.quarters[2].houses;
  assert.deepEqual([...site(few), few[2], few[3], town.why[few[4]], few[5]], ['few.example', null, 0, 0, 1, 0, 'unreachable', 'XRP Ledger'], 'the shared quarter names the network');
  assert.deepEqual([town.sellers, town.endpoints, town.payable], [2 * MIN_SELLERS + 2, 2 * MIN_SELLERS + 5, 2 * MIN_SELLERS + 2], 'an endpoint on two networks counts once, and can be paid when one of them works');
  assert.deepEqual(town.no_house, { sellers: 1, endpoints: 2, otherwise: 0 }, 'only what was looked at in this scan');
  assert.deepEqual(createTown({ keys: [], updated: 'x' }).build().no_house, { sellers: 0, endpoints: 0, otherwise: 0 });
});

test('town: endpoints on a testnet only build no house, a seller that works over MPP is not called broken', () => {
  const keys = ['solana', 'stellar', 'xrpl'];
  const t = createTown({ keys, updated: 'x' });
  t.add('solana', { resources: [row('https://dev.example/x', true, { networks: ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'] }), row('https://real.example/x', true, { networks: [SOL] }), row('https://both.example/x', true, { networks: ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', SOL] })] });
  t.add('stellar', { resources: [row('https://dev.example/s', true, { networks: ['stellar:testnet'] })] });
  t.add('xrpl', { resources: [row('https://dev.example/r', true, { networks: ['xrpl:1'] })] });
  const town = t.build({ atlas: { sellers: [['real.example', 0, 1], ['mpp.example', 0, 1], ['dead.example', 0, 1], ['dev.example', 0, 1]], endpoints: [[0, 'g'], [0, 'n'], [0, 'x'], [0, '-'], [1, 'g'], [2, 'n'], [3, 'c'], [3, 'n']] } });
  assert.deepEqual(town.sites.map((s) => s[0]).sort(), ['both.example', 'real.example']);
  assert.deepEqual(town.sites.find((s) => s[0] === 'real.example'), ['real.example', null, 3, 2], 'also the endpoints that offered nothing');
  assert.equal(town.payable, 2);
  assert.deepEqual(town.no_house, { sellers: 3, endpoints: 4, otherwise: 2 });
});

test('town: networks a seller made up get no quarter and put no text on the map', async () => {
  const invented = Array.from({ length: 100 }, (_, i) => `free-money${i}:visit-evil-example`);
  const t = createTown({ keys: ['eip155:8453', ...invented], updated: 'x' });
  t.add('eip155:8453', { resources: many(MIN_SELLERS, 'b') });
  for (const n of invented) t.add(n, { resources: many(MIN_SELLERS, 'evil').map((r) => ({ ...r, networks: [n] })) });
  const town = t.build();
  assert.deepEqual(town.quarters.map((q) => [q.name, q.houses.length]), [['Base', MIN_SELLERS], ['Smaller networks', MIN_SELLERS]], 'one house per seller for all of them together');
  assert.ok(town.quarters[1].houses.every((h) => h[5] === 'another network'));
  assert.ok(!JSON.stringify(town).includes('free-money'));
  // However many networks there are, the page can lay out the city.
  const { plan } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'plan.js')));
  const all = createTown({ keys: [], updated: 'x' });
  for (const id of Object.keys(require('../lib/networks').NETWORKS)) all.add(id, { resources: many(MIN_SELLERS, 'n') });
  all.add('eip155:8453', { resources: many(400, 'm') });
  const most = all.build();
  assert.ok(most.quarters.length > 15 && most.quarters.length <= 41);
  assert.equal(plan(most).houses.length, most.quarters.reduce((n, q) => n + q.houses.length, 0));
  // A bare address never has a door, also before it was looked at.
  const ip = createTown({ keys: ['solana'], updated: 'x' });
  ip.add('solana', { resources: [row('https://203.0.113.5/x')] });
  assert.deepEqual(ip.build().sites, [['203.0.113.5', 0, 0, 0]]);
});

test('town: which key is which quarter', () => {
  const keys = ['solana', SOL, 'eip155', 'eip155:42220', 'celo', 'near:mainnet'];
  assert.equal(quarterOf('eip155', keys), null);
  assert.equal(quarterOf(SOL, keys), null);
  assert.equal(quarterOf('celo', keys), 'eip155:42220');
  assert.equal(quarterOf('near:mainnet', keys), 'near:mainnet', 'no family key: it stands for itself');
  for (const k of ['eip155:84532', 'eip155:1952', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'starknet:SN_SEPOLIA']) assert.equal(quarterOf(k, []), null, k);
  assert.equal(quarterOf('starknet', ['starknet']), 'starknet');
  assert.equal(nameOf('starknet'), 'Starknet');
  assert.equal(nameOf('eip155:8453'), 'Base');
  assert.equal(nameOf('something:new'), 'something:new');
});

test('one name per customer on shared hosts, one seller per registered name elsewhere', () => {
  for (const [host, site] of [['api.shop.example', 'shop.example'], ['one.duckdns.org', 'one.duckdns.org'], ['two.trycloudflare.com', 'two.trycloudflare.com'], ['a.b.workers.dev', 'a.b.workers.dev'], ['x.notduckdns.org', 'notduckdns.org'], ['a.shop.co.uk', 'shop.co.uk'], ['203.0.113.5', '203.0.113.5'], ['[2001:db8::1]', '[2001:db8::1]']]) assert.equal(siteOf(host), site);
});

test('doors: what counts as a web page', async () => {
  const html = (text, status = 200, type = 'text/html; charset=utf-8') => ({ status, text, headers: { 'content-type': type } });
  const long = `<h1>Shop</h1><p>${'words '.repeat(60)}</p>`;
  assert.equal(isPage(html(long)), true);
  assert.equal(isPage(html('<div id="root"></div><script src="/app.js"></script>')), true, 'a page a script fills');
  assert.equal(isPage(html(`<style>${'a{}'.repeat(200)}</style><h1>It works!</h1>`)), false);
  assert.equal(isPage(html(long, 404)), false);
  assert.equal(isPage(html(JSON.stringify({ a: long }), 200, 'application/json')), false);
  assert.equal(isPage(null), false);
  const asked = [];
  const fetch = async (u) => { asked.push(u); if (u === 'https://www.b.example/') return html(long); if (u === 'https://a.example/') return html(long); throw new Error('getaddrinfo ENOTFOUND'); };
  assert.deepEqual([await lookAt('a.example', { fetch }), await lookAt('b.example', { fetch }), await lookAt('x.y.example', { fetch })], [1, 2, 0]);
  assert.ok(!asked.includes('https://www.x.y.example/'));
});

test('doors: a firewall, a full server or a timeout is not "no web page", and what was seen before stays', async () => {
  const long = `<p>${'words '.repeat(60)}</p>`;
  const answer = (status, text = '', type = 'text/html') => async () => ({ status, text, headers: { 'content-type': type } });
  const fails = (message) => async () => { throw new Error(message); };
  for (const [fetch, door] of [[answer(403), null], [answer(429), null], [answer(503), null], [answer(500), null], [fails('timed out after 8s'), null], [answer(404), 0], [answer(402), 0], [answer(200, '{}', 'application/json'), 0], [fails('getaddrinfo ENOTFOUND a.example'), 0], [fails('Client network socket disconnected before secure TLS connection was established'), null], [fails('unable to verify the first certificate'), null], [fails('certificate has expired'), 0], [async () => { throw Object.assign(new Error('Cannot diagnose a local/internal address.'), { code: 'EBLOCKED' }); }, 0]]) assert.equal(await lookAt('a.b.example', { fetch }), door);
  const previous = { sites: { 'a.example': { door: 1, checked: '2026-12-01' }, 'b.example': { door: null, checked: '2026-12-01' } } };
  const { homes } = await refreshHomes(previous, ['a.example', 'b.example', 'c.example'], { fetch: fails('timed out after 8s'), date: '2026-12-29' });
  assert.deepEqual(homes.sites, { 'a.example': { door: 1, checked: '2026-12-29' }, 'b.example': { door: null, checked: '2026-12-29' }, 'c.example': { door: null, checked: '2026-12-29' } });
  assert.equal(await lookAt('a.example', { fetch: async (u) => (u.includes('//www.') ? { status: 403, text: '', headers: {} } : fails('getaddrinfo ENOTFOUND a.example')()) }), null, 'a firewall in front of www.');
  // It asks as a browser does, and www. only where a registered name has one.
  const asked = [];
  const only = (host) => async (u, o) => { asked.push(new URL(u).hostname); assert.match(o.headers.accept, /^text\/html/); return new URL(u).hostname === host ? { status: 200, text: long, headers: { 'content-type': 'text/html' } } : { status: 404, text: '', headers: {} }; };
  assert.equal(await lookAt('shop.co.uk', { fetch: only('www.shop.co.uk') }), 2);
  assert.equal(await lookAt('one.duckdns.org', { fetch: only('www.one.duckdns.org') }), 0);
  asked.length = 0;
  assert.equal(await lookAt('203.0.113.5', { fetch: only('203.0.113.5') }), 0, 'no door to a bare address');
  assert.deepEqual(asked, []);
});

test('doors: a hostile page of two megabytes costs no time', () => {
  for (const piece of ['<', '<style>', '<style><', '<a ', '</style', ' ', '<script'.slice(0, 6)]) {
    const started = process.hrtime.bigint();
    isPage({ status: 200, text: piece.repeat(Math.ceil(2_000_000 / piece.length)), headers: { 'content-type': 'text/html' } });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 1500, `${JSON.stringify(piece)}: ${Math.round(ms)} ms`);
  }
});

test('doors: new sellers first, then the ones seen longest ago; gone sellers drop out; the clock stops it', async () => {
  const asked = [];
  const fetch = async (u) => { asked.push(new URL(u).hostname); return { status: 200, text: '<script></script>', headers: { 'content-type': 'text/html' } }; };
  const previous = { sites: { 'old.example': { door: 0, checked: '2026-12-01' }, 'recent.example': { door: 0, checked: '2026-12-28' }, 'gone.example': { door: 1, checked: '2026-12-01' } } };
  const { homes, checked } = await refreshHomes(previous, ['new.example', 'recent.example', 'old.example'], { fetch, date: '2026-12-29', max: 2, concurrency: 1 });
  assert.deepEqual([asked, checked], [['new.example', 'old.example'], 2]);
  assert.deepEqual(homes.sites, { 'recent.example': { door: 0, checked: '2026-12-28' }, 'old.example': { door: 1, checked: '2026-12-29' }, 'new.example': { door: 1, checked: '2026-12-29' } });
  assert.equal((await refreshHomes(null, ['a.example'], { fetch, date: 'x', until: 0 })).checked, 0);
});

// ---------- the server
const listen = async (t, trustIndex) => {
  const app = createApp({ env: {}, status: { snapshot: async () => ({}) }, trustIndex: { lookup: async () => null, seller: async () => ({ resources: 0 }), summary: () => null, refresh: async () => {}, ...trustIndex } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
};

test('the scan writes the map, the reader keeps it gzipped, GET /api/trust/town sends it', async (t) => {
  const index = { version: 1, updated: '2026-12-29T01:00:00.000Z', days: ['2026-12-29'], resources: { 'https://a.example/x': { url: 'https://a.example/x', m: 'GET', h: 'g', d: 'Price', last: { verdict: 'go', codes: [], price_usd: 0.01, networks: ['eip155:8453'] } }, 'https://b.example/y': { url: 'https://b.example/y', m: 'GET', h: 'n', d: 'Gone', last: { verdict: 'no_go', codes: ['no_402'], networks: [] } } } };
  const files = await buildViews({ index, homes: { sites: { 'a.example': { door: 2, checked: '2026-12-29' } } } });
  const expected = files.get('views/town.json');
  assert.deepEqual([expected.sellers, expected.sites, expected.no_house], [1, [['a.example', 2, 1, 0]], { sellers: 1, endpoints: 1, otherwise: 0 }]);
  const base = 'https://data.test/td/';
  const get = (without) => async (u) => { const p = u.slice(base.length); return files.has(p) && p !== without ? new Response(JSON.stringify(files.get(p)), { headers: { etag: '"1"' } }) : new Response('', { status: 404 }); };
  const reader = createTrustReader({ base, fetchImpl: get() });
  assert.equal(reader.town(), null, 'nothing loaded yet');
  await reader.refresh();
  const url = await listen(t, { town: reader.town });
  const res = await fetch(`${url}/api/trust/town`);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  assert.deepEqual(await res.json(), JSON.parse(JSON.stringify(expected)));
  const plain = await fetch(`${url}/api/trust/town`, { headers: { 'accept-encoding': 'identity' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.deepEqual(await plain.json(), JSON.parse(JSON.stringify(expected)));
  // A scan from before the city: everything else works, the map is missing, and the page goes to the city of towers.
  const older = createTrustReader({ base, fetchImpl: get('views/town.json') });
  await older.refresh();
  assert.ok(older.atlas());
  assert.equal(older.town(), null);
  assert.equal((await fetch(`${await listen(t, { town: older.town })}/api/trust/town`)).status, 503);
  const loading = await fetch(`${await listen(t, {})}/api/trust/town`);
  assert.deepEqual([loading.status, (await loading.json()).code], [503, 'loading'], 'the page waits');
  const notYet = await fetch(`${await listen(t, { town: older.town, townPending: older.townPending, updated: older.updated })}/api/trust/town`);
  assert.deepEqual([notYet.status, (await notYet.json()).code], [503, 'not_yet'], 'the page opens the city of towers');
  // One failed download of the map: it is asked again at the next refresh, though the scan is the same.
  let down = true;
  const flaky = createTrustReader({ base, fetchImpl: async (u, o) => (u.endsWith('views/town.json') && down ? new Response('', { status: 502 }) : o?.headers?.['if-none-match'] ? new Response(null, { status: 304 }) : get()(u)) });
  await flaky.refresh();
  assert.ok(flaky.atlas());
  assert.equal(flaky.town(), null);
  const failed = await fetch(`${await listen(t, { town: flaky.town, townPending: flaky.townPending, updated: flaky.updated })}/api/trust/town`);
  assert.equal((await failed.json()).code, 'loading', 'not "tomorrow": it is there, the download failed');
  down = false;
  await flaky.refresh();
  assert.ok(flaky.town());
});

test('/trust/city and /city are the canal city, /trust/towers the older one, out of the search engines', async (t) => {
  const url = await listen(t, {});
  const html = async (p) => { const r = await fetch(url + p); assert.equal(r.status, 200, p); return r.text(); };
  for (const p of ['/trust/city', '/city']) assert.match(await html(p), /src="\/town\/app\.js\?v=\d+"/);
  const towers = await html('/trust/towers');
  assert.match(towers, /src="\/trust-city\.js\?v=\d+"/);
  assert.match(towers, /<meta name="robots" content="noindex">/);
  assert.match(towers, /href="\/trust\/city"/);
});

// ---------- the page
test('every file the city asks for is there, every import has a version, every id in the script is on the page', () => {
  const dir = path.join(PUBLIC, 'town');
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]);
  const versions = new Set();
  for (const [name, js] of all) {
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: js, env: { PATH: process.env.PATH } }); // it parses
    for (const [, from] of js.matchAll(/^import .* from '([^']+)';/gm)) {
      assert.match(from, /\?v=\d+$/, `${name}: ${from}`); // a cached old part next to a new one breaks the page
      if (from.startsWith('./')) versions.add(from.split('?v=')[1]);
      assert.ok(fs.existsSync(path.join(dir, from.split('?')[0])), `${name}: ${from}`);
    }
  }
  const html = fs.readFileSync(path.join(PUBLIC, 'town.html'), 'utf8');
  versions.add(html.match(/\/town\/app\.js\?v=(\d+)/)[1]);
  assert.equal(versions.size, 1, 'one version for all parts of the page');
  const media = path.join(PUBLIC, 'media', 'town');
  const city = all.find(([n]) => n === 'city.js')[1];
  const names = JSON.parse(city.match(/const TEXTURES = (\[[^\]]+\])/)[1].replaceAll("'", '"'));
  for (const f of [...names.map((n) => `${n}.webp`), 'sky.hdr', 'sky.webp', 'people.json', 'people.bin', 'ROCKETBOX-LICENSE.txt', ...JSON.parse(fs.readFileSync(path.join(media, 'people.json'))).map((p) => p.map)]) assert.ok(fs.existsSync(path.join(media, f)), f);
  const app = all.find(([n]) => n === 'app.js')[1];
  for (const id of new Set([...app.matchAll(/\$\('#([A-Za-z]+)/g)].map((m) => m[1]))) assert.ok(html.includes(`id="${id}"`), `#${id}`);
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(all.map((x) => x[1]).join('')), 'text of sellers is only ever set as text');
  // The door: a new tab that knows nothing of the page it came from and is no recommendation to a search engine.
  for (const a of [html.match(/<a id="cDoor"[^>]*>/)[0], html.match(/<div id="door"[^>]*><a[^>]*>/)[0]]) assert.match(a, /target="_blank" rel="noopener noreferrer nofollow"/);
});

test('ground plan: every seller has a house on dry land, the size follows the endpoints alone, only water between networks', async () => {
  const { plan, size, landAt, inside, free, onBridge, groundY } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'plan.js')));
  const endpoints = [1, 1, 1, 2, 3, 5, 9, 20, 60, 250, 1200, 11000];
  const make = (counts) => { let s = 0; const quarters = counts.map((n, q) => ({ id: `q${q}`, name: `Q${q}`, houses: Array.from({ length: n }, (_, i) => [s++, i % 11, endpoints[(i * 7 + q) % 12], i % 9 ? 1 : 0]) })); return { sites: Array.from({ length: s }, (_, i) => [`s${i}.example`, null]), why: [], categories: [], quarters }; };
  for (const counts of [[3400, 720, 330, 275, 222, 98, 96, 89, 75, 71, 47, 43, 34, 32, 27, 25, 22, 22, 20, 16, 12, 12, 9, 8, 60], [5000, 1500, 700, 500, 400, 200, 100, 80, 60, 40, 20, 10, 40], [900, 300, 40, 12, 9]]) {
    const town = make(counts), P = plan(town), n = counts.reduce((a, b) => a + b, 0);
    assert.equal(P.houses.length, n, counts.join());
    assert.equal(new Set(P.houses.map((h) => h.site)).size, n);
    for (const h of P.houses) {
      const l = landAt(P, h.x, h.z);
      assert.ok(l && l.q === h.q, `house ${h.i} stands in its own quarter`);
      const s = size(h.n);
      assert.ok(Math.abs(h.w / s.w - 1) < 0.35, `width ${h.w} for ${h.n} endpoints, ${s.w} expected`);
    }
    for (const q of P.quarters) if (!q.full) for (const o of P.quarters) if (o !== q && o.ri === q.ri) for (const r of [q.ri + 1, (q.ri + q.ro) / 2, q.ro - 1]) assert.equal(landAt(P, Math.cos(q.a1) * r, Math.sin(q.a1) * r), null, `water between ${q.name} and its neighbour`);
    // You can walk in front of a house, not through it, over a bridge, not on water.
    let front = 0; for (const h of P.houses) { if ([4.4, 3.4, 2.6].some((d) => free(P, h.x + h.nx * d, h.z + h.nz * d, 0.5))) front++; assert.equal(free(P, h.x - h.nx * h.d / 2, h.z - h.nz * h.d / 2), false); }
    assert.ok(front >= n * 0.99, `${front} of ${n} fronts can be reached`);
    assert.ok(P.bridges.length > 8);
    for (const b of P.bridges) { assert.ok(onBridge(P, b.x, b.z)); assert.ok(free(P, b.x, b.z)); assert.ok(groundY(P, b.x, b.z) > 1); }
    assert.equal(free(P, P.R * 3, 0), false);
    assert.equal(P.solid.length, 4);
    for (const s of P.solid) assert.equal(free(P, s.x, s.z), false, 'not through the tower or the gate');
    { const g = P.gate, r = g.ri + 21; assert.ok(free(P, Math.cos(g.a) * r, Math.sin(g.a) * r), 'under the arch you can'); }
    assert.ok(P.land.every((l) => inside(l, P.R * 3, 0) < 0));
  }
  const w = endpoints.map((e) => size(e));
  assert.ok(w.every((s, i) => !i || (s.w >= w[i - 1].w && s.h >= w[i - 1].h)), 'more endpoints is never a smaller house');
  assert.ok(w.at(-1).w > w[0].w * 6);
});

test('the vault stands on an islet off the X Layer quarter, behind a bridge you can walk over; without room or quarter there is none', async () => {
  const { plan, landAt, free, onBridge } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'plan.js')));
  const make = (counts, x) => { let s = 0; const quarters = counts.map((n, q) => ({ id: q === x ? 'eip155:196' : `q${q}`, name: `Q${q}`, houses: Array.from({ length: n }, () => [s++, 0, 3, 1]) })); return { sites: Array.from({ length: s }, (_, i) => [`s${i}.example`, null]), why: [], categories: [], quarters }; };
  const real = [3400, 720, 330, 275, 222, 98, 96, 89, 75, 71, 47, 43, 34, 32, 27, 25, 22, 22, 20, 16, 12, 12, 9, 8, 60];
  const P = plan(make(real, 16)), v = P.vault, q = P.quarters.find((x) => x.id === 'eip155:196'), at = (r) => [Math.cos(v.a) * r, Math.sin(v.a) * r];
  assert.equal(landAt(P, v.x, v.z).q, -3); assert.equal(free(P, v.x, v.z), false, 'not through the vault');
  assert.equal(landAt(P, ...at(q.ro + 6)), null, 'water between'); assert.ok(onBridge(P, ...at(q.ro + 6)));
  for (let r = q.ro - 2; r < v.ri + 4; r += 0.5) assert.ok(free(P, ...at(r)), `you can walk there at ${r - q.ro}`);
  for (const l of P.land) if (l.q !== -3) for (const k of [-1, 0, 1]) for (const r of [v.ri, v.ro]) assert.notEqual(landAt(P, Math.cos(v.a + k * v.half) * r, Math.sin(v.a + k * v.half) * r), l, 'it touches nothing else');
  assert.equal(plan(make(real, -1)).vault, null, 'no X Layer in the scan'); assert.equal(plan(make(real, 0)).vault, null, 'a full ring has no side to the sea'); assert.equal(plan(make([900], 0)).vault, null, 'also when it is the last ring');
  assert.equal(plan(make(real, 2)).vault, null, 'another ring lies outside it');
});

test('mint seals: only in the X Layer quarter, only for hosts on the list on chain, and none when that list is empty or not known', async () => {
  const { listed, sealText, vaultText } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'listed.js')));
  const data = { sites: [['a.example'], ['b.example'], ['shop.workers.dev'], ['c.example']], quarters: [{ id: 'eip155:8453' }, { id: 'eip155:196' }] };
  const houses = [[0, 0], [0, 1], [1, 1], [2, 1], [3, 1]].map(([site, q], i) => ({ i, site, q })), s = (hosts, good, tested) => ({ hosts, good_days: good, tested_days: tested });
  const answer = { known: true, on_chain: { total: 4, tested: '2026-12-31' }, sellers: [s(['api.a.example'], 30, 30), s(['x.a.example'], 9, 10), s(['shop.workers.dev'], 7, 7), s(['notb.example', 'b.example.evil'], 8, 8)], off: [s(['pay.shop.workers.dev'], 3, 30), s(['c.example'], 0, 2)] };
  const r = listed(answer, data, houses);
  assert.deepEqual([...r.on], [[1, { good: 9, tested: 10, addresses: 2, refused: 0 }], [3, { good: 7, tested: 7, addresses: 1, refused: 1 }]]); assert.deepEqual([r.state, r.total, r.day], ['on', 4, '2026-12-31']);
  for (const bad of [null, undefined, {}, { ...answer, known: false }, { ...answer, on_chain: { total: 0 } }, { ...answer, sellers: undefined }]) assert.equal(listed(bad, data, houses).on.size, 0);
  assert.equal(listed(answer, { ...data, quarters: [{ id: 'eip155:8453' }] }, houses).on.size, 0);
  // "empty" only when the chain says so; without an answer the page claims nothing
  assert.deepEqual([null, {}, { ...answer, known: false }, { known: false, on_chain: { total: 0 } }].map((a) => listed(a, data, houses).state), ['unread', 'unread', 'unread', 'empty']);
  assert.match(vaultText({ state: 'empty' }), /still empty/); assert.doesNotMatch(vaultText({ state: 'unread' }), /empty|\d+ address/); assert.match(vaultText(r), /^the 4 addresses/); assert.match(vaultText({ state: 'on', total: 1 }), /^the 1 address on/);
  // the least good of several, the address that is off the list, and a seller where nothing can be paid
  assert.match(sealText(r.on.get(1), 3), /: the least good of its 2 payout addresses was good on 9 of the 10 days it was tested\. An Agent Vault can pay it\.$/);
  assert.match(sealText(r.on.get(3), 3), /^1 of its 2 payout addresses is on the signed seller list of X Layer: that one was good on 7 of the 7 days it was tested\. An Agent Vault can pay there, not to the rest\.$/);
  assert.match(sealText({ good: 3, tested: 3, addresses: 1, refused: 0 }, 0), /but nothing here can be paid now\.$/);
});

test('searching a network: by name, id or the usual short name, the best first; an address of the page can name one', async () => {
  const { networksLike, quarterNamed } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'listed.js')));
  const Q = [['eip155:8453', 'Base', 90], ['solana', 'Solana', 50], ['eip155:196', 'X Layer', 22], ['small', 'Smaller networks', 60], ['eip155:56', 'BNB Chain', 30], ['eip155:480', 'World Chain', 40], ['xrpl', 'XRP Ledger', 35]].map(([id, name, n]) => ({ id, name, houses: Array(n).fill(id === 'small' ? [0, 0, 1, 1, null, 'Hedera'] : 0) })), like = (t) => networksLike(t, Q).map((i) => Q[i].name);
  for (const t of ['x layer', 'xlayer', 'X-Layer', '196', 'eip155:196', 'okx']) assert.equal(like(t)[0], 'X Layer', t);
  assert.deepEqual(like('sol'), ['Solana']); assert.deepEqual(like('chain'), ['World Chain', 'BNB Chain']); assert.deepEqual(like('bsc'), ['BNB Chain']); assert.deepEqual(like('x'), ['XRP Ledger', 'X Layer']); assert.deepEqual(like('fizzl'), []);
  assert.deepEqual(like(''), ['Base', 'Solana', 'World Chain', 'XRP Ledger', 'BNB Chain', 'X Layer', 'Smaller networks']);
  assert.deepEqual(['x-layer', 'X Layer', 'eip155:196', 'xlayer', '196', 'bsc', 'Hedera', 'x', 'nothing', '', null].map((t) => quarterNamed(t, Q)), [2, 2, 2, 2, 2, 4, 3, -1, -1, -1, -1]); // a whole name, never a part of one
});

test('the little figure stands only where you can walk: not on a roof, not in the water, not in a closed garden, and never with its nose to a wall', async () => {
  const { plan, putDown, free, landAt, onBridge } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'plan.js')));
  let s = 0; const counts = [900, 300, 40, 22, 12, 9], P = plan({ sites: Array.from({ length: 1400 }, (_, i) => [`s${i}.example`, null]), why: [], categories: [], quarters: counts.map((n, q) => ({ id: q === 3 ? 'eip155:196' : `q${q}`, name: `Q${q}`, houses: Array.from({ length: n }, () => [s++, 0, 1 + (s * 7) % 90, 1]) })) });
  for (const h of P.houses) assert.equal(putDown(P, h.x - h.nx * h.d / 2, h.z - h.nz * h.d / 2), null, 'a roof');
  const g = P.rings[0]; assert.equal(putDown(P, 0, (P.core + g.ri) / 2 + 0.01) === null || Boolean(landAt(P, 0, (P.core + g.ri) / 2)) || P.bridges.some((b) => Math.hypot(b.x, b.z - (P.core + g.ri) / 2) < 15), true, 'a canal');
  assert.equal(putDown(P, P.R * 2, 0), null, 'the sea');
  const gardens = [], places = []; let n = 0, wall = 0; for (let i = 0; i < 4000; i++) { const a = i * 2.399, r = P.R * Math.sqrt(i / 4000), x = Math.cos(a) * r, z = Math.sin(a) * r, p = putDown(P, x, z, 1, 0); if (free(P, x, z, 0.5)) { if (p && Math.hypot(p.x - x, p.z - z) > 0.01) assert.fail('moved from a good place'); if (!p) gardens.push([x, z]); } if (!p) continue; n++; places.push(p);
    assert.ok(free(P, p.x, p.z, 0.5)); assert.ok(Math.hypot(p.x - x, p.z - z) <= 1.51, 'at most a step aside');
    if (P.houses.some((h) => { const dx = p.x - Math.sin(p.yaw) * 5 - h.x, dz = p.z - Math.cos(p.yaw) * 5 - h.z, v = -(dx * h.nx + dz * h.nz); return Math.abs(dx * h.nz - dz * h.nx) < h.w / 2 && v > 0 && v < h.d; })) wall++; }
  assert.ok(n > 800, `${n} places`); assert.ok(wall < n * 0.01, `${wall} of ${n} look at a wall`);
  // from every place a bridge can be reached on foot, and from the refused ones none (followed here on a grid of its own)
  const reach = (x, z) => { const S = 0.45, seen = new Set(['0,0']); let todo = [[0, 0]]; while (todo.length) { const next = []; for (const [i, j] of todo) { if (onBridge(P, x + i * S, z + j * S, 0.5)) return true; for (const [a, b] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]]) if (!seen.has(`${a},${b}`) && free(P, x + a * S, z + b * S, 0.5)) { seen.add(`${a},${b}`); next.push([a, b]); } } todo = next; } return false; };
  assert.ok(gardens.length > 100, `${gardens.length} gardens`); for (let i = 0; i < gardens.length; i += 9) assert.equal(reach(...gardens[i]), false, 'refused, but you could walk out'); for (let i = 0; i < places.length; i += 60) assert.equal(reach(places[i].x, places[i].z), true, 'a closed garden');
  // where the view is as free on all sides it looks the way the map did
  const sea = P.bridges.find((b) => b.long); for (const [vx, vz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const p = putDown(P, sea.x + sea.dx * 40, sea.z + sea.dz * 40, vx, vz); assert.ok(-Math.sin(p.yaw) * vx - Math.cos(p.yaw) * vz > 0.9, `${vx},${vz}`); }
});

test('the boats: every shape is sound, fits its berth, and flies the flag from its own pole', async () => {
  const { fleet } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'boats.js')));
  const f = fleet(2), size = [[7, 2.3], [8.4, 2.7], [17, 4.4]], xyz = (g) => g.attributes.position.array; // what city.js keeps free for each kind
  const reach = (list, k) => Math.max(...list.map((g) => { let m = 0; const p = xyz(g); for (let i = k; i < p.length; i += 3) m = Math.max(m, Math.abs(p[i])); return m; }));
  f.boats.forEach((versions, kind) => versions.forEach((list, v) => {
    const at = `${kind}.${v}`; for (const g of list) { assert.ok(xyz(g).every(Number.isFinite), at); assert.equal(g.userData.c.length, 3, at); }
    assert.ok(reach(list, 0) < size[kind][0] / 2 + 0.6, `${at} is too long`); assert.ok(reach(list, 2) < size[kind][1] / 2 + 0.15, `${at} is too wide`);
    const faces = list.reduce((n, g) => n + (g.index ? g.index.count : g.attributes.position.count) / 3, 0); assert.ok(faces < 9000, `${at} has ${faces} faces`);
  }));
  // a hull is seen from outside: its skin (the first shape) faces away from the middle of the boat
  for (const [kind, v] of [[0, 0], [1, 0], [2, 2]]) { const g = f.boats[kind][v][0], p = xyz(g), n = g.attributes.normal.array; let out = 0, all = 0; for (let i = 0; i < p.length; i += 3) if (Math.abs(p[i + 2]) > 0.5) { all++; if (p[i + 2] * n[i + 2] > 0) out++; } assert.ok(all > 50 && out > all * 0.95, `${kind}.${v}: ${out} of ${all}`); }
  assert.deepEqual(f.flags.map(([kind, versions]) => [kind, versions]), [[0, [0, 1]], [1, [0, 1]], [2, [0, 1]], [2, [2, 3]]]); // not over a cover
  const hoist = (g) => { const p = xyz(g); let x = Infinity, y = 0, z = 0; for (let i = 0; i < p.length; i += 3) if (p[i] < x) [x, y, z] = [p[i], p[i + 1], p[i + 2]]; return [x, y, z]; };
  for (const [list, flag] of [...f.flags.flatMap(([k, vs, g]) => vs.map((v) => [f.boats[k][v], g])), [f.tour.solid, f.tourFlag]]) { const [x, , z] = hoist(flag); assert.ok(list.some((g) => { const p = xyz(g); let near = true, top = -9; for (let i = 0; i < p.length; i += 3) { near = near && Math.abs(p[i] - x) < 0.06 && Math.abs(p[i + 2] - z) < 0.06; top = Math.max(top, p[i + 1]); } return near && top > 1.4; }), 'a flag without a pole'); }
});

test('the boats lie clear of bridges, their ropes reach them whichever way they lie, and the canal boats fit under the arches', async () => {
  const { fleet, berths, rounds, SIZE } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'boats.js')));
  const { plan, arches } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'plan.js')));
  const up = 2, f = fleet(up), xyz = (g) => g.attributes.position.array;
  const points = (g) => { const p = xyz(g), out = []; for (let i = 0; i < p.length; i += 3) out.push([p[i], p[i + 1], p[i + 2]]); return out; };
  // In the frame of the ropes the quay is at +z; a boat that is turned lies half a circle round.
  for (const turn of [0, 1]) for (const kind of [0, 1]) for (const list of f.boats[kind]) {
    const hull = list.slice(0, 5).flatMap(points).map(([x, y, z]) => (turn ? [-x, y, -z] : [x, y, z])), at = `kind ${kind}, turn ${turn}`;
    const ropes = f.rigs[turn][kind].filter((g) => { const p = points(g); return Math.max(...p.map((q) => q[2])) > SIZE[kind][1] / 2 + 0.9 && Math.min(...p.map((q) => q[2])) < SIZE[kind][1] / 2; });
    assert.equal(ropes.length, 2, at);
    for (const r of ropes) {
      const p = points(r), end = p.filter((q) => q[2] < Math.min(...p.map((v) => v[2])) + 0.04), near = Math.min(...end.flatMap((q) => hull.map((h) => Math.hypot(q[0] - h[0], q[1] - h[1], q[2] - h[2]))));
      assert.ok(near < 0.2, `${at}: a rope stops ${near.toFixed(2)} m from the boat`);
      assert.ok(p.some((q) => q[2] > SIZE[kind][1] / 2 + 0.9 && Math.abs(q[1] - up) < 0.1), `${at}: a rope that does not reach the quay`);
    }
  }
  // An ark's gangplank ends at its door, on both sides.
  const middle = (g, k) => { const v = points(g).map((q) => q[k]); return (Math.min(...v) + Math.max(...v)) / 2; }, wide = (g, k) => { const v = points(g).map((q) => q[k]); return Math.max(...v) - Math.min(...v); };
  for (const turn of [0, 1]) {
    const plank = f.rigs[turn][2].find((g) => Math.abs(wide(g, 0) - 0.78) < 0.01 && wide(g, 2) > 1), s = turn ? -1 : 1;
    assert.ok(plank, 'a gangplank'); assert.ok(f.boats[2][0].some((g) => Math.abs(wide(g, 0) - 0.96) < 0.01 && Math.abs(wide(g, 1) - 1.92) < 0.01 && middle(g, 2) * s > 1.8 && Math.abs(middle(g, 0) - s * middle(plank, 0)) < 0.01), `a door at the plank, turn ${turn}`);
  }
  const counts = [3400, 720, 330, 275, 222, 98, 96, 89, 75, 71, 47, 43, 34, 32, 27, 25, 22, 22, 20, 16, 12, 12, 9, 8, 60]; let n = 0;
  const quarters = counts.map((c, q) => ({ id: q === 16 ? 'eip155:196' : `q${q}`, name: `Q${q}`, houses: Array.from({ length: c }, () => [n++, 0, 3, 1]) }));
  const P = plan({ sites: Array.from({ length: n }, (_, i) => [`s${i}.example`, null]), why: [], categories: [], quarters }), all = berths(P);
  assert.ok(all.length > 60 && all.some((b) => b.turn) && all.some((b) => !b.turn));
  for (const b of all) { const [L, W] = SIZE[b.kind], c = Math.cos(b.y), s = Math.sin(b.y); for (const br of P.bridges) for (let i = -L / 2; i <= L / 2; i += 0.25) for (const w of [-W / 2, W / 2]) {
    const x = b.x + c * i + s * w - br.x, z = b.z - s * i + c * w - br.z; assert.ok(Math.abs(x * br.dx + z * br.dz) > br.len / 2 || Math.abs(-x * br.dz + z * br.dx) > br.w / 2 + 0.4, 'a boat in a bridge');
  } }
  // The middle arch is over the middle of the canal, where the canal boats go, all one way on a canal and never into each other.
  const tours = rounds(P), half = Math.max(...f.tour.solid.flatMap((g) => points(g).map((q) => Math.abs(q[2]))));
  assert.ok(tours.length >= 4);
  for (const t of tours) {
    const over = P.bridges.filter((b) => !b.side && Math.abs(Math.hypot(b.x, b.z) - t.r) < b.len / 2 && Math.abs(b.x * b.dz - b.z * b.dx) < 1); assert.ok(over.length, 'a canal without a bridge says nothing here');
    for (const b of over) { const off = Math.abs(Math.hypot(b.x, b.z) - t.r), a = arches(b); assert.equal(a.na % 2, 1); assert.ok(off + half < a.half, `a canal boat of ${half.toFixed(2)} m to each side, ${off.toFixed(2)} m off the middle of an arch of ${a.half.toFixed(2)}`); }
    for (const o of tours) if (o !== t && o.r === t.r) { assert.equal(o.d, t.d); assert.ok(2 * t.r * Math.abs(Math.sin((o.a - t.a) / 2)) > 20); }
  }
});

test('the anchor stands on the square, clear of the tower: you walk round it, and can stand in front of it', async () => {
  const { plan, free, landAt } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'plan.js')));
  const P = plan({ quarters: [{ id: 'a', name: 'a', color: '#ffffff', houses: Array.from({ length: 300 }, (_, i) => [i, 1 + i % 9, 1, 0, 0]) }], sites: Array.from({ length: 300 }, (_, i) => [`s${i}.example`, 1, 9, 0]) }), A = P.anchor, r = Math.hypot(A.x, A.z), at = (d) => [Math.cos(A.a) * d, Math.sin(A.a) * d];
  assert.equal(landAt(P, A.x, A.z).q, -1); assert.equal(free(P, A.x, A.z), false, 'not through the anchor');
  assert.ok(r + 6 < P.core && r > 14, 'on the paving, and not in the tower'); for (const d of [11, 15]) assert.ok(free(P, ...at(r + d)), `a place to stand, ${d} m away`);
});

test('the card of the anchor gives a day only when its signature holds and is tied to it on chain', async () => {
  const { anchorText, anchorOf } = await import(pathToFileURL(path.join(PUBLIC, 'town', 'listed.js')));
  const root = 'ab'.repeat(32), tx = 'cd'.repeat(32), good = { day: '2026-12-30', root, tx, check: { valid: true, algorithm: 'ML-DSA-65' }, on_chain: { binds: true }, pq_cosignature: { classicalPayloadDigest: root } };
  assert.deepEqual(anchorText(good), { day: '30 December', root, tx: `https://ccdexplorer.io/mainnet/transaction/${tx}` });
  for (const bad of [null, {}, { ...good, check: { valid: false, algorithm: 'ML-DSA-65' } }, { ...good, check: { valid: true, algorithm: 'ed25519' } }, { ...good, check: undefined }, { ...good, on_chain: { binds: false } }, { ...good, on_chain: null }, { ...good, tx: 'javascript:alert(1)' }, { ...good, tx: null }, { ...good, root: 'x' }, { ...good, day: 'today' }, { ...good, pq_cosignature: { classicalPayloadDigest: tx } }]) assert.equal(anchorText(bad), null, JSON.stringify(bad)?.slice(0, 80));
  const asks = [], from = (days) => async (day) => { asks.push(day); if (days[day] === 'down') throw new Error('down'); return days[day] ?? null; }, old = { ...good, day: '2026-12-29' };
  assert.deepEqual([(await anchorOf('2026-12-30T05:01:14Z', from({ '2026-12-30': good }))).same, asks.splice(0)], [true, ['2026-12-30']]);
  for (const now of [null, 'down', { ...good, check: { valid: false } }]) { const a = await anchorOf('2026-12-30T05:01:14Z', from({ '2026-12-30': now, '2026-12-29': old })); assert.deepEqual([a.day, a.same, asks.splice(0)], ['29 December', false, ['2026-12-30', '2026-12-29']]); }
  assert.equal(await anchorOf('2026-12-30T05:01:14Z', from({ '2026-12-30': 'down', '2026-12-29': 'down' })), null);
});

test('the anchor is reached from the button, its label and a click on it, and the button hands the keys back to the city', () => {
  const app = fs.readFileSync(path.join(PUBLIC, 'town', 'app.js'), 'utf8');
  assert.match(app, /\$\('#bAnchor'\)\.onclick = \(\) => \{ \$\('#view'\)\.focus\([^)]*\); anchor\(true\); \}/); assert.match(app, /add\('The anchor',[^\n]*=> anchor\(true\)\)/); assert.match(app, /if \(h === 'anchor'\) \{[^\n]*return anchor\(true\); \}/); assert.match(app, /card\('anchor'\);[^\n]*today\(\);/);
});
