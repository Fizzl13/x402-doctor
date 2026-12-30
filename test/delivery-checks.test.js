// Paid delivery checks (lib/delivery-checks.js, lib/delivery-runner.js, lib/delivery-results.js): the checks
// before payment, the queue only releasing settled jobs, the status route, and which jobs a run buys.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createDelivery, evidenceText, deliveryError, memoryStore, redisStore, placeBack, CAP_USD, DAILY_MAX, DELIVERY_EXAMPLE } = require('../lib/delivery-checks');
const { jobsToRun, candidateOf, recordOf } = require('../lib/delivery-runner');
const { createDeliveryResults } = require('../lib/delivery-results');
const { createDispatcher } = require('../lib/delivery-dispatch');

const BASE = 'eip155:8453';
const go = (usd = 0.02, network = BASE) => async () => ({ verdict: 'go', summary: `OK to pay: $${usd}`, recommended_option: 0, options: [{ network, usd }], reasons: [] });

test('before payment: one public https endpoint of someone else, a "go" on Base within the cap, room today', async () => {
  const store = memoryStore();
  const opts = { store, runPreflight: go() };
  assert.match((await deliveryError({ url: 'not a url' }, opts)).error, /valid URL/);
  assert.match((await deliveryError({ url: 'http://a.example/x' }, opts)).error, /https/);
  assert.match((await deliveryError({ url: 'https://presign-guard.fizzl.eu/v1/screen' }, opts)).error, /fizzl\.eu/);
  assert.equal((await deliveryError({ url: DELIVERY_EXAMPLE }, opts)).status, 0, 'the example the route declares passes its own checks');
  assert.match((await deliveryError({ url: ['https://a.example/x', 'https://b.example/y'] }, opts)).error, /one url/);
  assert.match((await deliveryError({ url: 'https://a.example/x', method: 'PUT' }, opts)).error, /GET or POST/);
  for (const bad of [{ url: 'not a url' }, { url: 'http://a.example/x' }, { url: 'https://x402-doctor.fizzl.eu/api/v1/diagnose' }, { url: 'https://a.example/x', method: 'PUT' }]) {
    assert.equal((await deliveryError(bad, opts)).form, true, `${JSON.stringify(bad)} is malformed whatever the endpoint's state`);
  }
  assert.equal((await deliveryError({ url: 'https://a.example/x' }, { store: { ready: false }, runPreflight: go() })).status, 503);

  const noGo = await deliveryError({ url: 'https://a.example/x' }, { store, runPreflight: async () => ({ verdict: 'no_go', summary: 'Do not pay: payout address on the OFAC list', recommended_option: null, options: [], reasons: [{ level: 'no_go', code: 'payto_sanctioned' }] }) });
  assert.equal(noGo.status, 400);
  assert.equal(noGo.form, undefined, "an endpoint that can't be bought now is not a malformed request");
  assert.deepEqual(noGo.preflight, { verdict: 'no_go', reasons: ['payto_sanctioned'] });
  assert.equal((await deliveryError({ url: 'https://a.example/x' }, { store, runPreflight: go(0.02, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp') })).status, 400, 'Base only');
  assert.match((await deliveryError({ url: 'https://a.example/x' }, { store, runPreflight: go(0.5) })).error, /at most \$0\.1/);

  const ok = await deliveryError({ url: 'https://a.example/x?q=1', method: 'GET' }, opts);
  assert.deepEqual(ok, { status: 0, url: 'https://a.example/x?q=1', method: 'GET', price_usd: 0.02 });

  for (let i = 0; i < DAILY_MAX; i++) await store.add({ id: `job${String(i).padStart(7, '0')}`, url: 'https://a.example/x', queued_at: new Date().toISOString() });
  assert.equal((await deliveryError({ url: 'https://a.example/x' }, opts)).status, 503, 'the day is full');
});

// A small app with the routes, a stand-in for the x402 middleware (it sets PAYMENT-RESPONSE when told to) and fake
// results from the delivery-data branch.
async function app({ store, settle = true, done = {}, onSettled = null }) {
  const results = { ids: async () => new Set(Object.keys(done)), forId: async (id) => done[id] || null };
  const d = createDelivery({ express, store, results, runPreflight: go(), publicUrl: 'https://doctor.test', onSettled });
  const a = express();
  a.use(d.free);
  a.get('/api/v1/delivery-check', d.validate, (req, res, next) => {
    if (settle) res.setHeader('PAYMENT-RESPONSE', Buffer.from(JSON.stringify({ success: true, transaction: '0xabc' })).toString('base64'));
    next();
  }, d.order);
  return new Promise((resolve) => {
    const server = http.createServer(a).listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }));
  });
}

test('a check that was paid is never unknown because the store is away', async () => {
  const store = memoryStore(), done = { bbbbbbbbbb: { url: 'https://b.example/y', result: 'delivered', date: '2026-12-24T10:00:00Z' } };
  await store.add({ id: 'aaaaaaaaaa', url: 'https://a.example/x', method: null, price_usd: 0.02, queued_at: new Date().toISOString(), settled: true });
  const { url, close } = await app({ store, done });
  const ask = async (id) => { const r = await fetch(`${url}/api/v1/delivery-check/${id}`); return [r.status, (await r.json()).status]; };
  const all = async () => [await ask('aaaaaaaaaa'), await ask('bbbbbbbbbb'), await ask('cccccccccc')];
  try {
    assert.deepEqual(await all(), [[200, 'queued'], [200, 'done'], [404, undefined]]);
    store.ready = false;
    assert.deepEqual(await all(), [[502, undefined], [200, 'done'], [502, undefined]]);
    store.ready = true;
    store.get = async () => { throw new Error('the store did not answer'); };
    assert.deepEqual(await all(), [[502, undefined], [200, 'done'], [502, undefined]]);
  } finally { close(); }
  // No store that could come back: then it is unknown.
  const without = await app({ store: redisStore('not a redis url'), done });
  try { assert.deepEqual([await fetch(`${without.url}/api/v1/delivery-check/cccccccccc`).then((r) => r.status), await fetch(`${without.url}/api/v1/delivery-check/bbbbbbbbbb`).then((r) => r.status)], [404, 200]); } finally { without.close(); }
});

test('a payment that could not be written down is named in the log', async () => {
  const store = { ...memoryStore(), update: async () => { throw new Error('connection lost'); } };
  const said = [];
  const d = createDelivery({ express, store, results: null, runPreflight: go(), onSettled: () => said.push('queued') });
  await assert.rejects(d.settle({ id: 'aaaaaaaaaa' }, '0xabc'), /aaaaaaaaaa is paid \(0xabc\).*connection lost/);
  assert.deepEqual(said, []);
});

test('a paid order queues the job; only a settled payment releases it to the queue; the status route follows it', async () => {
  const store = memoryStore();
  const started = [];
  const s = await app({ store, onSettled: (job) => started.push(job.id) });
  try {
    const order = await (await fetch(`${s.url}/api/v1/delivery-check?url=${encodeURIComponent('https://a.example/x')}`)).json();
    assert.match(order.id, /^[a-z0-9]{10}$/);
    assert.equal(order.status_url, `https://doctor.test/api/v1/delivery-check/${order.id}`);
    assert.equal(order.endpoint_price_usd, 0.02);
    await new Promise((r) => setTimeout(r, 50)); // the settle mark runs when the answer is finished
    const job = await store.get(order.id);
    assert.equal(job.settled, true);
    assert.equal(job.payment_tx, '0xabc');
    assert.deepEqual(started, [order.id], 'the workflow is started once the job is settled');
    const queue = await (await fetch(`${s.url}/api/v1/delivery-check/queue`)).json();
    assert.equal(queue.cap_usd, CAP_USD);
    assert.deepEqual(queue.jobs.map((j) => j.id), [order.id]);
    const status = await (await fetch(order.status_url.replace('https://doctor.test', s.url))).json();
    assert.equal(status.status, 'queued');
    assert.equal((await fetch(`${s.url}/api/v1/delivery-check/nope`)).status, 404);
    assert.equal((await fetch(`${s.url}/api/v1/delivery-check/abcdefghij`)).status, 404);
  } finally { s.close(); }

  const unsettled = memoryStore();
  const u = await app({ store: unsettled, settle: false, onSettled: (job) => started.push(job.id) });
  try {
    const order = await (await fetch(`${u.url}/api/v1/delivery-check?url=${encodeURIComponent('https://a.example/x')}`)).json();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await unsettled.get(order.id)).settled, false);
    assert.deepEqual((await (await fetch(`${u.url}/api/v1/delivery-check/queue`)).json()).jobs, [], 'not settled, not bought');
    assert.equal((await (await fetch(`${u.url}/api/v1/delivery-check/${order.id}`)).json()).status, 'awaiting_payment');
    assert.equal(started.length, 1, 'no workflow start for a payment that did not settle');
  } finally { u.close(); }
});

