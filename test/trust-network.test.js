// The per-network view of the Trust Index (/api/trust/network, the /xrpl page) and what the scan records for it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTrustIndex, networkViewFor } = require('../lib/trust-index');
const { buildViews } = require('../lib/trust-views');
const { createTrustReader } = require('../lib/trust-reader');
const { unpayableOf, mergeIndex } = require('../lib/trust-scan');
const { preflight } = require('../lib/preflight');

test('unpayableOf: offered x402 networks that would not settle, with their first problem; none when all settle', () => {
  const out = unpayableOf([
    { protocol: 'x402', network: 'eip155:8453', payable: true, problems: [] },
    { protocol: 'x402', network: 'xrpl:0', payable: false, problems: ['payTo has no trust line for RLUSD'] },
    { protocol: 'x402', network: 'xrpl:0', payable: true, problems: [] },
    { protocol: 'x402', network: 'algorand:x', payable: false, problems: ['not opted in'] },
    { protocol: 'mpp', network: 'tempo', payable: false, problems: ['expired'] },
  ]);
  assert.deepEqual(out, { unpayable: { 'algorand:x': 'not opted in' } }, 'a network payable through another option is not unpayable; MPP is left out');
  assert.deepEqual(unpayableOf([{ protocol: 'x402', network: 'eip155:8453', payable: true }]), {});
});

const INCENTIV = 'eip155:24101';
const INCENTIV_USDC = '0x16e43840d8D79896A389a3De85aB0B0210C05685';
const PAY_TO = '0x98886846918c7deBe86E1D74E249DCDd64a9D367';
const own = (more) => ({ protocol: 'x402', network: INCENTIV, scheme: 'incentiv-eoa-tx', client: 'custom', payable: false, problems: [], pay_to: PAY_TO, ...more });

test('unpayableOf: an option with nothing wrong in a scheme of its own is own_client, never "not payable"', () => {
  assert.deepEqual(unpayableOf([own(), own({ scheme: 'incentiv-userop' }), own()]), { own_client: { [INCENTIV]: ['incentiv-eoa-tx', 'incentiv-userop'] } });
  assert.deepEqual(unpayableOf([own({ problems: ['asset is not USDC on Incentiv'] })]), { unpayable: { [INCENTIV]: 'asset is not USDC on Incentiv' } }, 'a real problem stays one');
  assert.deepEqual(unpayableOf([own({ problems: ['no entryPoint'], scheme: 'incentiv-userop' }), own()]), { own_client: { [INCENTIV]: ['incentiv-eoa-tx'] } }, 'the other scheme still works');
  assert.deepEqual(unpayableOf([own({ network: 'eip155:8453' }), { protocol: 'x402', network: 'eip155:8453', scheme: 'exact', payable: true, problems: [] }]), {}, 'a standard option there settles');
  assert.match(unpayableOf([own({ pay_to: '0x000000000000000000000000000000000000dEaD' })]).unpayable[INCENTIV], /burn address/);
  assert.deepEqual(unpayableOf([own({ protocol: 'mpp' })]), {});
  for (const network of ['constructor', '__proto__', 'toString']) assert.deepEqual(Object.entries(unpayableOf([own({ network, scheme: 'nvm:erc4626', client: 'nevermined' }), own()]).own_client).map(([n]) => n), [network, INCENTIV], 'a network name of the seller\'s own making');
  assert.equal(unpayableOf([own({ network: { a: 1 }, client: 'nevermined' })]).own_client, undefined);
  // A scheme x402 Doctor doesn't know may be a typo: it stays unpayable, by name.
  assert.deepEqual(unpayableOf([own({ network: 'eip155:1', scheme: 'eip3009' })]), { unpayable: { 'eip155:1': 'scheme "eip3009" is not one that standard x402 clients pay' } });
  assert.match(unpayableOf([own({ scheme: 'Exact' })]).unpayable[INCENTIV], /"Exact"/);
  assert.match(unpayableOf([own({ scheme: ['incentiv-eoa-tx'] })]).unpayable[INCENTIV], /not one that standard/);
  assert.deepEqual(unpayableOf([own({ network: 'cloudflare:402', scheme: 'batch-settlement', client: 'cloudflare' })]), { own_client: { 'cloudflare:402': ['batch-settlement'] } });
  assert.equal(unpayableOf(['a', 'b', 'c', 'd', 'e'].map((x) => own({ scheme: `nvm:${x.repeat(90)}`, client: 'nevermined' }))).own_client[INCENTIV].map((x) => x.length).join(), '40,40,40,40');
});

