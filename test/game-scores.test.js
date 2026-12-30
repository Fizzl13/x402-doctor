// The game at /game/ and its scoreboard (lib/game-scores.js): a score is what the server gets when it plays the same moves again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { createGameScores, memoryScoreStore, redisScoreStore, KEEP } = require('../lib/game-scores');
const { createApp } = require('../server.js');

const GAME = path.join(__dirname, '..', 'public', 'game');
const rules = () => import(pathToFileURL(path.join(GAME, 'rules.js')).href);
const quiet = { warn() {} };

// Someone who reads the answers from the game itself: pays the good shops, walks past the others, goes `deep` streets deep.
async function play(seed, { deep = 1, learn = false, pace = 0.1 } = {}) {
  const { Run } = await rules();
  const run = new Run(seed, () => {}, learn);
  const g = run.game;
  let seen = null;
  for (let i = 0; g.phase !== 'over' && i < 20_000; i++) {
    if (g.phase === 'shop') {
      const s = g.shop;
      if (s !== seen) { seen = s; run.do('S'); run.do('S'); }
      if (g.out.length) { if (i % 40 === 39) run.do('W'); run.pass(pace, i % 9 > 6); continue; }
      if (s.doors) run.do('PYZ'[s.doors.findIndex((d) => !d.bad)]); else run.do(g.good(s) ? 'P' : 'L');
    } else if (g.phase === 'result') run.do('G');
    else if (g.phase === 'bridge') run.do(g.depth >= deep ? 'H' : 'D');
    run.pass(pace, false);
  }
  return { run, game: g, moves: run.tape };
}
// A street from the server on which that player comes home richer.
async function goodNight(scores, opts) {
  for (let i = 0; i < 200; i++) {
    const s = await scores.start();
    const p = await play(s.seed, opts);
    if (p.game.why === 'home' && p.game.score > 1000) return { game: p.game, body: { run: s.run, rules: s.rules, moves: p.moves, name: 'fri' } };
  }
  throw new Error('no good night in 200 streets');
}
const clock = (t = Date.parse('2026-12-30T12:00:00Z')) => ({ now: () => t, on(ms) { t += ms; } });

test('the rules played again give the same night, in every kind of game', async () => {
  const { replay, STEP } = await rules();
  for (let seed = 1; seed <= 120; seed++) {
    const { game, moves, run } = await play(seed * 7919, { deep: 1 + (seed % 4), learn: seed % 3 === 0, pace: 0.02 + (seed % 5) * 0.03 });
    if (game.why !== 'home') continue;
    const again = replay(seed * 7919, moves, seed % 3 === 0);
    assert.ok(again.ok, `seed ${seed}`);
    assert.deepEqual([again.game.score, again.game.depth, again.game.agents, again.game.log], [game.score, game.depth, game.agents, game.log]);
    assert.ok(Math.abs(again.ticks * STEP - game.time) < 1e-6 && again.ticks === run.last);
  }
});

test('replay refuses a tape that is no game', async () => {
  const { replay } = await rules();
  const { moves } = await play(4242, { deep: 1 });
  for (const bad of ['', 'H', 'zzzzzzH', `${moves}H`, `${moves}1`, moves.slice(0, -1), moves.replace('G', ''), `K${moves}`, `V${moves}`, `UU${moves}`, moves.toLowerCase(), `${'1'.repeat(7)}H`, '__proto__', 'constructorA']) assert.equal(replay(4242, bad).ok, false, JSON.stringify(bad.slice(0, 30)));
});

