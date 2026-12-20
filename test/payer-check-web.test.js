// The free payer check for people: GET /payer-check (the 3D page) and POST /api/payer-check (3 a day per visitor).
process.env.BASE_RPC_URL = 'http://127.0.0.1:1';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, createDailyQuota, visitorKeyOf } = require('../server');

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
  const app = createApp({ allowPrivate: true, env: { AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25', DOCTOR_WARM_BAZAAR_INDEX: '0' }, webCluster: payerCluster, bazaarIndex: { lookup: async () => ({}) }, trustIndex: { lookup: async () => null, seller: async () => null, refresh: () => Promise.resolve(), summary: () => ({}) } });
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
  assert.equal((await fetch(`${api}/payer-check.js?v=2`)).status, 200);
  assert.equal((await fetch(`${api}/vendor/three.min.js`)).status, 200);
  // The link card on X and elsewhere: a large image that is really served.
  assert.match(html, /twitter:card" content="summary_large_image"/);
  assert.match(html, /og:image" content="https:\/\/x402-doctor\.fizzl\.eu\/og-payer-check\.jpg"/);
  const og = await fetch(`${api}/og-payer-check.jpg`);
  assert.equal(og.status, 200);
  assert.match(og.headers.get('content-type'), /image\/jpeg/);
});

test('the sound script is served, loads before the page script, and the button starts hidden and off', async () => {
  const html = await (await fetch(`${api}/payer-check`)).text();
  const soundAt = html.indexOf('/payer-check-sound.js');
  const pageAt = html.indexOf('/payer-check.js?');
  assert.ok(soundAt > 0 && pageAt > soundAt, 'payer-check-sound.js comes before payer-check.js (both defer, so order holds)');
  assert.match(html, /<button class="sound" id="sound" type="button" aria-pressed="false"[^>]*hidden>/);
  // The on/off word is an inline-block: a leading space in its content would be dropped ("Soundoff"), so a margin spaces it.
  assert.match(html, /\.sound-state \{[^}]*margin-left:/);
  assert.doesNotMatch(html, /\.sound-state::before \{ content: ' /);
  const js = await fetch(`${api}/payer-check-sound.js?v=4`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
});

test('the x402 Doctor home page links to the payer check', async () => {
  const html = await (await fetch(`${api}/`)).text();
  assert.match(html, /<a href="\/payer-check">Payer check<\/a>/);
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

const quiet = { lookup: async () => null, seller: async () => null, refresh: () => Promise.resolve(), summary: () => ({}) };
async function appWith(webCluster, env = {}, extra = {}) {
  const app = createApp({ allowPrivate: true, env: { AGENT_PAYOUT_WALLET: '0x6B0F4651eD42893ab58139938175E4a69f175F25', DOCTOR_WARM_BAZAAR_INDEX: '0', ...env }, webCluster, bazaarIndex: { lookup: async () => ({}) }, trustIndex: quiet, ...extra });
  const s = await new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() };
}
const answer = (address) => ({ address, network: 'eip155:8453', verdict: 'go', reasons: [], funder: null, cluster: null, sanctions_screen: 'done' });

test('parallel free checks cannot skip the quota: slots are taken before the lookup, at most 2 run at once', async () => {
  let started = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const paid = { lookup: async () => { throw new Error('the free route must not use the paid lookup'); } };
  const web = { lookup: async (a) => { started++; await gate; return answer(a); } };
  const srv = await appWith(web, {}, { payerCluster: paid });
  try {
    const p = (body) => fetch(`${srv.url}/api/payer-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    let answered = 0;
    const pending = Array.from({ length: 5 }, () => p({ address: W }).then((r) => { answered++; return r; }));
    // The three busy answers come back while two lookups hold the gate; only then let those finish.
    for (let i = 0; i < 200 && answered < 3; i++) await new Promise((r) => setTimeout(r, 25));
    release();
    const statuses = (await Promise.all(pending)).map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 503, 503, 503]);
    assert.equal(started, 2, 'only two lookups ran');
    // The busy answers gave their slot back: one free check is left, then 429.
    const third = await p({ address: W });
    assert.equal(third.status, 200);
    assert.equal((await third.json()).free_left, 0);
    assert.equal((await p({ address: W })).status, 429);
    const info = await (await fetch(`${srv.url}/api/payer-check`)).json();
    assert.deepEqual(info, { free_per_day: 3, free_left: 0, paid_api: '/api/v1/payer-cluster' });
  } finally { srv.close(); }
});

test('PAYER_CHECK_FREE_PER_DAY=0 switches the free check off; a typo keeps the default', async () => {
  const srv = await appWith({ lookup: async (a) => answer(a) }, { PAYER_CHECK_FREE_PER_DAY: '0' });
  try {
    const res = await fetch(`${srv.url}/api/payer-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: W }) });
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error, 'free_off');
  } finally { srv.close(); }
  const typo = await appWith({ lookup: async (a) => answer(a) }, { PAYER_CHECK_FREE_PER_DAY: 'abc' });
  try {
    assert.equal((await (await fetch(`${typo.url}/api/payer-check`)).json()).free_per_day, 3);
  } finally { typo.close(); }
});

test('a daily cap for everyone together; the free answer names its own cluster scope', async () => {
  const web = { lookup: async (a) => ({ ...answer(a), cluster: { same_funder_asked: 2, scope: 'paid scope' } }) };
  const srv = await appWith(web, { PAYER_CHECK_FREE_TOTAL_PER_DAY: '1' });
  try {
    const p = (ip) => fetch(`${srv.url}/api/payer-check`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ address: W }) });
    const first = await p('10.0.0.1');
    assert.equal(first.status, 200);
    assert.match((await first.json()).cluster.scope, /free page/);
    const second = await p('10.0.0.2');
    assert.equal(second.status, 429);
    const body = await second.json();
    assert.equal(body.error, 'free_limit_all');
    assert.equal(body.free_left, 3, 'another visitor, and its own slot was given back');
    assert.equal((await (await fetch(`${srv.url}/api/payer-check`, { headers: { 'x-forwarded-for': '10.0.0.3' } })).json()).free_left, 0, 'the counter never promises more than is left for everyone');
  } finally { srv.close(); }
});

test('the quota: a full map drops expired and oldest keys, not everyone; give() returns a slot', () => {
  let t = 0;
  const q = createDailyQuota({ perDay: 2, dayMs: 100, now: () => t, maxKeys: 3 });
  const a = q.take('a');
  assert.equal(q.take('a') !== null, true);
  assert.equal(q.take('a'), null);
  q.give('a', a);
  assert.equal(q.left('a'), 1);
  t = 10; q.take('b'); q.take('c');
  t = 20; q.take('d'); // 4 keys > 3: the oldest go (down to 90%), the newest keep their count
  assert.equal(q.left('d'), 1);
  assert.equal(q.left('c'), 1);
  assert.equal(q.left('a'), 2, 'the oldest key was dropped');
});

test('visitor key: IPv4 as is, IPv6 per /64', () => {
  assert.equal(visitorKeyOf('1.2.3.4'), '1.2.3.4');
  assert.equal(visitorKeyOf('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(visitorKeyOf('2001:db8:aa:bb:1:2:3:4'), '2001:db8:aa:bb::/64');
  assert.equal(visitorKeyOf('2001:db8:aa:bb::9'), '2001:db8:aa:bb::/64');
  assert.equal(visitorKeyOf('2001:0db8::1'), '2001:db8:0:0::/64');
  assert.equal(visitorKeyOf('::1'), '0:0:0:0::/64');
});