test('a finished check gives evidence a buyer can paste: plain text, the transaction and the check id, no links', async () => {
  const result = { id: 'hcwswf2kbx', url: 'https://a.example/x', date: '2026-12-02T12:02:26.021Z', result: 'delivered', status: 200, price_usd: 0.002, charged_usd: 0.002, request: { method: 'GET', source: 'example' }, answer: { delivered: { verdict: 'yes' }, injection: { flagged: false } }, preflight: { verdict: 'go', codes: [] }, transaction: '0xa8d5' };
  const s = await app({ store: memoryStore(), done: { hcwswf2kbx: result } });
  try {
    const view = await (await fetch(`${s.url}/api/v1/delivery-check/hcwswf2kbx`)).json();
    assert.equal(view.status, 'done');
    const t = view.evidence_text;
    assert.match(t, /^x402 Doctor delivery check hcwswf2kbx/);
    assert.match(t, /GET https:\/\/a\.example\/x, with the example input the seller's own listing declares/);
    assert.match(t, /Result: delivered: the endpoint answered with what it was paid for/);
    assert.match(t, /Paid: 2026-12-02 12:02 UTC, price \$0\.002, charged \$0\.002 in USDC on Base, transaction 0xa8d5/);
    assert.match(t, /HTTP 200; what was paid for: yes; instructions aimed at the agent in it: no/);
    assert.match(t, /not the answer a particular buyer got/);
    assert.ok(!/https:\/\/x402-doctor|basescan/.test(t), 'no links a case record would cut');
    const text = await fetch(`${s.url}/api/v1/delivery-check/hcwswf2kbx?format=text`);
    assert.match(text.headers.get('content-type'), /^text\/plain/);
    assert.equal(await text.text(), t);
  } finally { s.close(); }
  // A refused payment, and a check stopped before paying, read as such.
  assert.match(evidenceText({ id: 'a', url: 'u', result: { result: 'payment_rejected', date: '2026-12-02T12:00:00Z' } }), /the seller refused the payment[\s\S]*Checked: 2026-12-02 12:00 UTC, nothing charged/);
  assert.match(evidenceText({ id: 'a', url: 'u', result: { result: 'preflight_no_go' } }), /stopped before paying \(preflight_no_go\)/);
  assert.equal(evidenceText({ id: 'a', url: 'u' }), null);
});

test("the workflow start: GitHub's dispatch API with the token, at most one a minute, off without a token", async () => {
  const calls = [];
  let t = 1_000_000;
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response(null, { status: 204 }); };
  const errors = [];
  const log = { error: (m) => errors.push(m) };
  const d = createDispatcher({ token: 'tok', fetchImpl, now: () => t, minGapMs: 40, log });
  assert.equal(d.enabled, true);
  assert.equal(await d.dispatch(), true);
  assert.equal(calls[0].url, 'https://api.github.com/repos/Fizzl13/x402-doctor/actions/workflows/delivery-check.yml/dispatches');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { ref: 'master' });
  // Two more orders within the minute share one later start.
  t += 10;
  const [a, b] = [d.dispatch(), d.dispatch()];
  assert.equal(a, b);
  assert.equal(calls.length, 1);
  assert.equal(await a, true);
  assert.equal(calls.length, 2);
  // A refusal is logged, never thrown: the order still waits for the schedule.
  const bad = createDispatcher({ token: 'tok', fetchImpl: async () => new Response('{}', { status: 403 }), log });
  assert.equal(await bad.dispatch(), false);
  assert.match(errors[0], /HTTP 403/);
  const off = createDispatcher({ token: null, fetchImpl: async () => { throw new Error('should not be called'); } });
  assert.equal(off.enabled, false);
  assert.equal(await off.dispatch(), false);
  assert.deepEqual(await off.verify(), { state: 'off' });
});

