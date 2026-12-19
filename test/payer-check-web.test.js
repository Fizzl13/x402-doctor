// The free payer check for people: GET /payer-check (the 3D page) and POST /api/payer-check (3 a day per visitor).
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');

const W = '0x3A5dB87d8fCF46ccA13bd7155982A32e2e24b2b0';
let api;
let server;
const calls = [];
let failNext = false;

test.before(async () => {
  const payerCluster = {
    lookup: async (address) => {
      calls.push(address);
      if (failNext) { failNext = false; throw Object.assign(new Error('Base RPC unreachable (timeout)'), { statusCode: 503, code: 'chain_unavailable' }); }
      return { address, network: 'eip155:8453', verdict: 'caution', reasons: ['small_funding_from_busy_wallet'], funder: { address: '0x6ab0bc1d16a9d59504cfa858def210f9ddadd53d', kind: 'eoa', sent_txs: 498, funding: { amount: '0.136325', asset: 'USDC', time: '2026-09-21T15:24:47.000Z', tx: '0xa5' } }, wallet: { funded: '2026-09-21T15:24:47.000Z', age_days: 88 }, cluster: { same_funder_asked: 1 }, sanctions_screen: 'done' };
    },
  };
  const app = createApp({ allowPrivate: true, env: { AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25', DOCTOR_WARM_BAZAAR_INDEX: '0' }, payerCluster, bazaarIndex: { lookup: async () => ({}) }, trustIndex: { lookup: async () => null, seller: async () => null, refresh: () => Promise.resolve(), summary: () => ({}) } });
  api = await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });
});
test.after(() => server.close());

const post = (body) => fetch(`${api}/api/payer-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('the page and its script are served', async () => {
  const page = await fetch(`${api}/payer-check`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Is this wallet part of a swarm\?/);
  assert.match(html, /\/payer-check\.js/);
  assert.equal((await fetch(`${api}/payer-check.js?v=1`)).status, 200);
  assert.equal((await fetch(`${api}/vendor/three.min.js`)).status, 200);
});

test('free check: bad input is a 400 and costs nothing; a chain failure costs nothing; 3 a day, then 429 with the paid API', async () => {
  assert.equal((await post({ address: '0x123' })).status, 400);
  assert.equal((await post({ address: W, network: 'solana' })).status, 400);
  assert.equal(calls.length, 0, 'no lookup for bad input');

  failNext = true;
  const failed = await post({ address: W });
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'no-store');

  for (const left of [2, 1, 0]) {
    const res = await post({ address: W });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verdict, 'caution');
    assert.equal(body.free_left, left);
  }
  const over = await post({ address: W });
  assert.equal(over.status, 429);
  const body = await over.json();
  assert.equal(body.error, 'free_limit');
  assert.equal(body.paid_api, '/api/v1/payer-cluster');
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.equal(calls.length, 4, 'the over-limit call did not look anything up');
});
