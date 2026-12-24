'use strict';
// ENS payee-name (lib/payee-name.js, the x402 Identity WG draft): a fake ENS reader, so no Ethereum call is made.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyPayeeName, ccipRequest, nullIfUnset, coinTypeFor, NAME_WRAPPER, PARENT_CANNOT_CONTROL } = require('../lib/payee-name');
const { checkPayeeName } = require('../lib/diagnose');
const { payeeSummary } = require('../lib/mcp');

const NOW = 1_796_000_000n; // Dec 2026
const YEAR = 365n * 86400n;
const BASE = 'eip155:8453';
const SOL = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const PAY = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const OTHER = '0x8e61630a73a38b5a1b7ae8daa8aead364403631c';
const ORIGIN = 'https://weather.example.workers.dev';

// records: { text: { key: value }, addr: { coinType: value }, expiry, grace, wrapped: { node: { owner, fuses, expiry } }, fail }
function reader(r = {}) {
  const maybeFail = (what) => { if (r.fail === what || r.fail === true) throw new Error('429 Too Many Requests'); };
  return {
    now: async () => { maybeFail('now'); return NOW; },
    text: async (name, key) => { maybeFail('text'); return r.text?.[key] ?? null; },
    addr: async (name, coinType) => { maybeFail('addr'); return r.addr?.[String(coinType)] ?? null; },
    registryOwner: async (node) => (r.wrapped?.[node] ? NAME_WRAPPER : '0x000000000000000000000000000000000000dEaD'),
    wrapperData: async (node) => r.wrapped[node],
    secondLevel: async () => ({ expiry: r.expiry ?? NOW + YEAR, grace: r.grace ?? 90n * 86400n }),
    extendedResolver: async () => r.extended ?? false,
  };
}
// base58 → 0x hex, for a Solana address record (the 32-byte public key).
function b58hex(text) {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const ch of text) n = n * 58n + BigInt(A.indexOf(ch));
  return `0x${n.toString(16).padStart(64, '0')}`;
}
const challenge = (accepts, name = 'weather.402api.eth') => ({ x402Version: 2, accepts, extensions: { 'payee-name': { info: { name } } } });
const base = (payTo = PAY) => ({ scheme: 'exact', network: BASE, amount: '1000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo });
const bound = { text: { 'org.x402.origins': `https://other.example ${ORIGIN}` }, addr: { [String(coinTypeFor(BASE))]: PAY.toLowerCase() } };

test('payee-name: no extension, no verdict; a listed origin and Base address record is payee-bound', async () => {
  assert.equal(await verifyPayeeName({ accepts: [base()] }, ORIGIN, reader(bound)), null);
  const [v] = await verifyPayeeName(challenge([base()]), `${ORIGIN}/v1/forecast?q=1`, reader(bound));
  assert.equal(v.verdict, true);
  assert.equal(v.reason, 'payee-bound');
  assert.equal(v.matched_by, 'addr');
  assert.equal(v.parent_can_control, true, 'an unwrapped subname: its parent can rewrite it');
  assert.equal(coinTypeFor(BASE), 2147492101n);
});

test('payee-name: options keep their number in the 402, also after an entry that is no option', async () => {
  const vs = await verifyPayeeName(challenge([5, base(OTHER), null, base()]), ORIGIN, reader(bound));
  assert.deepEqual(vs.map((v) => [v.accepts_index, v.verdict]), [[1, false], [3, true]]);
  const none = await verifyPayeeName(challenge([5, base()]), ORIGIN, reader({}));
  assert.deepEqual(none.map((v) => [v.accepts_index, v.reason]), [[1, 'no-records']]);
});

test('payee-name: the ENSIP-19 default EVM address and org.x402.payto (CAIP-10, Solana as base58) also bind', async () => {
  let [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ text: bound.text, addr: { [String(0x80000000)]: PAY } }));
  assert.equal(v.reason, 'payee-bound');
  const sol = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const vs = await verifyPayeeName(challenge([base(OTHER), { network: SOL, payTo: sol }]), ORIGIN, reader({ text: { ...bound.text, 'org.x402.payto': `${BASE}:${OTHER} lnbtc:000000000019d6689c085ae165831e93:03aa` }, addr: { 501: b58hex(sol) } }));
  assert.deepEqual(vs.map((x) => [x.reason, x.matched_by]), [['payee-bound', 'org.x402.payto'], ['payee-bound', 'addr']]);
  [v] = await verifyPayeeName(challenge([{ network: SOL, payTo: sol }]), ORIGIN, reader({ text: bound.text }));
  assert.deepEqual([v.verdict, v.reason, v.detail.got], [false, 'payto-not-listed', 'none listed']);
});