test('the token check: reads the workflow without starting it; a refusal shows as failed, GitHub down as unknown', async () => {
  const calls = [];
  const errors = [];
  const log = { error: (m) => errors.push(m) };
  const answers = [new Response('{}', { status: 200 }), new Response('{}', { status: 401 })];
  const d = createDispatcher({ token: 'tok', fetchImpl: async (url, opts = {}) => { calls.push({ url, opts }); return answers.shift(); }, now: () => Date.parse('2026-10-12T20:00:00Z'), log });
  assert.equal(d.status().state, 'checking');
  assert.deepEqual(await d.verify(), { state: 'ok', checked_at: '2026-10-12T20:00:00.000Z' });
  assert.equal(calls[0].url, 'https://api.github.com/repos/Fizzl13/x402-doctor/actions/workflows/delivery-check.yml');
  assert.equal(calls[0].opts.method, undefined, 'a GET: nothing is started');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer tok');
  assert.equal((await d.verify()).state, 'failed');
  assert.equal(d.status().error, 'HTTP 401');
  assert.match(errors[0], /DELIVERY_DISPATCH_TOKEN does not work \(HTTP 401\)/);
  const down = createDispatcher({ token: 'tok', fetchImpl: async () => { throw new Error('network down'); }, log });
  assert.equal((await down.verify()).state, 'unknown');
});

