// What a request asks of the store it shares with the credits: nothing waits longer than answerMs for it, a store that is away is
// said at once, what the store took too late goes back, and what a buyer is owed isn't lost while it is away for a moment.
const test = require('node:test');
const assert = require('node:assert/strict');
const { redisVault, createVault } = require('../lib/fizzl-vault');
const { redisPerks } = require('../lib/pass-perks');
const { redisStore } = require('../lib/delivery-checks');
const { redisLedger } = require('../lib/executive-signer');
const { redisDeliveryStore } = require('../lib/delivery-store');

const WALLET = '0x1111111111111111111111111111111111111111';
const DAY = '2026-12-12', TX = 'ab'.repeat(32), KEY = `fzp:${'1'.repeat(64)}`;
const log = { log() {}, warn() {} };
const turn = () => new Promise((ok) => setImmediate(ok));

// A Redis client that keeps every question until the test answers it (as one does whose server says nothing any more).
function silent() {
  const calls = [];
  const own = { isReady: true, on() {}, async connect() {}, async ping() {}, unref() {}, then: undefined };
  const client = new Proxy(own, { get: (_, name) => (name in own ? own[name] : (...args) => new Promise((ok, no) => calls.push({ name, args, ok, no }))) });
  return { client, calls, connect: () => client, away: (yes) => { own.isReady = !yes; } };
}
async function all() {
  const r = silent(), url = 'redis://localhost:6379', options = { connect: r.connect, log, answerMs: 40 };
  const stores = { vault: redisVault(url, options), perks: redisPerks(() => r.client, { answerMs: 40, log }), checks: redisStore(url, options), ledger: redisLedger(url, options), deliveries: redisDeliveryStore(url, options) };
  await turn();
  return { r, ...stores };
}
// What asks the store, per store; `owed` is asked while it is away too.
const asks = {
  vault: { ask: (s) => [s.balance([WALLET]), s.take([WALLET], 5)], owed: (s) => [s.credit(WALLET, 5, 0), s.refund(WALLET, 5, 0)] },
  perks: { ask: (s) => [s.use('k', 3), s.used('k')], owed: (s) => [s.giveBack('k')] },
  checks: { ask: (s) => [s.add({ id: 'a', queued_at: new Date().toISOString() }), s.get('a'), s.list(), s.countToday()], owed: () => [] },
  ledger: { ask: (s) => [s.reserve(DAY, 1n, 5n), s.release(DAY, 1n), s.spent(DAY), s.checkVersion(1)], owed: () => [] },
  deliveries: { ask: (s) => [s.byTx(TX), s.get(DAY, KEY), s.day(DAY)], owed: () => [] },
};
const errors = async (promises) => (await Promise.allSettled(promises)).map((r) => String(r.reason?.message));

test('a store that says nothing holds nobody up', { timeout: 10_000 }, async () => {
  const s = await all();
  for (const [name, { ask, owed }] of Object.entries(asks)) {
    assert.equal(s[name].ready, true, name);
    const start = Date.now();
    for (const said of await errors([...ask(s[name]), ...owed(s[name])])) assert.match(said, /did not answer/, name);
    assert.ok(Date.now() - start < 1500, name);
  }
});

test('a store that is away says so at once, and works again by itself', { timeout: 10_000 }, async () => {
  const s = await all();
  s.r.away(true);
  for (const [name, { ask }] of Object.entries(asks)) {
    assert.equal(s[name].ready, false, name);
    for (const said of await errors(ask(s[name]))) assert.match(said, /not connected/, name);
    assert.equal(s.r.calls.length, 0, `${name}: Redis isn't asked`);
  }
  s.r.away(false);
  for (const name of Object.keys(asks)) assert.equal(s[name].ready, true, name);
});

