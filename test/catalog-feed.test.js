// lib/catalog-feed.js: the marketplace feed (report, events, signature, retries), on a small fake index.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { buildFeed, deliver, sign, fetchJsonWithRetry } = require('../lib/catalog-feed');

const rec = (url, h, verdict, codes = [], pt) => ({ url, h, last: { verdict, codes }, ...(pt ? { pt } : {}) });
const index = {
  updated: '2026-11-22T01:39:00Z',
  days: ['2026-11-20', '2026-11-21', '2026-11-22'],
  resources: {
    'https://a.test/ok': rec('https://a.test/ok', 'ggg', 'go'),
    'https://a.test/broke': rec('https://a.test/broke', 'ggn', 'no_go', ['no_402']),
    'https://b.test/back': rec('https://b.test/back', 'nng', 'go'),
    'https://b.test/dead': rec('https://b.test/dead', 'nnn', 'no_go', ['host_disabled']),
    'https://c.test/wrong': rec('https://c.test/wrong', 'ggg', 'caution', ['resource_mismatch']),
    'https://c.test/moved': rec('https://c.test/moved', 'ggg', 'go', [], { a: { 'eip155:8453': 'abc' }, s: '2026-11-22' }),
    'https://d.test/not-today': rec('https://d.test/not-today', 'gn-', 'no_go', ['unreachable']),
    'https://e.test/not-listed': rec('https://e.test/not-listed', 'ggn', 'no_go', ['no_402']),
  },
};
const urls = ['https://a.test/ok/', 'https://a.test/broke', 'https://b.test/back', 'https://b.test/dead', 'https://c.test/wrong', 'https://c.test/moved', 'https://d.test/not-today', 'https://z.test/unknown', 'http://insecure.test/x'];

test('the daily report counts only the catalogue, from the index history', () => {
  const { report, events, state } = buildFeed({ catalogue: 'payapi', name: 'PayAPI Market', urls, index });
  assert.equal(report.date, '2026-11-22');
  assert.deepEqual(report.listed, { urls: 8, hosts: 5, in_index: 7, scanned_today: 6 });
  assert.equal(report.unpayable_today, 2);
  assert.equal(report.wrong_answers_today, 1);
  assert.deepEqual(report.broke_since_yesterday.map((i) => i.url), ['https://a.test/broke']);
  assert.deepEqual(report.recovered_since_yesterday.map((i) => i.url), ['https://b.test/back']);
  assert.deepEqual(report.payee_changed_today.map((i) => i.url), ['https://c.test/moved']);
  assert.deepEqual(events.map((e) => [e.event, e.url]), [['listing.broke', 'https://a.test/broke'], ['listing.recovered', 'https://b.test/back'], ['listing.payee_changed', 'https://c.test/moved']]);
  assert.equal(events[0].record, 'https://x402-doctor.fizzl.eu/?url=https://a.test/broke');
  assert.equal(events[0].payable_days_30d, '2/3');
  assert.deepEqual(state, { date: '2026-11-22', broken: ['https://a.test/broke', 'https://b.test/dead', 'https://c.test/wrong'] });
  assert.match(report.markdown, /Broke since yesterday: \*\*1\*\*/);
});

test("with yesterday's broken set, a wrong answer counts as broke too, and a fix as recovered", () => {
  const { report } = buildFeed({ catalogue: 'payapi', name: 'PayAPI Market', urls, index, previous: ['https://b.test/dead', 'https://b.test/back'] });
  assert.deepEqual(report.broke_since_yesterday.map((i) => i.url), ['https://a.test/broke', 'https://c.test/wrong']);
  assert.deepEqual(report.recovered_since_yesterday.map((i) => i.url), ['https://b.test/back']);
});

