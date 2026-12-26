// What a request asks of the store it shares with the credits: nothing waits longer than answerMs for it, a store that is away is
// said at once, what the store took too late goes back, and what a buyer is owed isn't lost while it is away for a moment.
const test = require('node:test');
const assert = require('node:assert/strict');
const { redisVault, createVault } = require('../lib/fizzl-vault');
const { redisPerks, createPassPerks } = require('../lib/pass-perks');
const { redisStore, memoryStore } = require('../lib/delivery-checks');
const { redisLedger } = require('../lib/executive-signer');
const { redisDeliveryStore } = require('../lib/delivery-store');

const WALLET = '0x1111111111111111111111111111111111111111';
const DAY = '2026-12-12', TX = 'ab'.repeat(32), KEY = `fzp:${'1'.repeat(64)}`;
const lines = [];
const log = { log() {}, warn: (line) => lines.push(line) };
const turn = () => new Promise((ok) => setImmediate(ok));
const until = async (f) => { while (!f()) await new Promise((ok) => setTimeout(ok, 5)); };

// A Redis client that keeps every question until the test answers it (as one does whose server says nothing any more).
function silent() {
  const calls = [];
  const own = { isReady: true, on() {}, async connect() {}, async ping() {}, unref() {}, then: undefined };
  const client = new Proxy(own, { get: (_, name) => (name in own ? own[name] : (...args) => new Promise((ok, no) => calls.push({ name, args, ok, no }))) });
  return { client, calls, connect: () => client, away: (yes) => { own.isReady = !yes; } };
}
async function all() {
  const r = silent(), url = 'redis://localhost:6379', options = { connect: r.connect, log, answerMs: 40, againMs: [5, 5] };
  const stores = { vault: redisVault(url, options), perks: redisPerks(() => r.client, { answerMs: 40, againMs: [5, 5], log }), checks: redisStore(url, options), ledger: redisLedger(url, options), deliveries: redisDeliveryStore(url, options) };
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

// What a buyer is owed, per store: how it is asked for, the questions it takes, and what is said when it can't be known.
const OWED = {
  credit: { ask: (s) => s.vault.credit(WALLET, 5, 0), calls: ['eval'], line: /credit of 5 for 0x11111111/ },
  'credit that comes back': { ask: (s) => s.vault.refund(WALLET, 5, 0), calls: ['eval'], line: /refund of 5 for 0x11111111/ },
  'a free check that comes back': { ask: (s) => s.perks.giveBack('k'), calls: ['eval'], line: /free check that comes back/ },
  'a paid check': { ask: (s) => s.checks.update('a', { settled: true }), calls: ['get', 'set', 'zAdd'], line: /check a/, same: true },
  'a place of the day': { ask: (s) => s.checks.giveBack({ id: 'a', queued_at: '2026-12-26T12:00:00.000Z' }), calls: ['eval'], line: /place of a/, same: true },
  'a delivery record': { ask: (s) => s.deliveries.put({ day: DAY, tx: TX }, KEY), calls: ['hSet', 'expire', 'set'], line: new RegExp(`record ${KEY}`), same: true },
};
const says = { eval: '7', get: '{"id":"a"}', set: 'OK', zAdd: 0, hSet: 1, expire: 1 };
// Answers what is asked until n questions were.
async function answers(r, n) {
  for (let i = 0; i < n; i++) { await until(() => r.calls.length > i); r.calls[i].ok(says[r.calls[i].name]); }
  await turn();
  return r.calls.map((c) => c.name);
}

test('what a buyer is owed waits for a store that works, and is then written down once', { timeout: 10_000 }, async () => {
  for (const [what, { ask, calls, line }] of Object.entries(OWED)) {
    const s = await all();
    s.r.away(true);
    lines.length = 0;
    const asked = ask(s).catch((err) => err);
    await new Promise((ok) => setTimeout(ok, 60)); // longer than a request waits
    assert.deepEqual([s.r.calls.length, lines.length], [0, 1], `${what}: node-redis would send it with its first words, and lose it when those fail`);
    assert.match(lines[0], line);
    assert.match(lines[0], /waits until the store is back/);
    s.r.away(false);
    assert.deepEqual(await answers(s.r, calls.length), calls, what);
    await asked;
  }
  // The job as it was, with its time in the queue.
  const { r, checks } = await all();
  const marked = checks.update('a', { settled: true });
  await answers(r, 3);
  await marked;
  assert.deepEqual([JSON.parse(r.calls[1].args[1]), r.calls[1].args[2]], [{ id: 'a', settled: true }, { KEEPTTL: true }]);
});

test('a request that is owed something goes on while the store is away', { timeout: 10_000 }, async () => {
  const { r, vault: store } = await all();
  const pass = { fromRequest: async () => ({ tier: 'gold', wallets: [WALLET] }) };
  const vault = createVault({ store, pass, log, fetchImpl: async () => { throw new Error('no network'); } });
  r.away(true);
  const given = vault.creditSettled({ payer: WALLET, usd: 1, req: { headers: {} } });
  given.catch(() => {});
  assert.equal(await vault.take({ headers: { 'x-fizzl-pass': 'x' } }, 0.01), null, 'nothing is taken from a store that is away');
  let passed = 0;
  const res = { end() {} }, { end } = res;
  vault.creditBack()({ headers: {} }, res, () => { passed += 1; });
  assert.deepEqual([passed, res.end === end], [1, false], 'and a call that is paid now is credited after it');
  r.away(false);
  await until(() => r.calls.length);
  assert.deepEqual(r.calls[0].args[1].arguments.slice(2), ['credit']);
});

test('a process that starts while the store is away keeps what a buyer is owed as well', { timeout: 10_000 }, async () => {
  const r = silent();
  r.away(true);
  const connect = () => Object.assign(r.client, { connect: () => new Promise(() => {}) });
  const url = 'redis://localhost:6379', options = { connect, log, answerMs: 40 };
  const vault = redisVault(url, options), checks = redisStore(url, options), deliveries = redisDeliveryStore(url, options);
  await turn();
  assert.deepEqual([vault.ready, checks.ready, deliveries.ready], [false, false, false]);
  const owed = [vault.credit(WALLET, 5, 0), checks.update('a', { settled: true }), deliveries.put({ day: DAY, tx: null }, KEY)];
  for (const p of owed) p.catch(() => {});
  await turn();
  assert.equal(r.calls.length, 0);
  r.away(false);
  await until(() => r.calls.length === 3);
  assert.deepEqual(r.calls.map((c) => c.name).sort(), ['eval', 'get', 'hSet']);
});

test('a store that says no did nothing, and is asked again; a connection that breaks: only what may be written twice', { timeout: 10_000 }, async () => {
  for (const [what, { ask, calls, line, same }] of Object.entries(OWED)) {
    for (const [message, again] of [['LOADING Redis is loading the dataset in memory', true], ['NOAUTH Authentication required.', true], ['Socket closed unexpectedly', Boolean(same)]]) {
      const s = await all(), no = async (i) => { await until(() => s.r.calls.length > i); s.r.calls[i].no(new Error(message)); };
      lines.length = 0;
      const asked = ask(s).catch((err) => err);
      await no(0);
      if (again) { // and not for ever
        await no(1); await no(2);
      }
      assert.equal((await asked).message, message, what);
      await new Promise((ok) => setTimeout(ok, 20));
      assert.equal(s.r.calls.length, again ? 3 : 1, `${what}: ${message}`);
      if (!same) { assert.match(lines.at(-1), line); assert.ok(lines.at(-1).includes(again ? `not done (${message})` : `done or not is unknown (${message})`), lines.at(-1)); }
      if (!again) continue;
      const t = await all(), later = ask(t).catch((err) => err);
      t.r.calls[0].no(new Error(message));
      await until(() => t.r.calls.length === 2);
      t.r.calls.shift();
      assert.deepEqual(await answers(t.r, calls.length), calls, `${what}: at the second time`);
      await later;
    }
  }
});

test('what was taken from a buyer when the connection broke: the log says whose it was', { timeout: 10_000 }, async () => {
  const { r, vault, perks } = await all();
  for (const [ask, line] of [[() => vault.take([WALLET], 6), /6 of 0x11111111/], [() => perks.use('k', 3), /a free check/]]) {
    r.calls.length = lines.length = 0;
    const said = ask();
    said.catch(() => {});
    r.calls[0].no(new Error('Socket closed'));
    await assert.rejects(said, /Socket closed/);
    await turn();
    assert.equal(r.calls.length, 1, 'once');
    assert.match(lines[0], line);
    assert.match(lines[0], /unknown \(Socket closed\)/);
  }
});

test('a paid check that the store lost is said, not passed over', { timeout: 10_000 }, async () => {
  const { r, checks } = await all();
  const marked = checks.update('a', { settled: true });
  r.calls[0].ok(null);
  await assert.rejects(marked, /does not have it any more/);
  assert.equal(r.calls.length, 1);
  await assert.rejects(memoryStore().update('a', { settled: true }), /does not have it any more/);
});

test('the free checks that a pass has left are unknown while the store is away, not all there', async () => {
  const pass = { fromRequest: async () => ({ tier: 'gold', wallets: [WALLET] }) };
  const { r, perks } = await all();
  r.away(true);
  let said;
  await createPassPerks({ pass, store: perks, log }).status()({ headers: { 'x-fizzl-pass': 'x' } }, { set() {}, json: (x) => { said = x; } });
  assert.deepEqual(said.delivery_checks, { per_month: 3, used: null, left: null });
});