test('what the store took too late goes back, once; what it refused does not', { timeout: 10_000 }, async () => {
  for (const [late, back] of [[7, true], [0, true], [-3, false]]) {
    const { r, vault } = await all();
    await assert.rejects(vault.take([WALLET, '0x2'], 5, 60), /did not answer/);
    assert.equal(r.calls.length, 1);
    r.calls[0].ok(late);
    await turn();
    assert.deepEqual(r.calls.slice(1).map((c) => c.args[1]), back ? [{ keys: [`fizzl-vault:${WALLET}`], arguments: ['5', '60', 'refund'] }] : [], `the vault said ${late}`);
  }
  for (const [late, back] of [[1, true], [-4, false]]) {
    const { r, perks } = await all();
    await assert.rejects(perks.use('k', 3), /did not answer/);
    r.calls[0].ok(late);
    await turn();
    assert.equal(r.calls.length, back ? 2 : 1, `the counter said ${late}`);
    if (back) assert.match(r.calls[1].args[0], /DECR/);
  }
  // It is kept as long as credit of that pass: Gold's never ends.
  for (const how of ['tool', 'route']) {
    const { r, vault: store } = await all();
    const vault = createVault({ store, pass: { fromRequest: async () => ({ tier: 'gold', wallets: [WALLET] }) }, log });
    const req = { headers: { 'x-fizzl-pass': 'x' } }, said = {};
    if (how === 'tool') assert.equal(await vault.take(req, 0.01), null);
    else await new Promise((next) => { vault.payFromVault(() => 0.01)(req, { set: (k, v) => { said[k] = v; } }, next); });
    if (how === 'route') assert.deepEqual([said, req.fizzlCredits], [{ 'x-fizzl-vault': 'unavailable' }, undefined], 'on to the paywall');
    r.calls[0].ok(7);
    await turn();
    assert.deepEqual(r.calls[1].args[1].arguments, ['10000', '0', 'refund'], how);
  }
  // In time: nothing goes back.
  const { r, vault } = await all();
  const taken = vault.take([WALLET], 5);
  r.calls[0].ok(7);
  assert.deepEqual(await taken, { ok: true, balance: 7 });
  await turn();
  assert.equal(r.calls.length, 1);
});

test('credit and records that a buyer is owed are kept while the store is away for a moment', { timeout: 10_000 }, async () => {
  const { r, vault: store, deliveries, checks } = await all();
  const pass = { fromRequest: async () => ({ tier: 'gold', wallets: [WALLET] }) };
  const vault = createVault({ store, pass, log, fetchImpl: async () => { throw new Error('no network'); } });
  r.away(true);
  const given = vault.creditSettled({ payer: WALLET, usd: 1, req: { headers: {} } });
  while (!r.calls.length) await turn();
  assert.deepEqual(r.calls[0].args[1].arguments.slice(2), ['credit'], 'asked: node-redis sends it when Redis is back');
  r.calls[0].ok('100000');
  assert.ok((await given) > 0);
  assert.equal(await vault.take({ headers: { 'x-fizzl-pass': 'x' } }, 0.01), null, 'nothing is taken from a store that is away');
  let passed = 0;
  const res = { end() {} }, { end } = res;
  vault.creditBack()({ headers: {} }, res, () => { passed += 1; });
  assert.deepEqual([passed, res.end === end], [1, false], 'and a call that is paid now is credited after it');

  r.calls.length = 0;
  const kept = deliveries.put({ day: DAY, tx: null }, KEY);
  assert.equal(r.calls[0].name, 'hSet');
  r.calls[0].ok(1); await turn(); r.calls[1].ok(1);
  await kept;
  r.calls.length = 0;
  const marked = checks.update('a', { settled: true });
  assert.equal(r.calls[0].name, 'get');
  r.calls[0].ok('{"id":"a"}'); await turn();
  assert.deepEqual([r.calls[1].name, JSON.parse(r.calls[1].args[1])], ['set', { id: 'a', settled: true }]);
  await new Promise((ok) => setTimeout(ok, 80)); // longer than a request waits
  r.calls[1].ok('OK');
  await marked;

  // Never connected: there is nothing that could keep it.
  const none = createVault({ store: redisVault('redis://localhost:6379', { connect: () => ({ on() {}, connect: () => new Promise(() => {}) }), log }), pass, log });
  assert.equal(await none.creditSettled({ payer: WALLET, usd: 1, req: { headers: {} } }), 0);
});
