// lib/answer-store.js on a real Redis: what Redis does by itself (its script, expiry, one answer for many at once). At
// TEST_REDIS_URL (CI), else with the redis-server of this machine, on a socket file of its own; without either it is skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { redisAnswerStore, nameOf } = require('../lib/answer-store');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { warn() {} };
const url = process.env.TEST_REDIS_URL, here = !url && !spawnSync('redis-server', ['--version']).error;

test('replace on a real Redis: only over what was read, in one step, with its expiry; and claim gives it to one', { skip: !url && !here && 'no redis-server here and no TEST_REDIS_URL' }, async (t) => {
  const socket = { reconnectStrategy: () => 50 };
  if (here) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-'));
    socket.path = path.join(dir, 's');
    const server = spawn('redis-server', ['--port', '0', '--unixsocket', socket.path, '--dir', dir, '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    t.after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  }
  const { createClient } = require('redis');
  const clients = [], connect = () => { const c = createClient({ ...(url && { url }), socket }); clients.push(c); return c; };
  t.after(() => clients.forEach((c) => c.destroy()));
  const raw = connect();
  raw.on('error', () => {});
  await raw.connect();
  const stores = [1, 2, 3].map(() => redisAnswerStore(url || 'redis://unused.invalid', { connect, log: quiet, timeoutMs: 10_000 }));
  for (let i = 0; i < 400 && !stores.every((s) => s.ready); i++) await wait(25);
  const run = crypto.randomBytes(8).toString('hex'), KEY = `test ${run}`, name = nameOf(KEY);
  t.after(() => raw.isOpen && raw.del(name).catch(() => {}));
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