test('save: once, in time, from the server\'s own street, only when home and richer', async () => {
  const c = clock();
  const scores = createGameScores({ now: c.now });
  const { game, body } = await goodNight(scores);
  Object.assign(body, { cents: 99999999, streets: 99 }); // what the page says about the score is not looked at
  await assert.rejects(scores.save(body), { status: 422, code: 'time' }, 'a night of a minute sent in the same second');
  c.on(20 * 60_000);
  await assert.rejects(scores.save({ ...body, name: 'fr' }), { status: 400, code: 'name' });
  await assert.rejects(scores.save({ ...body, name: '<b>' }), { status: 400, code: 'name' });
  await assert.rejects(scores.save({ ...body, name: 'kkk' }), { status: 400, code: 'name' });
  await assert.rejects(scores.save({ ...body, rules: body.rules - 1 }), { status: 409, code: 'rules' });
  await assert.rejects(scores.save({ ...body, run: body.run.replace(/^\d+/, (n) => String((Number(n) % 1000) + 1)) }), { status: 400, code: 'run' }, 'a street of your own choice');
  await assert.rejects(scores.save({ ...body, moves: `${body.moves}H` }), { status: 422, code: 'replay' });
  await assert.rejects(scores.save(null), { status: 400 });
  const r = await scores.save(body);
  assert.deepEqual(r.saved, { name: 'FRI', cents: game.score, streets: 1, right: game.log.filter((l) => l.ok).length, shops: 3 });
  assert.deepEqual(r.place, { today: 1, all: 1 });
  assert.deepEqual(Object.keys(r.scores.today.top[0]).sort(), ['at', 'cents', 'name', 'right', 'shops', 'streets']);
  c.on(60_000);
  const again = await scores.save({ ...body, name: 'ZZZ' });
  assert.deepEqual([again.saved.name, again.place.today], ['FRI', 1], 'sent again: the first one stands, once');
  assert.equal((await scores.list()).all.scores.length, 1);
  for (const odd of [{ name: { toString: 1 } }, { name: ['F', 'R', 'I'] }, { run: { toString: 1 } }, { moves: 7 }]) await assert.rejects(scores.save({ ...body, ...odd }), { status: 400 });

  // walked past everything: home with the ten dollars of the start
  const { Run } = await rules();
  const poor = await scores.start();
  const run = new Run(poor.seed, () => {});
  while (run.game.phase !== 'bridge') { run.pass(0.1, false); if (run.game.phase === 'shop') run.do('L'); else if (run.game.phase === 'result') run.do('G'); }
  run.do('H');
  c.on(5 * 60_000);
  await assert.rejects(scores.save({ run: poor.run, rules: poor.rules, moves: run.tape, name: 'FRI' }), { status: 422, code: 'home' });
  c.on(6 * 3600_000);
  await assert.rejects(scores.save({ run: poor.run, rules: poor.rules, moves: run.tape, name: 'FRI' }), { status: 410, code: 'late' });
});

test('the day turns at midnight UTC; all time stays; a board holds the best hundred', async () => {
  const c = clock(Date.parse('2026-12-30T23:59:00Z'));
  const store = memoryScoreStore();
  const scores = createGameScores({ store, now: c.now });
  for (let i = 0; i < KEEP + 20; i++) await store.add(['2026-12-30', 'all'], { id: `x${i}`, name: 'AAA', cents: 1100 + i, streets: 1, right: 3, shops: 3, at: c.now() });
  let l = await scores.list();
  assert.equal(l.today.scores.length, KEEP);
  assert.equal(l.today.top.length, 10);
  assert.deepEqual([l.today.scores[0], l.today.scores.at(-1)], [1100 + KEEP + 19, 1120]);
  c.on(2 * 60_000);
  l = await scores.list();
  assert.equal(l.day, '2026-12-31');
  assert.equal(l.today.scores.length, 0);
  assert.equal(l.all.scores.length, KEEP);
});

// What the store uses of Redis, with its answers.
function fakeRedis({ down = false } = {}) {
  const keys = new Map(); const sets = new Map(); const ttl = new Map();
  return {
    keys, sets, ttl,
    createClient: () => ({
      isReady: true, on() {}, async connect() { if (down) throw new Error('down'); },
      async set(k, v, o = {}) { if (o.NX && keys.has(k)) return null; keys.set(k, v); if (o.EX) ttl.set(k, o.EX); return 'OK'; },
      async get(k) { return keys.get(k) ?? null; },
      async expire(k, s) { ttl.set(k, s); },
      async zRem(k, v) { return sets.get(k)?.delete(v) ? 1 : 0; },
      async zAdd(k, { score, value }) { if (!sets.has(k)) sets.set(k, new Map()); sets.get(k).set(value, score); },
      async zRemRangeByRank(k, a, b) { const l = [...sets.get(k)].sort((x, y) => x[1] - y[1]); for (const [v] of l.slice(a, Math.max(0, b < 0 ? l.length + b + 1 : b + 1))) sets.get(k).delete(v); },
      async zRangeWithScores(k) { return [...(sets.get(k) ?? [])].sort((x, y) => x[1] - y[1]).map(([value, score]) => ({ value, score })); },
    }),
  };
}