test('payee-name: an unlisted origin or payTo is false; the origin comes from the connection, never resource.url', async () => {
  const ch = { ...challenge([base(), base(OTHER)]), resource: { url: `${ORIGIN}/x` } };
  let vs = await verifyPayeeName(ch, 'https://evil.example', reader(bound));
  assert.deepEqual(vs.map((v) => v.reason), ['origin-not-listed', 'origin-not-listed']);
  assert.equal(vs[0].detail.expected, 'https://evil.example');
  vs = await verifyPayeeName(ch, ORIGIN, reader(bound));
  assert.deepEqual(vs.map((v) => [v.verdict, v.reason]), [[true, 'payee-bound'], [false, 'payto-not-listed']]);
  assert.equal(vs[1].detail.field, 'payTo');
  [vs] = [await verifyPayeeName(challenge([base()]), `${ORIGIN}:8443`, reader(bound))];
  assert.equal(vs[0].reason, 'origin-not-listed', 'exact origin match: another port is another origin');
});

test('payee-name: expiry on chain time first (expired, grace, not registered), and a wrapped subname with PARENT_CANNOT_CONTROL', async () => {
  let [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ ...bound, expiry: NOW - 100n * 86400n }));
  assert.deepEqual([v.verdict, v.reason], [false, 'name-expired']);
  [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ ...bound, expiry: NOW - 10n * 86400n }));
  assert.deepEqual([v.verdict, v.reason], ['inconclusive', 'name-in-grace']);
  [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ ...bound, expiry: NOW - 10n * 86400n, grace: 0n }));
  assert.equal(v.reason, 'name-expired', 'released in ENSv2 (available): no grace left');
  [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ ...bound, expiry: 0n }));
  assert.equal(v.detail.got, 'not registered');
  const wrapped = { 'weather.402api.eth': { owner: PAY, fuses: PARENT_CANNOT_CONTROL, expiry: NOW + 86400n } };
  [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ ...bound, wrapped }));
  assert.equal(v.reason, 'payee-bound');
  assert.equal(v.parent_can_control, false);
  assert.equal(v.expires_at, new Date(Number(NOW + 86400n) * 1000).toISOString(), 'the subname\'s own expiry counts once the fuse is burned');
  const lapsed = { 'weather.402api.eth': { owner: '0x0000000000000000000000000000000000000000', fuses: 0, expiry: NOW - 1n } };
  [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ ...bound, wrapped: lapsed }));
  assert.equal(v.reason, 'name-expired');
});

test('payee-name: a lookalike or non-.eth name, no records, and a failed read is inconclusive, never "not listed"', async () => {
  let [v] = await verifyPayeeName(challenge([base()], 'Weather.402api.eth'), ORIGIN, reader(bound));
  assert.deepEqual([v.verdict, v.reason, v.detail.expected], [false, 'name-not-normalized', 'weather.402api.eth']);
  [v] = await verifyPayeeName(challenge([base()], 'weather.example.com'), ORIGIN, reader(bound));
  assert.deepEqual([v.verdict, v.reason], ['inconclusive', 'unsupported-name']);
  [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({}));
  assert.deepEqual([v.verdict, v.reason], ['inconclusive', 'no-records']);
  for (const fail of ['text', 'addr', 'now']) {
    [v] = await verifyPayeeName(challenge([base()]), ORIGIN, reader({ ...bound, fail }));
    assert.deepEqual([v.verdict, v.reason], ['inconclusive', 'resolution-failed'], fail);
  }
  assert.throws(() => nullIfUnset(new Error('fetch failed')), /fetch failed/, 'only the Universal Resolver\'s unset errors read as unset');
});