test('a real 402 with Base and Incentiv: the preflight and the scan\'s record agree', async () => {
  const option = (more) => ({ amount: '10000', maxTimeoutSeconds: 120, ...more });
  const accepts = [
    option({ scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x8180A3CB090815D50dE7D786fA98f4a908E70cD0', extra: { name: 'USD Coin', version: '2' } }),
    option({ scheme: 'incentiv-eoa-tx', network: INCENTIV, asset: INCENTIV_USDC, payTo: PAY_TO, extra: { paymentFlow: 'upfront' } }),
    option({ scheme: 'incentiv-userop', network: INCENTIV, asset: INCENTIV_USDC, payTo: PAY_TO, extra: { entryPoint: '0x3eC61c5633BBD7Afa9144C6610930489736a72d4', paymentFlow: 'upfront' } }),
  ];
  const url = 'https://api.seller.example/v1/chat/completions';
  const run = async (list) => {
    const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url }, accepts: list })).toString('base64');
    const p = await preflight(url, { safeFetch: async () => ({ status: 402, headers: new Headers({ 'payment-required': header }), body: '{}', json: {} }), method: 'POST' });
    return { networks: p.options.filter((o) => o.payable).map((o) => o.network), ...unpayableOf(p.options) };
  };
  assert.deepEqual(await run(accepts), { networks: ['eip155:8453'], own_client: { [INCENTIV]: ['incentiv-eoa-tx', 'incentiv-userop'] } });
  assert.match((await run([accepts[0], { ...accepts[1], asset: PAY_TO }])).unpayable[INCENTIV], /not USDC on Incentiv/);
});