test('delivery signs the body with HMAC-SHA256 and retries until a 2xx', async () => {
  const calls = [];
  const statuses = [500, 202];
  const ok = await deliver({
    url: 'https://hook.test/x', secret: 's3cret', payload: { event: 'report.daily', catalogue: 'payapi', date: '2026-11-22' },
    fetchImpl: async (url, init) => { calls.push(init); return { status: statuses.shift() }; },
    delays: [1], sleep: async () => {}, log: { warn() {} },
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 2);
  const want = `sha256=${crypto.createHmac('sha256', 's3cret').update(calls[0].body).digest('hex')}`;
  assert.equal(calls[0].headers['x-fizzl-signature'], want);
  assert.equal(sign('s3cret', calls[0].body), want);
  assert.equal(calls[0].headers['x-fizzl-delivery'], calls[1].headers['x-fizzl-delivery']);
  assert.equal(calls[0].headers['x-fizzl-event'], 'report.daily');
});

test('delivery gives up after the retries', async () => {
  let n = 0;
  const ok = await deliver({ url: 'https://hook.test/x', secret: 's', payload: { event: 'listing.broke', catalogue: 'payapi', since: 'd', url: 'u' }, fetchImpl: async () => { n++; throw new Error('down'); }, delays: [1, 1], sleep: async () => {}, log: { warn() {} } });
  assert.equal(ok, false);
  assert.equal(n, 3);
});

test('fetchJsonWithRetry: a 502, a 429 or a network error is tried again; a 404 or a third failure is not', async () => {
  const quiet = { warn() {} };
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  const answers = (list) => { let i = 0; const calls = []; return { calls, fetchImpl: async (url) => { calls.push(url); const a = list[i++]; if (a instanceof Error) throw a; return { ok: a.status === 200, status: a.status, json: async () => a.body }; } }; };

  let f = answers([{ status: 502 }, { status: 200, body: { items: [1] } }]);
  assert.deepEqual(await fetchJsonWithRetry('https://m.test/list', { fetchImpl: f.fetchImpl, sleep, log: quiet }), { items: [1] });
  assert.equal(f.calls.length, 2); assert.deepEqual(slept, [5000]);

  slept.length = 0;
  f = answers([new Error('socket hang up'), { status: 429 }, { status: 200, body: [] }]);
  assert.deepEqual(await fetchJsonWithRetry('https://m.test/list', { fetchImpl: f.fetchImpl, sleep, log: quiet }), []);
  assert.deepEqual(slept, [5000, 15000]);

  slept.length = 0;
  f = answers([{ status: 404 }]);
  await assert.rejects(fetchJsonWithRetry('https://m.test/list', { fetchImpl: f.fetchImpl, sleep, log: quiet }), /answered 404/);
  assert.equal(f.calls.length, 1); assert.deepEqual(slept, []);

  slept.length = 0;
  f = answers([{ status: 502 }, { status: 503 }, { status: 500 }]);
  await assert.rejects(fetchJsonWithRetry('https://m.test/list', { fetchImpl: f.fetchImpl, sleep, log: quiet }), /answered 500/);
  assert.equal(f.calls.length, 3); assert.deepEqual(slept, [5000, 15000]);

  // A timeout (AbortError) and a 200 whose body is not JSON are tried again too; the network cause code is kept.
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  let i = 0;
  const seq = [timeout, { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }, { ok: true, status: 200, json: async () => ({ fine: true }) }];
  const fetchImpl = async () => { const a = seq[i++]; if (a instanceof Error) throw a; return a; };
  assert.deepEqual(await fetchJsonWithRetry('https://m.test/list', { fetchImpl, sleep, log: quiet }), { fine: true });
  assert.equal(i, 3);
  await assert.rejects(fetchJsonWithRetry('https://m.test/list', { fetchImpl: async () => { throw reset; }, sleep, log: quiet }), /fetch failed \(ECONNRESET\)/);

  // An unread error body is cancelled before the next try.
  let cancelled = 0;
  const withBody = (status) => ({ ok: false, status, body: { cancel: async () => { cancelled++; } } });
  let j = 0; const seq2 = [withBody(502), { ok: true, status: 200, json: async () => 1 }];
  await fetchJsonWithRetry('https://m.test/list', { fetchImpl: async () => seq2[j++], sleep, log: quiet });
  assert.equal(cancelled, 1);
});