test('a done job leaves the queue and shows its result', async () => {
  // Queued two hours ago, not on a fixed date: the queue drops jobs after JOB_TTL_DAYS (30), so a fixed date fails a month later.
  const store = memoryStore();
  await store.add({ id: 'aaaaaaaaaa', url: 'https://a.example/x', method: null, price_usd: 0.02, queued_at: new Date(Date.now() - 2 * 3600e3).toISOString(), settled: true });
  await store.add({ id: 'bbbbbbbbbb', url: 'https://b.example/y', method: null, price_usd: 0.01, queued_at: new Date(Date.now() - 2 * 3600e3 + 5 * 60e3).toISOString(), settled: true });
  const result = { id: 'aaaaaaaaaa', url: 'https://a.example/x', result: 'delivered', paid_and_delivered: true, charged_usd: 0.02 };
  const s = await app({ store, done: { aaaaaaaaaa: result } });
  try {
    assert.deepEqual((await (await fetch(`${s.url}/api/v1/delivery-check/queue`)).json()).jobs.map((j) => j.id), ['bbbbbbbbbb']);
    const status = await (await fetch(`${s.url}/api/v1/delivery-check/aaaaaaaaaa`)).json();
    assert.equal(status.status, 'done');
    assert.deepEqual(status.result, result);
  } finally { s.close(); }
});

