// The OFAC SDN screen of payout addresses (lib/sanctions.js) in the pre-payment check and the daily Trust Index
// scan, against local sellers and a stand-in list. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createSafeFetch } = require('../lib/safe-fetch');
const { preflight } = require('../lib/preflight');
const { createSanctions, canScreen, addressKey, listNote } = require('../lib/sanctions');
const { scan, summarize, mergeIndex } = require('../lib/trust-scan');
const { scanShare } = require('../scripts/trust-scan');

const BASE = 'eip155:8453';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const CLEAN = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
// A made-up listed address (stand-in list), written mixed-case in the 402 to check the EVM match ignores case.
const LISTED = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const LIST = {
  list: 'OFAC SDN',
  published: '2026-10-09',
  addresses: [
    { address: LISTED.toLowerCase(), entries: [{ uid: 1, name: 'TEST ENTITY', type: 'Entity', programs: ['CYBER2'], currency: 'ETH' }] },
    { address: 'TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81', entries: [{ uid: 2, name: 'TRON ENTITY', programs: ['SDGT'] }] },
  ],
};

const servers = [];
function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    servers.push(server);
  });
}
test.after(() => servers.forEach((s) => s.close()));

const option = (payTo) => ({ scheme: 'exact', network: BASE, amount: '10000', asset: USDC_BASE, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } });
async function seller(accepts) {
  let origin;
  origin = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
    const challenge = { x402Version: 2, resource: { url: `${origin}${req.url.split('?')[0]}`, mimeType: 'application/json', description: 'x' }, accepts };
    res.statusCode = 402;
    res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
    res.end(JSON.stringify(challenge));
  });
  return `${origin}/paid`;
}

const safeFetch = createSafeFetch({ allowPrivate: true });
const run = (url, sanctions, more = {}) => preflight(url, { ...more, safeFetch, rpcUrl: 'http://127.0.0.1:1', bazaarIndex: { lookup: async () => ({ resource: true, origin: true }) }, sanctions });

test('the list: exact match, EVM and bech32 ignore case, base58 does not; off under node --test unless a list is given', async () => {
  const s = createSanctions({ list: LIST, now: () => 0 });
  assert.equal(s.check(LISTED).listed, true);
  assert.equal(s.check(LISTED.toLowerCase()).entries[0].name, 'TEST ENTITY');
  assert.equal(s.check(CLEAN).listed, false);
  assert.equal(s.check('TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81').listed, true);
  assert.equal(s.check('tniq9axbp9ejuqhdhrwrfvaa8u3gquzh81').listed, false);
  assert.equal(addressKey('BC1QXYZ'), 'bc1qxyz');
  assert.deepEqual(s.status(), { enabled: true, addresses: 2, published: '2026-10-09', checked_at: '1970-01-01T00:00:00.000Z' });
  // The suite itself must never download the real list.
  assert.equal(createSanctions().enabled, false);
  assert.equal(createSanctions({ env: {} }).enabled, false);
  assert.equal(createSanctions({ env: { SANCTIONS: 'off' } }).enabled, false);
});