test('redis: one key for all processes, a street once, under a prefix of its own', async () => {
  const r = fakeRedis();
  const c = clock();
  const mk = () => createGameScores({ store: redisScoreStore('redis://localhost:6379', { connect: r.createClient, log: quiet }), now: c.now });
  const [a, b] = [mk(), mk()];
  await new Promise((s) => setImmediate(s));
  const { body } = await goodNight(a);
  c.on(20 * 60_000);
  const both = await Promise.allSettled([a.save(body), b.save(body)]);
  assert.deepEqual(both.map((x) => x.value.place.today), [1, 1]);
  for (const n of ['2026-12-30', 'all']) assert.equal(r.sets.get(`fizzl-game:board:${n}`).size, 1, 'started at one server, sent to two: it counts once');
  assert.equal((await b.list()).all.top[0].name, 'FRI');
  assert.ok([...r.keys.keys(), ...r.sets.keys()].every((k) => k.startsWith('fizzl-game:')));
  assert.equal(r.ttl.has('fizzl-game:board:all'), false);
  assert.equal(r.ttl.get('fizzl-game:board:2026-12-30'), 3 * 86400);
  const store = redisScoreStore('redis://localhost:6379', { connect: r.createClient, log: quiet });
  await new Promise((q) => setImmediate(q));
  for (let i = 0; i < KEEP + 5; i++) await store.add(['all'], { id: `y${i}`, name: 'BBB', cents: 200_000 + i, streets: 5, right: 9, shops: 15, at: 1 });
  assert.equal((await store.board('all')).length, KEEP);
  assert.equal((await store.board('all'))[0].cents, 200_000 + KEEP + 4);
});

test('a store that fails while it saves takes nothing away', async () => {
  const c = clock();
  const store = memoryScoreStore();
  const add = store.add;
  const scores = createGameScores({ store, now: c.now });
  const { body } = await goodNight(scores);
  c.on(20 * 60_000);
  store.add = async () => { throw new Error('away'); };
  await assert.rejects(scores.save(body), /away/);
  store.add = add;
  assert.equal((await scores.save(body)).place.today, 1);
});

// The answer to a write is given up on, and the write lands all the same: the player sends the score again.
test('redis answers too late: sent again, the score is on both boards, once', async () => {
  for (const slow of ['set', 'zAdd', 'zRemRangeByRank']) {
    const r = fakeRedis();
    const c = clock();
    let late = false;
    const connect = () => { const k = r.createClient(); const real = k[slow]; k[slow] = async (...a) => { const v = await real(...a); if (late) await new Promise((s) => { setTimeout(s, 60); }); return v; }; return k; };
    const scores = createGameScores({ store: redisScoreStore('redis://localhost:6379', { connect, log: quiet, answerMs: 20 }), now: c.now, cacheMs: 0 });
    await new Promise((s) => setImmediate(s));
    const { body } = await goodNight(scores);
    c.on(20 * 60_000);
    late = true;
    await assert.rejects(scores.save(body), /did not answer/, slow);
    late = false;
    c.on(30_000);
    const ok = await scores.save(body);
    assert.deepEqual(ok.place, { today: 1, all: 1 }, slow);
    const l = await scores.list();
    assert.deepEqual([l.today.scores.length, l.all.scores.length], [1, 1], slow);
  }
});

test('a score sent again after midnight stays on the day it was first sent', async () => {
  const c = clock(Date.parse('2026-12-30T23:00:00Z'));
  const scores = createGameScores({ now: c.now });
  const { body } = await goodNight(scores);
  c.on(59 * 60_000);
  await scores.save(body);
  c.on(10 * 60_000);
  assert.deepEqual((await scores.save(body)).place, { today: null, all: 1 });
  assert.equal((await scores.list()).today.scores.length, 0);
});

test('a score that was taken off stays off, and makes room', async () => {
  const c = clock();
  const store = memoryScoreStore();
  const takenOff = new Set();
  const scores = createGameScores({ store, now: c.now, takenOff, cacheMs: 0 });
  const { body } = await goodNight(scores);
  c.on(20 * 60_000);
  const r = await scores.save(body);
  takenOff.add(r.scores.all.top[0].at);
  assert.deepEqual((await scores.list()).all, { top: [], scores: [] });
  assert.equal((await store.board('all')).length, 0);
  assert.deepEqual((await scores.save(body)).place, { today: null, all: null });
});

