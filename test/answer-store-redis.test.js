// lib/answer-store.js on a real Redis: what Redis does by itself (its script, expiry, one answer for many at once), and what a
// lost connection looks like. At TEST_REDIS_URL (CI), else with the redis-server of this machine, on a socket file of its own;
// without either it is skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { createClient } = require('redis');
const { redisAnswerStore, nameOf } = require('../lib/answer-store');
const { createPaymentLock } = require('../lib/payment-lock');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (is) => { for (const end = Date.now() + 10_000; !(await is()) && Date.now() < end;) await wait(10); assert.ok(await is()); };
const quiet = { warn() {} };
const url = process.env.TEST_REDIS_URL, here = !url && !spawnSync('redis-server', ['--version']).error;
const options = { skip: !url && !here && 'no redis-server here and no TEST_REDIS_URL', timeout: 30_000 };

// { connect(): a new client, name: of an entry of this run only, at: where Redis listens }; everything is gone after the test.
async function redis(t) {
  const socket = { reconnectStrategy: () => 50 }, clients = [], after = [];
  if (here) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-'));
    socket.path = path.join(dir, 's');
    const server = spawn('redis-server', ['--port', '0', '--unixsocket', socket.path, '--dir', dir, '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    after.push(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  }
  const connect = () => { const c = createClient({ ...(url && { url }), socket }); clients.push(c); return c; };
  const key = `test ${crypto.randomBytes(8).toString('hex')}`, name = nameOf(key), raw = connect();
  t.after(async () => {
    if (raw.isReady) await raw.del(name).catch(() => {});
    clients.forEach((c) => c.destroy());
    after.forEach((f) => f());
  });
  raw.on('error', () => {});
  await raw.connect();
  return { connect, key, name, raw, clients, at: here ? { path: socket.path } : { host: new URL(url).hostname, port: Number(new URL(url).port) || 6379 } };
}

test('replace on a real Redis: only over what was read, in one step, with its expiry; and claim gives it to one', options, async (t) => {
  const { connect, key: KEY, name, raw, clients } = await redis(t);
  const stores = [1, 2, 3].map(() => redisAnswerStore(url || 'redis://unused.invalid', { connect, log: quiet, timeoutMs: 10_000 }));
  await until(() => stores.every((s) => s.ready));
  const entry = (text, seconds = 60) => ({ status: 0, headers: {}, body: Buffer.from(text), until: Date.now() + seconds * 1000 });
  const said = async () => (await stores[0].get(KEY))?.body.toString() ?? null;
  const is = (text) => (found) => found.body.toString() === text;
  const [a, b] = stores;

  assert.equal(await a.replace(KEY, () => true, entry('new')), false, 'nothing there');
  assert.equal(await raw.exists(name), 0);
  const claims = await Promise.all(Array.from({ length: 12 }, (_, i) => stores[i % 3].claim(KEY, entry(`claim ${i}`))));
  assert.equal(claims.filter((c) => c === null).length, 1);
  // Written over with the time of the new one, not of the old one.
  const first = await said();
  assert.equal(await b.replace(KEY, is(first), entry('n0', 500)), true);
  assert.equal(await said(), 'n0');
  const ttl = await raw.ttl(name);
  assert.ok(ttl > 400 && ttl <= 500, String(ttl));
  // Many at once: one of them, every time.
  for (let i = 0; i < 40; i++) {
    const done = await Promise.all(Array.from({ length: 9 }, (_, j) => stores[j % 3].replace(KEY, is(`n${i}`), entry(`n${i + 1}`))));
    assert.equal(done.filter(Boolean).length, 1, `round ${i}`);
  }
  // Another word came in between reading and writing: that one stays, with its own time.
  const real = await raw.get(name), [, ofA] = clients, script = ofA.eval;
  ofA.eval = async (...args) => { await raw.set(name, 'theirs', { EX: 77 }); return script.apply(ofA, args); };
  assert.equal(await a.replace(KEY, () => true, entry('mine')), false);
  ofA.eval = script;
  assert.equal(await raw.get(name), 'theirs');
  assert.ok((await raw.ttl(name)) > 60);
  await raw.set(name, real, { EX: 60 });
  const gone = await Promise.all(Array.from({ length: 6 }, (_, j) => stores[j % 3].replace(KEY, is('n40'), null)));
  assert.equal(gone.filter(Boolean).length, 1);
  assert.equal(await raw.exists(name), 0);
});

test('Redis can\'t be reached for a while: the store says so right away, and is there again when Redis is', options, async (t) => {
  const { at, key, name, raw } = await redis(t);
  // Between the store and Redis: a line that can be cut.
  const lines = new Set();
  let cut = false;
  const door = net.createServer((from) => {
    if (cut) return from.destroy();
    const to = net.connect(at);
    for (const [one, other] of [[from, to], [to, from]]) { lines.add(one); one.on('error', () => {}).on('close', () => { lines.delete(one); other.destroy(); }).pipe(other); }
  });
  await new Promise((r) => door.listen(0, '127.0.0.1', r));
  t.after(() => { door.close(); lines.forEach((l) => l.destroy()); });
  const through = new URL(url || 'redis://127.0.0.1');
  Object.assign(through, { hostname: '127.0.0.1', port: String(door.address().port) });
  let client;
  t.after(() => client.destroy());
  const store = redisAnswerStore(through.href, { connect: (o) => { client = createClient(o); return client; }, log: quiet, startMs: 0 });
  const lock = createPaymentLock({ store, log: quiet });
  await until(() => store.ready);
  assert.equal(lock.up, true);
  assert.equal(await store.claim(key, { status: 0, headers: {}, body: Buffer.from('x'), until: Date.now() + 60_000 }), null);
  cut = true;
  lines.forEach((l) => l.destroy());
  await until(() => !store.ready);
  assert.equal(lock.up, false, 'nobody is asked to pay before it can be written down');
  const from = Date.now();
  await assert.rejects(store.get(key), /not connected/);
  assert.ok(Date.now() - from < 500, 'nobody waits for it');
  cut = false;
  await until(() => store.ready);
  assert.equal((await store.get(key)).body.toString(), 'x');
  assert.equal(await raw.exists(name), 1);
  await until(() => lock.up);
});