test('a listed payTo: no_go payto_sanctioned first, the option unpayable, the SDN entry named', async () => {
  const url = await seller([option(LISTED)]);
  const r = await run(url, createSanctions({ list: LIST }));
  assert.equal(r.verdict, 'no_go');
  assert.equal(r.safe_to_pay, false);
  assert.equal(r.reasons[0].code, 'payto_sanctioned');
  assert.match(r.summary, /^Do not pay: The seller's payout address 0xAbCd.* \(Base\) is on the OFAC SDN sanctions list: TEST ENTITY \(CYBER2\)/);
  assert.equal(r.options[0].payable, false);
  assert.match(r.options[0].problems[0], /OFAC SDN/);
  assert.deepEqual(r.signals.sanctions, { list: 'OFAC SDN', published: '2026-10-09', screened: 1, listed: [{ option: 0, network: BASE, pay_to: LISTED, entries: [{ name: 'TEST ENTITY', programs: ['CYBER2'] }] }] });
});

test('one listed option among clean ones still makes the seller no_go', async () => {
  const url = await seller([option(CLEAN), option(LISTED)]);
  const r = await run(url, createSanctions({ list: LIST }));
  assert.equal(r.verdict, 'no_go');
  assert.deepEqual(r.reasons.filter((x) => x.level === 'no_go').map((x) => x.code), ['payto_sanctioned']);
  assert.equal(r.options[0].payable, true);
  assert.equal(r.options[1].payable, false);
});

test('a clean payTo: verdict unchanged, signals.sanctions says what was screened', async () => {
  const url = await seller([option(CLEAN)]);
  const r = await run(url, createSanctions({ list: LIST }));
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.deepEqual(r.signals.sanctions, { list: 'OFAC SDN', published: '2026-10-09', screened: 1, listed: [] });
});

test('no list to be had: nothing judged, unavailable in the signals; screening off: no signal at all', async () => {
  const url = await seller([option(LISTED)]);
  const down = createSanctions({ env: {}, fetchImpl: async () => new Response('nope', { status: 503 }) });
  const r = await run(url, down);
  assert.equal(r.verdict, 'go', JSON.stringify(r.reasons));
  assert.deepEqual(r.signals.sanctions, { list: 'OFAC SDN', unavailable: true });
  assert.equal(down.status().lastError, 'HTTP 503');
  const off = await run(url, createSanctions());
  assert.equal(off.signals.sanctions, undefined);
});

test('the list is fetched once with a Doctor user-agent and refreshed when stale', async () => {
  const calls = [];
  let t = 0;
  const s = createSanctions({ env: {}, now: () => t, fetchImpl: async (u, o) => { calls.push([u, o.headers['user-agent']]); return Response.json(LIST); } });
  assert.equal((await s.ready()).count, 2);
  assert.equal((await s.ready()).count, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://presign-guard.fizzl.eu/v1/sanctions');
  assert.match(calls[0][1], /^x402-doctor\/\d+\.\d+\.\d+ \(sanctions list/);
  t = 61 * 60 * 1000;
  await s.ready();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2);
});

test('the list is fetched again by itself, after a failure too, and a failure keeps the last one', async () => {
  let n = 0;
  const s = createSanctions({ env: {}, refreshMs: 5, againMs: 5, fetchImpl: async () => { n += 1; if (n === 1 || n === 3) throw new Error('down'); return Response.json(n === 2 ? LIST : { addresses: [...LIST.addresses, { address: CLEAN, entries: LIST.addresses[0].entries }] }); } });
  const until = async (f) => { for (const end = Date.now() + 5000; !f() && Date.now() < end;) await new Promise((r) => setTimeout(r, 2)); assert.ok(f()); };
  assert.equal(await s.ready(), null);
  assert.equal(await canScreen(s), false);
  await until(() => n >= 2 && s.check(LISTED)); // nobody asked again
  assert.equal(await canScreen(s), true);
  assert.equal(s.check(LISTED).listed, true);
  await until(() => s.check(CLEAN).listed); // on the list since then
  assert.ok(n >= 4);
  assert.equal(await canScreen(null), true, 'no screening asked for');
  assert.equal(await canScreen(createSanctions({ env: { SANCTIONS: 'off' } })), true);
});

test('a list that nobody could refresh for days says so, and after ten days it clears nobody', async () => {
  const day = 86_400_000, start = Date.UTC(2026, 11, 1);
  let t = start, up = true;
  const s = createSanctions({ env: {}, now: () => t, fetchImpl: async () => (up ? Response.json({ ...LIST, checkedAt: new Date(t - day).toISOString() }) : new Response('', { status: 503 })) });
  const url = await seller([option(CLEAN)]), listed = await seller([option(LISTED)]);
  assert.equal('stale' in listNote(await s.ready()), false);
  const sanctionsOf = (r) => r.not_checked.filter((n) => n.check === 'sanctions').map((n) => n.because);
  let r = await run(url, s);
  assert.deepEqual([r.signals.sanctions.stale, sanctionsOf(r), s.status().stale], [undefined, [], undefined]);
  assert.equal(s.status().checked_at, new Date(start - day).toISOString(), "as old as the source's own check");
  up = false;
  t = start + 2 * day + 1;
  r = await run(url, s);
  assert.deepEqual([r.signals.sanctions.stale, r.signals.sanctions.checked_at, r.signals.sanctions.screened, sanctionsOf(r), r.checks_complete], [true, new Date(start - day).toISOString(), 1, ['unavailable'], false]);
  assert.deepEqual([await canScreen(s), s.status().stale, s.check(CLEAN).listed], [true, true, false]);
  const note = listNote(await s.ready());
  assert.deepEqual([note.stale, note.checked_at, note.addresses], [true, new Date(start - day).toISOString(), LIST.addresses.length]);
  t = start + 9 * day + 1;
  assert.deepEqual([await canScreen(s), s.check(CLEAN), s.check(LISTED).listed], [false, null, true]);
  assert.deepEqual((await run(url, s)).signals.sanctions, { list: 'OFAC SDN', unavailable: true });
  r = await run(listed, s);
  assert.deepEqual([r.verdict, r.signals.sanctions.unavailable, r.signals.sanctions.listed.length], ['no_go', true, 1]);
  const why = (x) => x.not_checked.find((n) => n.check === 'sanctions').why;
  assert.deepEqual([/still counts as listed/.test(why(r)), /still counts as listed/.test(why(await run(url, s)))], [true, false]);
  // The address that the buyer was asked to pay itself.
  r = await run(url, s, { payTo: LISTED });
  assert.deepEqual([r.verdict, r.reasons.some((x) => x.code === 'payto_sanctioned')], ['no_go', true]);
  assert.equal((await run(url, s, { payTo: CLEAN })).signals.pay_to_check?.sanctioned ?? null, null, 'nobody is cleared');
  // The daily scan as well: nobody is cleared, and who is on it is still marked.
  const todo = { date: '2026-12-10', resources: [url, listed].map((u) => ({ key: u, url: u, method: 'GET' })), added: [] };
  const share = await scanShare(todo, { sanctions: s, safeFetch });
  assert.deepEqual([share.sanctions, share.results.map((x) => x.codes.includes('payto_sanctioned'))], [null, [false, true]]);
  up = true;
  t += 61_000;
  assert.equal(await canScreen(s), true, 'the next list counts again');
  assert.equal(s.check(CLEAN).listed, false);
  // An older one than the one here (another copy answered) doesn't take its place.
  let at = t - day, listed2 = LIST.addresses;
  const u = createSanctions({ env: {}, now: () => t, fetchImpl: async () => Response.json({ ...LIST, addresses: listed2, checkedAt: new Date(at).toISOString() }) });
  await u.ready();
  at -= 10 * day; listed2 = [{ address: CLEAN }]; t += 2 * 3_600_000;
  await u.ready(); await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([await canScreen(u), u.check(CLEAN).listed, u.status().stale], [true, false, undefined]);
  // Without a time, or with one that is still to come, it counts from when it was read.
  for (const checkedAt of [undefined, 'soon', new Date(t + 30 * day).toISOString()]) assert.equal(createSanctions({ list: { ...LIST, checkedAt }, now: () => t }).status().checked_at, new Date(t).toISOString());
});

test('one fetch at a time is planned, however often it was asked in between', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let n = 0, clock = 0;
  const s = createSanctions({ env: {}, now: () => clock, fetchImpl: async () => { n += 1; return Response.json(LIST); } });
  const settled = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  const minutes = async (m) => { for (let i = 0; i < m; i++) { t.mock.timers.tick(60_000); await settled(); } };
  for (let i = 0; i < 3; i++) { await minutes(20); clock += 61 * 60 * 1000; await s.ready(); await settled(); } // asked for, and old
  assert.equal(n, 3);
  await minutes(59);
  assert.equal(n, 3, 'an hour after the last one, not after the first');
  await minutes(1);
  assert.equal(n, 4);
});

test('the next fetch keeps no script alive', async () => {
  const code = `require(${JSON.stringify(require.resolve('../lib/sanctions'))}).createSanctions({ env: {}, fetchImpl: async () => Response.json({ addresses: [{ address: '0x1' }] }) }).ready().then((x) => console.log(x ? 'read' : 'none'))`;
  const { stdout } = await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['-e', code], { timeout: 20_000 });
  assert.equal(stdout.trim(), 'read');
});