test('the clock stands still on the bridge and at a result, and the city ends after ten streets', async () => {
  const { replay, MAX_STREETS } = await rules();
  let deepest = 0;
  for (let seed = 1; seed <= 400 && deepest < MAX_STREETS; seed++) {
    const { Run } = await rules();
    const run = new Run(seed * 31, () => {});
    const g = run.game;
    for (let i = 0; g.phase !== 'over' && i < 20_000; i++) {
      if (g.phase === 'shop') { const s = g.shop; if (s.doors) run.do('PYZ'[s.doors.findIndex((d) => !d.bad)]); else run.do(g.good(s) ? 'P' : 'L'); }
      else if (g.phase === 'result') { run.pass(600, i % 2 > 0); run.do('G'); }
      else if (g.phase === 'bridge') { for (let h = 0; h < 60; h++) run.pass(60, false); if (g.last) { assert.deepEqual(g.offer, []); assert.equal(run.do('D'), false); run.do('H'); } else run.do('D'); }
      run.pass(0.1, false);
    }
    deepest = Math.max(deepest, g.depth);
    assert.ok(g.depth <= MAX_STREETS);
    if (g.why === 'home') { const again = replay(seed * 31, run.tape); assert.ok(again.ok); assert.equal(again.game.score, g.score); assert.ok(g.score < 10_000_000, `${g.score}`); }
  }
  assert.equal(deepest, MAX_STREETS);
});

const serve = async (t, opts = {}) => {
  const app = createApp({ env: {}, trustIndex: { lookup: async () => null, seller: async () => ({ resources: 0 }), summary: () => null, refresh: async () => {} }, status: { snapshot: async () => ({}) }, ...opts });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
};
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('the routes: a street, a refusal in words, the boards, and 503 when the store is away', async (t) => {
  const base = await serve(t);
  const run = await (await post(`${base}/api/v1/game/run`, {})).json();
  assert.match(run.run, /^\d+\.[0-9a-z]+\.[0-9a-f]{24}\.[0-9a-f]{64}$/);
  const no = await post(`${base}/api/v1/game/scores`, { run: run.run, rules: run.rules, moves: 'H', name: 'ABC' });
  assert.equal(no.status, 422);
  assert.match((await no.json()).message, /played your moves again/);
  const l = await fetch(`${base}/api/v1/game/scores`);
  assert.equal(l.headers.get('cache-control'), 'public, max-age=5');
  assert.deepEqual((await l.json()).today, { top: [], scores: [] });
  assert.equal((await post(`${base}/api/v1/game/scores`, { moves: 'x'.repeat(20_000) })).status, 400, 'a long game is read, and only then refused');
  assert.equal((await post(`${base}/api/v1/game/scores`, { moves: 'x'.repeat(70_000) })).status, 413);
  const away = await serve(t, { gameScores: { list: async () => { throw new Error('secret detail'); }, start: async () => { throw new Error('x'); }, save: async () => { throw new Error('x'); } } });
  const r = await fetch(`${away}/api/v1/game/scores`);
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await r.text(), /secret/);
});

test('one visitor can send so many scores a day, and an IPv6 visitor is a whole /64', async (t) => {
  const base = await serve(t, { rateLimit: { windowMs: 1, max: 1 } }); // a minute of one millisecond: only the day counts
  const from = (ip) => fetch(`${base}/api/v1/game/scores`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: '{}' });
  const seen = [];
  for (let i = 0; i < 7; i++) { seen.push(await from(`2001:db8:1:2::${i + 1}`)); await new Promise((s) => { setTimeout(s, 4); }); }
  assert.deepEqual(seen.map((r) => r.status), [400, 400, 400, 400, 400, 400, 429]);
  assert.match((await seen[6].json()).message, /for one day/);
  assert.equal((await from('2001:db8:1:3::1')).status, 400, 'the neighbour plays on');
});

test('the page: every file it names is there, every script is a module that parses', async (t) => {
  const base = await serve(t);
  const page = await fetch(`${base}/game`);
  assert.equal(page.status, 200);
  assert.match(page.url, /\/game\/$/);
  const html = await page.text();
  const kit = JSON.parse(fs.readFileSync(path.join(GAME, 'kit', 'kit.json'), 'utf8'));
  const named = [...html.matchAll(/(?:src|href)="(?!https?:|#|\/)([^"]+)"|url\(([^)]+)\)/g)].map((m) => m[1] || m[2]).concat(Object.values(kit.files).map(([f]) => `t/${f}`), 'kit/kit.bin');
  assert.ok(named.length > 80);
  for (const f of named) assert.ok(fs.existsSync(path.join(GAME, f.split('?')[0])), f);
  for (const f of fs.readdirSync(GAME).filter((x) => x.endsWith('.js'))) execFileSync(process.execPath, ['--input-type=module', '--check'], { input: fs.readFileSync(path.join(GAME, f)) });
  assert.match((await fetch(`${base}/game/kit/kit.json`)).headers.get('cache-control'), /max-age=604800/);
  assert.match((await fetch(`${base}/game/game.js`)).headers.get('cache-control'), /max-age=0/);
});