test('byNetwork and seller: own_client is counted apart, with who can pay it', async () => {
  const index = {
    updated: '2026-12-29T00:38:43Z', days: ['2026-12-28', '2026-12-29'],
    resources: {
      a: { url: 'https://api.seller.ai/a', m: 'POST', h: 'gg', d: 'A', last: { verdict: 'go', price_usd: 0.01, networks: ['eip155:8453'], own_client: { [INCENTIV]: ['incentiv-eoa-tx', 'incentiv-userop'] } } },
      b: { url: 'https://api.seller.ai/b', m: 'GET', h: 'gg', d: 'B', last: { verdict: 'go', price_usd: 0.01, networks: ['eip155:8453'], unpayable: { [INCENTIV]: 'asset is not USDC on Incentiv' } } },
      c: { url: 'https://other.ai/c', m: 'GET', h: 'gn', d: 'C', last: { verdict: 'no_go', networks: [], own_client: { [INCENTIV]: ['incentiv-eoa-tx'] } } },
    },
  };
  const ti = createTrustIndex({ url: 'http://index.test', fetchImpl: async () => new Response(JSON.stringify(index)) });
  const v = await ti.byNetwork(INCENTIV, { waitMs: 1000 });
  assert.deepEqual([v.endpoints, v.payable_now, v.own_client_now], [3, 0, 1]);
  const a = v.resources.find((r) => r.url.endsWith('/a'));
  assert.deepEqual([a.payable, a.own_client, a.networks], [false, ['incentiv-eoa-tx', 'incentiv-userop'], [INCENTIV]]);
  assert.match(a.problem, /^Needs a client built for "incentiv-eoa-tx" or "incentiv-userop"; standard x402 clients don't pay it\.$/);
  const b = v.resources.find((r) => r.url.endsWith('/b'));
  assert.deepEqual([b.problem, b.own_client], ['asset is not USDC on Incentiv', undefined]);
  assert.ok(ti.networkKeys().includes(INCENTIV));
  const family = await ti.byNetwork('eip155');
  const fa = family.resources.find((r) => r.url.endsWith('/a'));
  assert.deepEqual([fa.payable, fa.problem, fa.networks, fa.own_client], [true, null, ['eip155:8453', INCENTIV], ['incentiv-eoa-tx', 'incentiv-userop']], 'payable on Base, and Incentiv is still named');
  assert.deepEqual([family.payable_now, family.own_client_now], [2, 0], 'no endpoint in both counts');
  assert.deepEqual((await ti.sellerEndpoints('seller.ai')).endpoints.find((e) => e.url.endsWith('/a')).own_client, { [INCENTIV]: ['incentiv-eoa-tx', 'incentiv-userop'] });
  const crawl = await (() => { const t = createTrustIndex({ url: 'http://index.test', fetchImpl: async () => new Response(JSON.stringify({ ...index, resources: { x: { url: 'https://paper.example/x', m: 'GET', h: 'gc', last: { verdict: 'caution', networks: [], own_client: { 'cloudflare:402': ['batch-settlement'] } } } } })) }); return t.byNetwork('cloudflare', { waitMs: 1000 }); })();
  assert.match(crawl.resources[0].problem, /registered with Cloudflare/);
});

test('mergeIndex keeps own_client of the latest scan, and drops it when the option is gone', () => {
  const r = (more) => ({ key: 'k', url: 'https://api.seller.ai/a', method: 'GET', verdict: 'go', codes: [], price_usd: 0.01, networks: ['eip155:8453'], ms: 5, ...more });
  const one = mergeIndex(null, [r({ own_client: { [INCENTIV]: ['incentiv-eoa-tx'] } })], { date: '2026-12-29' });
  assert.deepEqual(Object.values(one.resources)[0].last.own_client, { [INCENTIV]: ['incentiv-eoa-tx'] });
  assert.equal(Object.values(mergeIndex(one, [r()], { date: '2026-12-30' }).resources)[0].last.own_client, undefined);
});

test('byNetwork: endpoints offering XRPL, payable or not and why, grouped per seller site', async () => {
  const index = {
    updated: '2026-10-07T06:00:00Z', days: ['2026-10-06', '2026-10-07'],
    resources: {
      a: { url: 'https://pay.seller.ai/a', m: 'GET', h: 'gg', d: 'A', last: { verdict: 'go', price_usd: 0.01, networks: ['eip155:8453', 'xrpl:0'] } },
      b: { url: 'https://api.seller.ai/b', m: 'GET', h: 'gn', d: 'B', last: { verdict: 'go', price_usd: 0.02, networks: ['eip155:8453'], unpayable: { 'xrpl:0': 'payTo has no trust line for RLUSD' } } },
      c: { url: 'https://x.run.app/c', m: 'GET', h: 'g', last: { verdict: 'go', networks: ['xrpl:0'] } },
      d: { url: 'https://base.only/d', m: 'GET', h: 'g', last: { verdict: 'go', networks: ['eip155:8453'] } },
      e: { url: 'https://mpp.example/e', p: 'mpp', h: 'g', last: { verdict: 'go', networks: ['xrpl:0'] } },
      f: { url: 'https://gone.example/f', m: 'GET', h: 'g-', last: { verdict: 'go', networks: ['xrpl:0'] } }, // not in the latest scan
    },
  };
  const ti = createTrustIndex({ url: 'http://index.test', fetchImpl: async () => new Response(JSON.stringify(index)) });
  const v = await ti.byNetwork('xrpl', { waitMs: 1000 });
  assert.equal(v.endpoints, 3);
  assert.equal(v.payable_now, 2);
  const b = v.resources.find((r) => r.url.endsWith('/b'));
  assert.equal(b.payable, false);
  assert.match(b.problem, /trust line/);
  assert.deepEqual(v.sellers.map((s) => [s.host, s.endpoints, s.payable]), [['seller.ai', 2, 1], ['x.run.app', 1, 1]]);
  assert.equal((await ti.byNetwork('xrpl:0')).endpoints, 3);
  assert.equal((await ti.byNetwork('algorand')).endpoints, 0);
});

test('GET /algorand and /xrpl: the per-network Trust Index pages, linked to each other', async (t) => {
  const { createApp } = require('../server.js');
  const app = createApp({ env: {}, status: { snapshot: async () => ({}) } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const algo = await (await fetch(`${base}/algorand`)).text();
  assert.match(algo, /<title>x402 on Algorand/);
  assert.match(algo, /\/api\/trust\/network\?network=algorand/);
  assert.match(algo, /opted in to USDC|USDC opt-in/);
  assert.match(algo, /href="\/xrpl"/);
  assert.match(await (await fetch(`${base}/xrpl`)).text(), /href="\/algorand"/);
});

const SOL = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const ALGO = 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=';

test('networkViewFor: the full name of a mainnet with capitals gives its family, a testnet or a typo never does', () => {
  for (const [asked, key] of [[' XRPL ', 'xrpl'], ['EIP155:8453', 'eip155:8453'], ['near:mainnet', 'near:mainnet'], [SOL, 'solana'], [SOL.toLowerCase(), 'solana'], [ALGO, 'algorand'], [ALGO.slice(0, 41), 'algorand'], ['starknet:SN_MAIN', 'starknet']]) assert.deepEqual(networkViewFor(asked), { key }, asked);
  for (const [asked, family] of [['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'solana'], ['starknet:SN_SEPOLIA', 'starknet'], ['eip155:Base', 'eip155'], ['Hedera:Mainnet', null]]) assert.deepEqual(networkViewFor(asked), { key: asked.toLowerCase(), unlisted: true, family }, asked);
  for (const bad of [undefined, null, '', 'x', 'a b', 'solana:', 'solana:a:b', '../x', 'solana:<b>', ['xrpl', 'solana'], { a: 1 }, `solana:${'A'.repeat(65)}`]) assert.equal(networkViewFor(bad), null, JSON.stringify(bad));
});

test('GET /api/trust/network: the full name of Solana, Algorand and Starknet finds what the family has, from the views and from the whole index', async (t) => {
  const { createApp } = require('../server.js');
  const one = (host, networks) => ({ url: `https://${host}/a`, m: 'GET', h: 'g', d: 'A', last: { verdict: 'go', price_usd: 0.01, networks } });
  const index = { updated: '2026-12-30T04:20:00Z', days: ['2026-12-30'], resources: { a: one('sol.example', [SOL]), b: one('algo.example', [ALGO]), c: one('stark.example', ['starknet:SN_MAIN']), d: one('hedera.example', ['hedera:mainnet']), e: one('base.example', ['eip155:8453']) } };
  const files = await buildViews({ index });
  assert.ok(files.has('views/networks/starknet.json'));
  assert.ok(files.get('views/meta.json').networks.includes('starknet'));
  const town = files.get('views/town.json');
  assert.ok(town.quarters.at(-1).houses.some((h) => town.sites[h[0]][0] === 'stark.example' && h[5] === 'Starknet'), 'the seller has a house');
  assert.equal(town.no_house.sellers, 0);
  assert.ok(!files.get('views/atlas.json').networks.includes('starknet'), 'the star map keeps its nine networks');
  const fromFiles = createTrustReader({ base: 'https://views.test/', fetchImpl: async (u) => {
    const path = String(u).slice('https://views.test/'.length);
    return files.has(path) ? new Response(JSON.stringify(files.get(path))) : new Response('', { status: 404 });
  } });
  const whole = createTrustIndex({ url: 'http://index.test', fetchImpl: async () => new Response(JSON.stringify(index)) });
  for (const trustIndex of [fromFiles, whole]) {
    const server = await new Promise((resolve) => { const s = createApp({ env: {}, status: { snapshot: async () => ({}) }, trustIndex }).listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const ask = async (network) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/trust/network?network=${encodeURIComponent(network)}`); return [r.status, await r.json()]; };
    for (const [asked, network, host] of [[SOL, 'solana', 'sol.example'], [ALGO, 'algorand', 'algo.example'], ['starknet:SN_MAIN', 'starknet', 'stark.example'], ['starknet', 'starknet', 'stark.example'], ['Hedera:Mainnet', 'hedera:mainnet', 'hedera.example'], ['eip155:8453', 'eip155:8453', 'base.example']]) {
      const [status, d] = await ask(asked);
      assert.deepEqual([status, d.network, d.endpoints, d.resources?.[0]?.host], [200, network, 1, host], asked);
    }
    assert.deepEqual((await ask('eip155:999'))[1].endpoints, 0);
    assert.deepEqual(await ask('hedera:Testnet'), [400, { error: 'no list for this network' }], 'no hint to a family without a view');
    for (const [asked, family] of [['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'solana'], ['starknet:SN_SEPOLIA', 'starknet'], ['eip155:Base', 'eip155']]) {
      const [status, d] = await ask(asked);
      assert.equal(status, 400, asked);
      assert.match(d.error, new RegExp(`network=${family},`), 'not the numbers of the family, and not 0');
    }
    assert.equal((await ask('solana:a:b'))[0], 400);
  }
});