test('a run buys queued jobs not done yet, oldest first, within 5 a run and the daily limit', () => {
  const now = Date.parse('2026-10-12T18:00:00Z');
  const job = (id, min, url = `https://${id}.example/x`) => ({ id, url, queued_at: new Date(now - min * 60e3).toISOString() });
  const queue = { jobs: [job('cccccccccc', 1), job('aaaaaaaaaa', 30), job('bbbbbbbbbb', 20), job('dddddddddd', 5, 'https://x.fizzl.eu/y'), job('bad', 2), job('eeeeeeeeee', 3), job('ffffffffff', 4), job('gggggggggg', 6)] };
  assert.deepEqual(jobsToRun(queue, { results: {} }, { now }).map((j) => j.id), ['aaaaaaaaaa', 'bbbbbbbbbb', 'gggggggggg', 'ffffffffff', 'eeeeeeeeee']);
  assert.deepEqual(jobsToRun(queue, { results: { aaaaaaaaaa: { date: '2026-10-11T10:00:00Z', step: 'paid' } } }, { now }).map((j) => j.id)[0], 'bbbbbbbbbb', 'done jobs are skipped');
  const today = Object.fromEntries(Array.from({ length: DAILY_MAX - 1 }, (_, i) => [`t${i}`, { date: '2026-10-12T09:00:00Z', step: 'paid' }]));
  assert.equal(jobsToRun(queue, { results: today }, { now }).length, 1, 'one left today');
  assert.equal(candidateOf({ url: 'http://a.example/x' }), null);
  assert.equal(candidateOf({ url: 'https://u:p@a.example/x' }), null);
  assert.deepEqual(candidateOf({ url: 'https://A.example/x', method: 'POST' }), { url: 'https://a.example/x', host: 'a.example', method: 'POST', price_usd: null });
});

test('what is published for a purchase', () => {
  const r = { result: 'delivered', step: 'paid', status: 200, price_usd: 0.02, charged_usd: 0.02, request: { method: 'GET', url: 'https://a.example/x?q=1', source: 'example' }, proof: { transaction: '0xabc', explorer: 'https://basescan.org/tx/0xabc' }, cache: { cache_control: 'public, max-age=60', shared_cache: 'yes' } };
  const rec = recordOf({ id: 'aaaaaaaaaa', url: 'https://a.example/x', queued_at: '2026-10-12T17:00:00.000Z' }, r, '2026-10-12T17:12:00.000Z');
  assert.equal(rec.paid_and_delivered, true);
  assert.deepEqual(rec.request, { method: 'GET', source: 'example' });
  assert.equal(rec.explorer, 'https://basescan.org/tx/0xabc');
  assert.equal(rec.cap_usd, CAP_USD);
  assert.deepEqual(rec.cache, { cache_control: 'public, max-age=60', shared_cache: 'yes' }, 'whether a CDN could serve the paid answer for free');
  assert.equal(rec.answer, undefined, 'no answer check when Jev did not judge it');
  const judged = recordOf({ id: 'cccccccccc', url: 'https://c.example/z' }, { ...r, answer: { delivered: { verdict: 'no', p: 0.1, why: 'not what was paid for (90% sure)', decidedBy: 'jev' } } });
  assert.equal(judged.answer.delivered.verdict, 'no', "TypeSafe Jev's view is published next to the result");
  assert.equal(judged.paid_and_delivered, true, 'and never changes it');
  assert.equal(recordOf({ id: 'bbbbbbbbbb', url: 'https://b.example/y' }, { result: 'not_go_now', step: 'preflight', preflight: { verdict: 'caution', codes: ['x'] } }).paid_and_delivered, false);
});