test('Trust Index scan: x402 and MPP payouts screened, summary counts them', async () => {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const soon = new Date(Date.now() + 300_000).toISOString();
  const mppReq = (recipient) => b64u({ amount: '10000', currency: USDC_BASE, recipient, methodDetails: { chainId: 8453, decimals: 6 } });
  const x402 = await seller([option(LISTED)]);
  const api = await listen((req, res) => {
    res.statusCode = 402;
    const recipient = req.url === '/mpp-listed' ? LISTED : CLEAN;
    res.setHeader('www-authenticate', `Payment id="1", realm="127.0.0.1", method="evm", intent="charge", request="${mppReq(recipient)}", expires="${soon}"`);
    res.end();
  });
  const entries = [
    { key: x402, url: x402, method: 'GET' },
    { key: `${api}/mpp-listed`, url: `${api}/mpp-listed`, method: 'GET', p: 'mpp' },
    { key: `${api}/mpp-clean`, url: `${api}/mpp-clean`, method: 'GET', p: 'mpp' },
  ];
  const results = await scan(entries, { safeFetch, rpcUrl: 'http://127.0.0.1:1', sanctions: createSanctions({ list: LIST }) });
  const by = Object.fromEntries(results.map((r) => [r.url.split('/').pop(), r]));
  assert.equal(by.paid.verdict, 'no_go');
  assert.ok(by.paid.codes.includes('payto_sanctioned'));
  assert.equal(by['mpp-listed'].verdict, 'no_go');
  assert.deepEqual(by['mpp-listed'].codes, ['payto_sanctioned']);
  assert.equal(by['mpp-clean'].verdict, 'go');
  const summary = summarize(mergeIndex(null, results, { date: '2026-10-12' }));
  assert.equal(summary.payto_sanctioned, 2);
});