test('payee-name: CCIP-Read goes through the safe fetch (GET with {data}, else POST) and needs hex data back', async () => {
  const calls = [];
  const safeFetch = async (url, opts) => { calls.push([url, opts.method, opts.body]); return { status: 200, text: JSON.stringify({ data: '0xabcd' }) }; };
  const req = ccipRequest(safeFetch);
  assert.equal(await req({ data: '0x12', sender: '0xABCDEF0000000000000000000000000000000001', urls: ['https://gw.example/{sender}/{data}.json'] }), '0xabcd');
  assert.deepEqual(calls[0], ['https://gw.example/0xabcdef0000000000000000000000000000000001/0x12.json', 'GET', undefined]);
  await req({ data: '0x12', sender: '0x01', urls: ['https://gw.example/lookup'] });
  assert.equal(calls[1][1], 'POST');
  assert.deepEqual(JSON.parse(calls[1][2]), { data: '0x12', sender: '0x01' });
  const blocked = ccipRequest(async () => { throw Object.assign(new Error('Cannot diagnose a local/internal address.'), { code: 'EBLOCKED' }); });
  await assert.rejects(blocked({ data: '0x', sender: '0x01', urls: ['http://169.254.169.254/{data}'] }), /local\/internal/);
  const junk = ccipRequest(async () => ({ status: 200, text: '{"data":"nope"}' }));
  await assert.rejects(junk({ data: '0x', sender: '0x01', urls: ['https://gw.example/{data}'] }), /without data/);
});

test('payee-name in the report: pass, warn with the record to set, and the MCP payee check carries it as ens', async () => {
  let checks = [];
  await checkPayeeName(challenge([base()]), ORIGIN, checks, { reader: reader(bound) });
  assert.equal(checks[0].id, 'payee-name');
  assert.equal(checks[0].status, 'pass');
  assert.match(checks[0].message, /weather\.402api\.eth lists this origin and every payTo/);
  checks = [];
  await checkPayeeName(challenge([base(OTHER)]), ORIGIN, checks, { reader: reader(bound) });
  assert.equal(checks[0].status, 'warn');
  assert.match(checks[0].hint, /coin type 2147492101 to 0x8e61/);
  checks = [];
  await checkPayeeName(challenge([base()]), 'https://evil.example', checks, { reader: reader(bound) });
  assert.match(checks[0].hint, /Add https:\/\/evil\.example to the text record org\.x402\.origins/);
  checks = [];
  await checkPayeeName(challenge([base()]), ORIGIN, checks, { reader: reader({ ...bound, fail: true }) });
  assert.equal(checks[0].status, 'info', 'a failed lookup is never a warning');
  checks = [];
  await checkPayeeName({ accepts: [base()] }, ORIGIN, checks, { reader: reader(bound) });
  assert.deepEqual(checks, [], 'nothing when no name is declared');

  checks = [];
  await checkPayeeName(challenge([base()]), ORIGIN, checks, { reader: reader(bound) });
  const out = payeeSummary({ url: `${ORIGIN}/x`, challenge: {}, checks });
  assert.equal(out.status, 'pass');
  assert.equal(out.ens.name, 'weather.402api.eth');
  assert.deepEqual(out.payees.map((p) => p.outcome), ['payee-bound']);
  const both = payeeSummary({ url: `${ORIGIN}/x`, challenge: {}, checks: [{ id: 'payee-identity', status: 'pass', message: 'ok', payees: [{ network: BASE, payTo: PAY, outcome: 'verified-wallet' }] }, ...checks] });
  assert.deepEqual([both.payees[0].outcome, both.ens.verdicts[0].reason], ['verified-wallet', 'payee-bound']);
});

test('a name that is not read within 12 seconds is inconclusive, however many gateways it names', async (t) => {
  const turn = () => new Promise((ok) => setImmediate(ok));
  const started = t.mock.method(globalThis, 'setTimeout'), stopped = t.mock.method(globalThis, 'clearTimeout');
  assert.equal((await verifyPayeeName(challenge([base()]), ORIGIN, reader(bound)))[0].reason, 'payee-bound');
  assert.deepEqual([started.mock.callCount(), stopped.mock.calls.map((c) => c.arguments[0])], [1, [started.mock.calls[0].result]], 'a name that is read leaves no timer');
  t.mock.restoreAll();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Every gateway takes 8 seconds and then fails; the resolver names four of them.
  const gateways = ccipRequest(() => new Promise((_, no) => { setTimeout(() => no(new Error('timed out after 8s')), 8000); }));
  const slow = { ...reader(bound), text: () => gateways({ data: '0x00', sender: PAY, urls: [1, 2, 3, 4].map((n) => `https://g${n}.example/{data}`) }) };
  let answer;
  verifyPayeeName(challenge([base()]), ORIGIN, slow).then((v) => { answer = v; }, (err) => { answer = err; });
  for (let s = 0; s < 12; s++) { await turn(); assert.equal(answer, undefined, `after ${s} seconds`); t.mock.timers.tick(1000); }
  await turn();
  assert.deepEqual([answer[0].verdict, answer[0].reason, answer[0].detail.got], ['inconclusive', 'resolution-failed', 'no answer within 12 seconds']);
});