test('results from the delivery-data branch: by id, the newest per endpoint, and none before the first run', async () => {
  const index = { results: {
    aaaaaaaaaa: { id: 'aaaaaaaaaa', url: 'https://a.example/x', date: '2026-10-12T10:00:00Z', result: 'error_not_charged' },
    bbbbbbbbbb: { id: 'bbbbbbbbbb', url: 'https://a.example/x', date: '2026-10-12T12:00:00Z', result: 'delivered' },
  } };
  const r = createDeliveryResults({ url: 'https://raw.test/index.json', fetchImpl: async () => Response.json(index) });
  assert.equal((await r.forId('aaaaaaaaaa', { waitMs: 1000 })).result, 'error_not_charged');
  assert.equal((await r.forUrl('https://a.example/x')).result, 'delivered');
  assert.deepEqual([...(await r.ids())].sort(), ['aaaaaaaaaa', 'bbbbbbbbbb']);
  const none = createDeliveryResults({ url: 'https://raw.test/index.json', fetchImpl: async () => new Response('Not Found', { status: 404 }) });
  assert.equal((await none.ids({ waitMs: 1000 })).size, 0);
});

test('the Redis store (a stand-in client): add, settle mark, list newest first, today\'s count', async () => {
  const kv = new Map(); const z = new Map();
  const fake = () => ({
    on() {}, async connect() {},
    async set(k, v, opts) { if (opts && !opts.EX && !opts.KEEPTTL) throw new Error('unexpected options'); kv.set(k, v); },
    async get(k) { return kv.get(k) ?? null; },
    async mGet(keys) { return keys.map((k) => kv.get(k) ?? null); },
    async incr(k) { kv.set(k, String(Number(kv.get(k) || 0) + 1)); },
    // giveBack's script, step by step.
    async eval(_script, { keys: [job, _jobs, count], arguments: [id] }) {
      const raw = kv.get(job);
      if (!raw || JSON.parse(raw).settled || !z.delete(id)) return 0;
      if (Number(kv.get(count) || 0) > 0) kv.set(count, String(Number(kv.get(count)) - 1));
      return 1;
    },
    async expire() {},
    async zAdd(k, { score, value }) { z.set(value, score); },
    async zRemRangeByScore(_k, min, max) { for (const [v, s] of z) if (s >= min && s <= max) z.delete(v); },
    async zRange(_k, a, b, opts) { const ids = [...z.entries()].sort((x, y) => (opts?.REV ? y[1] - x[1] : x[1] - y[1])).map(([v]) => v); return ids.slice(a, b + 1); },
  });
  const { redisStore } = require('../lib/delivery-checks');
  const store = redisStore('redis://localhost:6379', { connect: fake, log: { warn() {} } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.ready, true);
  const t = Date.now();
  await store.add({ id: 'aaaaaaaaaa', url: 'https://a.example/x', queued_at: new Date(t - 60e3).toISOString(), settled: false });
  await store.add({ id: 'bbbbbbbbbb', url: 'https://b.example/y', queued_at: new Date(t).toISOString(), settled: false });
  await store.update('aaaaaaaaaa', { settled: true, payment_tx: '0xabc' });
  assert.equal((await store.get('aaaaaaaaaa')).payment_tx, '0xabc');
  assert.deepEqual((await store.list()).map((j) => j.id), ['bbbbbbbbbb', 'aaaaaaaaaa']);
  assert.equal(await store.countToday(), 2);
  // Its place goes back once, and never for an order that is paid.
  for (const id of ['bbbbbbbbbb', 'bbbbbbbbbb', 'aaaaaaaaaa', 'cccccccccc']) {
    await store.giveBack({ id, queued_at: new Date(t).toISOString() });
    assert.equal(await store.countToday(), 1, id);
  }
  // Refused, so out of the list of the newest; and in it again when that payment turns out to have landed.
  assert.deepEqual((await store.list()).map((j) => j.id), ['aaaaaaaaaa']);
  assert.equal((await store.get('bbbbbbbbbb')).settled, false);
  await store.update('bbbbbbbbbb', { settled: true, payment_tx: '0xdef' });
  assert.deepEqual((await store.list()).map((j) => [j.id, j.settled]), [['bbbbbbbbbb', true], ['aaaaaaaaaa', true]]);
  assert.equal(redisStore('not a url').ready, false);
});

test('a probe without payment gets its 402 within the time budget; a paid request waits for the whole check', async () => {
  // The CDP Bazaar validator and health probe give up after 10 s; a fresh pre-payment check can take longer.
  const slowNoGo = () => new Promise((resolve) => setTimeout(resolve, 300, { verdict: 'no_go', summary: 'Do not pay', recommended_option: null, options: [], reasons: [] }));
  const d = createDelivery({ express, store: memoryStore(), results: null, runPreflight: slowNoGo, probeBudgetMs: 50 });
  const call = (headers = {}) => new Promise((resolve) => {
    const req = { query: { url: 'https://a.example/x' }, ip: '1.2.3.4', get: (name) => headers[name.toLowerCase()] };
    const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    const started = Date.now();
    d.validate(req, res, () => resolve({ code: 'next', job: req.deliveryJob, ms: Date.now() - started }));
  });
  const probe = await call();
  assert.equal(probe.code, 'next', 'on to the 402');
  assert.equal(probe.job, undefined, 'nothing to order without the whole check');
  assert.ok(probe.ms < 250, `answered in ${probe.ms} ms`);
  assert.equal((await call({ 'payment-signature': 'eyJ4' })).code, 400, 'with a payment the whole check runs, and refuses before anything settles');
  assert.equal((await call({ authorization: 'Payment abc' })).code, 400, 'an MPP credential counts as a payment too');
  const fast = createDelivery({ express, store: memoryStore(), results: null, runPreflight: go(), probeBudgetMs: 50 });
  const fastProbe = await new Promise((resolve) => {
    const req = { query: { url: 'https://a.example/x' }, ip: '1.2.3.5', get: () => undefined };
    fast.validate(req, { status() { return this; }, json: resolve }, () => resolve({ next: true, job: req.deliveryJob }));
  });
  assert.equal(fastProbe.job.price_usd, 0.02, 'a check that finishes in time still runs before the 402');
});

test('a probe without payment gets the 402 for an endpoint that cannot be bought now; only a malformed request is refused first', async () => {
  // Uptime monitors fill the required url with a placeholder (https://example.com, no 402 there) and count anything
  // but a 402 as the route being down. The buyer is still protected: with a payment the same request is refused
  // before anything settles.
  const noGo = async () => ({ verdict: 'no_go', summary: 'Do not pay: no 402', recommended_option: null, options: [], reasons: [{ level: 'no_go', code: 'no_402' }] });
  const d = createDelivery({ express, store: memoryStore(), results: null, runPreflight: noGo });
  const call = (url, headers = {}) => new Promise((resolve) => {
    const req = { query: { url }, ip: '1.2.3.6', get: (name) => headers[name.toLowerCase()] };
    const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    d.validate(req, res, () => resolve({ code: 'next', job: req.deliveryJob }));
  });
  assert.deepEqual(await call('https://example.com'), { code: 'next', job: undefined }, 'on to the 402, nothing to order');
  const paid = await call('https://example.com', { 'payment-signature': 'eyJ4' });
  assert.equal(paid.code, 400);
  assert.deepEqual(paid.body.preflight, { verdict: 'no_go', reasons: ['no_402'] });
  assert.equal((await call('http://example.com')).code, 400, 'a malformed request is answered without payment too');
  assert.equal((await call('https://example.com', { 'x-delivery-precheck': '1' })).code, 400, 'asked for, the answer comes before any payment (the homepage asks)');
  const down = createDelivery({ express, store: { ready: false }, results: null, runPreflight: noGo });
  const busy = await new Promise((resolve) => {
    const req = { query: { url: 'https://a.example/x' }, ip: '1.2.3.7', get: () => undefined };
    down.validate(req, { status() { return this; }, json: resolve }, () => resolve('next'));
  });
  assert.equal(busy, 'next', 'a store that is down still shows the 402 to a probe');
});

test('the check before payment is rate-limited per caller; a probe over the limit still gets the 402', async () => {
  const d = createDelivery({ express, store: memoryStore(), results: null, runPreflight: go(), checksPerHour: 2 });
  const call = (headers = {}) => new Promise((resolve) => {
    const req = { query: { url: 'https://a.example/x' }, ip: '1.2.3.4', get: (name) => headers[name.toLowerCase()] };
    const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    d.validate(req, res, () => resolve({ code: 'next', job: req.deliveryJob }));
  });
  assert.equal((await call()).job.price_usd, 0.02);
  assert.equal((await call()).job.price_usd, 0.02);
  assert.deepEqual(await call(), { code: 'next', job: undefined }, 'over the limit: no check, on to the 402');
  assert.equal((await call({ 'payment-signature': 'eyJ4' })).code, 429, 'a paid request over the limit is refused before it settles');
});

test('the same dispatcher starts the hourly on-chain count; a refusal names that workflow', async () => {
  const calls = [];
  const errors = [];
  const d = createDispatcher({ token: 'tok', workflow: 'onchain-payments.yml', waits: 'the hourly schedule is the fallback', fetchImpl: async (url, opts) => (calls.push({ url, opts }), new Response(null, { status: 204 })), log: { error: (m) => errors.push(m) } });
  assert.equal(await d.dispatch(), true);
  assert.equal(calls[0].url, 'https://api.github.com/repos/Fizzl13/x402-doctor/actions/workflows/onchain-payments.yml/dispatches');
  const bad = createDispatcher({ token: 'tok', workflow: 'onchain-payments.yml', waits: 'the hourly schedule is the fallback', fetchImpl: async () => new Response('{}', { status: 403 }), log: { error: (m) => errors.push(m) } });
  assert.equal(await bad.dispatch(), false);
  assert.match(errors[0], /onchain-payments\.yml \(HTTP 403\); the hourly schedule is the fallback/);
});

test('the place of the day: given back when the payment is refused, kept while it may still land', async () => {
  const end = (statusCode, response) => ({ statusCode, getHeader: (name) => (name === 'payment-response' && response ? Buffer.from(JSON.stringify(response)).toString('base64') : undefined) });
  const no = { success: false, transaction: '' }, yes = { success: true, transaction: '0xabc' };
  for (const [res, left] of [[end(402, no), 0], [end(402), 0], [end(200, yes), 1], [end(200), 1], [end(409), 1], [end(409, no), 0], [end(409, yes), 1], [end(500), 1], [end(502, no), 1], [end(402, yes), 1]]) {
    const store = memoryStore(), job = { id: 'aaaaaaaaaa', queued_at: new Date().toISOString() };
    await store.add(job);
    for (let i = 0; i < 2; i++) placeBack(store, job, res);
    assert.equal(await store.countToday(), left, JSON.stringify([res.statusCode, left]));
    assert.equal((await store.list()).length, left);
    await store.update(job.id, { settled: true });
    assert.equal((await store.list()).length, 1, 'landed after all: it is run');
    placeBack(store, job, end(402)); // paid according to another process, while this request was still waiting for its payment
    assert.deepEqual([(await store.list()).length, await store.countToday()], [1, left]);
  }
  // On the route itself: a check whose payment is refused leaves the day as it was.
  const store = memoryStore(), d = createDelivery({ express, store, results: null, runPreflight: go(), publicUrl: 'https://doctor.test' }), a = express();
  a.get('/c', d.validate, (req, res, next) => { const json = res.json.bind(res); res.json = () => json.call(res.status(402), {}); next(); }, d.order);
  const server = http.createServer(a), url = await new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${server.address().port}/c?url=https://a.example/x`)));
  try { assert.equal((await fetch(url)).status, 402); assert.deepEqual([(await store.list()).length, await store.countToday()], [0, 0]); } finally { server.close(); }
});
