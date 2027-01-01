// The Trust Index records of every anchored day as public files (lib/trust-days.js), and the recount anyone can do
// (scripts/recount.mjs). GitHub, the trust-data commits and the chain are made up here; the real trees are small.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTrustDays, rootOf, fileOf, urlOf } = require('../lib/trust-days');
const { recordOf, anchorJsonV4, levelsOf } = require('../lib/trust-proof');

const NOW = Date.parse('2027-01-02T07:00:00Z');
const sha1 = (c) => c.repeat(40);
const quiet = { info() {}, warn() {} };
const cbor = (text) => Buffer.concat([Buffer.from([0x78, Buffer.byteLength(text)]), Buffer.from(text)]).toString('hex');
const v4 = (day, root, count) => cbor(anchorJsonV4(day, root, count, 'a'.repeat(64)));
function v1(day, root, count) {
  const b = Buffer.alloc(45);
  b.write('FZTI', 0, 'latin1'); b[4] = 1; b.writeUInt32BE(Number(day.replaceAll('-', '')), 5); Buffer.from(root, 'hex').copy(b, 9); b.writeUInt32BE(count, 41);
  return b.toString('hex');
}

// One day's scan as it stood on the trust-data branch: n resources, out of order over two parts.
function scan(day, n = 5) {
  const rows = Array.from({ length: n }, (_, i) => [`https://${'dbeac'[i % 5]}${i}.example/é`, { h: 'g'.repeat(i + 1), last: { verdict: 'go', codes: [], price_usd: i / 100, networks: ['eip155:8453'] } }]);
  const files = {
    'index/meta.json': JSON.stringify({ days: [day], count: n, parts: ['00.ndjson', '01.ndjson'] }),
    'index/00.ndjson': rows.slice(0, 2).map((r) => JSON.stringify(r)).join('\n') + '\n',
    'index/01.ndjson': rows.slice(2).map((r) => JSON.stringify(r)).join('\n'),
    'delivery-payapi.json': JSON.stringify({ endpoints: { [rows[0][0]]: ['2026-12-02', 'verified', 'https://payapi.market/x'] } }),
  };
  const lines = rows.map(([k, r]) => [k, JSON.stringify([k, recordOf(k, r, { payapi: JSON.parse(files['delivery-payapi.json']).endpoints })])]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]);
  return { day, files, lines, count: n, root: rootOf(lines) };
}

function world({ scans, pushes, releases = {}, breakUpload = () => false, api = {} }) {
  const calls = [], stored = new Map(Object.entries(releases)); // tag -> [{ id, name, state, size, body }]
  let id = 100;
  const json = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });
  const tagById = new Map([...stored.keys()].map((tag) => [++id, tag]));
  const idOf = (tag) => [...tagById].find(([, t]) => t === tag)?.[0];
  async function fetchImpl(url, o = {}) {
    const u = new URL(url), method = o.method || 'GET';
    if (u.host === 'raw.githubusercontent.com') {
      const [, , , commit, ...rest] = u.pathname.split('/');
      if (scans[commit]?.down) return new Response('', { status: 503 });
      const body = scans[commit]?.files[rest.join('/')];
      return body === undefined ? new Response('', { status: 404 }) : new Response(body);
    }
    calls.push(`${method} ${u.host} ${u.pathname.replace('/repos/Fizzl13/x402-doctor', '')}${u.search}`);
    assert.equal(o.headers.authorization, 'Bearer t');
    const p = u.pathname.replace('/repos/Fizzl13/x402-doctor', '');
    if (api[p]) return api[p]();
    if (p === '/activity') assert.equal(u.searchParams.get('ref'), 'refs/heads/trust-data');
    if (p === '/activity') return json(pushes.map(([timestamp, after]) => ({ timestamp, after })));
    if (p.startsWith('/releases/tags/')) { const tag = p.slice(15); return stored.has(tag) ? json({ id: idOf(tag) }) : json({ message: 'Not Found' }, 404); }
    if (p === '/releases' && method === 'POST') { const b = JSON.parse(o.body); stored.set(b.tag_name, []); tagById.set(++id, b.tag_name); stored.get(b.tag_name).release = b; return json({ id }, 201); }
    const del = /^\/releases\/assets\/(\d+)$/.exec(p);
    if (del && method === 'DELETE') { for (const [t, as] of stored) stored.set(t, as.filter((a) => a.id !== Number(del[1]))); return json(null, 204); }
    const assets = /^\/releases\/(\d+)\/assets$/.exec(p);
    if (assets && method === 'GET') return json(stored.get(tagById.get(Number(assets[1]))).map(({ body, ...a }) => a));
    if (assets && method === 'POST') {
      assert.equal(u.host, 'uploads.github.com');
      const name = u.searchParams.get('name'), list = stored.get(tagById.get(Number(assets[1])));
      if (list.some((a) => a.name === name)) return json({ message: 'already_exists' }, 422);
      const broken = breakUpload(name);
      const a = { id: ++id, name, state: broken === 'starter' ? 'starter' : 'uploaded', size: o.body.length - (broken === 'short' ? 1 : 0), body: o.body };
      list.push(a);
      return json({ id: a.id, name, state: a.state, size: a.size }, 201);
    }
    throw new Error(`unexpected ${method} ${url}`);
  }
  return { fetchImpl, calls, stored };
}
const anchorsOf = (...scans) => async () => scans.map((s) => ({ day: s.day, root: s.root, count: s.count })); // newest first, as chainAnchors gives them
const days = (w, anchors, log = quiet) => createTrustDays({ token: 't', fetchImpl: w.fetchImpl, anchors, now: () => NOW, log });

test('every anchored day without a file gets one: its records, exactly the leaves, on the release of its month', async () => {
  const a = scan('2026-12-31'), b = scan('2027-01-01', 4);
  const w = world({ scans: { [sha1('a')]: a, [sha1('b')]: b }, pushes: [['2027-01-01T05:13:23Z', sha1('b')], ['2026-12-31T05:03:07Z', sha1('a')]] });
  assert.deepEqual(await days(w, anchorsOf(b, a)).run(), { done: ['2026-12-31', '2027-01-01'], failed: [], gone: [] });
  for (const s of [a, b]) {
    const [file] = w.stored.get(`trust-records-${s.day.slice(0, 7)}`);
    assert.equal(file.name, `trust-records-${s.day}.ndjson.gz`);
    assert.equal(zlib.gunzipSync(file.body).toString(), s.lines.join('\n') + '\n');
  }
  const { release } = w.stored.get('trust-records-2026-12');
  assert.deepEqual([release.name, release.prerelease, release.make_latest], ['Trust Index records, December 2026', true, 'false']);
  assert.match(release.body, /does not say that each test was right/);
  assert.match(release.body, /CC BY 4\.0.*payapi\.market.*`dn` is from nohumans\.directory/, 'whose data it is');

  // Again: nothing to do, and the push history isn't even read.
  w.calls.length = 0;
  assert.deepEqual(await days(w, anchorsOf(b, a)).run(), { done: [], failed: [], gone: [] });
  assert.ok(w.calls.every((c) => c.startsWith('GET api.github.com /releases/')), w.calls.join('\n'));
});

test('records that do not give the root on chain are not published; another commit of that day that does is found', async () => {
  const good = scan('2027-01-01'), changed = scan('2027-01-01'), old = scan('2026-12-31');
  changed.files['index/01.ndjson'] = changed.files['index/01.ndjson'].replace('"go"', '"no_go"');
  const push = (c, t = '05') => [`2027-01-01T${t}:13:23Z`, sha1(c)];
  let w = world({ scans: { [sha1('c')]: changed, [sha1('d')]: old }, pushes: [push('c'), push('d', '04')] });
  const said = [];
  assert.deepEqual(await days(w, anchorsOf(good), { info() {}, warn: (m) => said.push(m) }).run(), { done: [], failed: ['2027-01-01'], gone: [] });
  assert.equal(w.stored.size, 0, 'not even an empty release');
  assert.match(said[0], /ccccccc gives [0-9a-f]{12}… \(5\), the chain has .*ddddddd holds 2026-12-31/);

  w = world({ scans: { [sha1('c')]: changed, [sha1('e')]: good }, pushes: [push('c'), push('e', '04')] });
  assert.deepEqual((await days(w, anchorsOf(good)).run()).done, ['2027-01-01']);
  assert.equal(zlib.gunzipSync(w.stored.get('trust-records-2027-01')[0].body).toString(), good.lines.join('\n') + '\n');

  // The same root with another count on chain is not the same registration.
  w = world({ scans: { [sha1('e')]: good }, pushes: [push('e')] });
  assert.deepEqual((await days(w, anchorsOf({ ...good, count: 6 })).run()).failed, ['2027-01-01']);
});

test('a day GitHub no longer has: a warning when it is old, an error this week, and the other days go on', async () => {
  const now = scan('2027-01-01'), old = scan('2026-11-20'), recent = scan('2026-12-30');
  const w = world({ scans: { [sha1('a')]: now }, pushes: [['2027-01-01T05:13:23Z', sha1('a')], ['2026-11-20T05:13:23Z', sha1('b')]] });
  assert.deepEqual(await days(w, anchorsOf(now, recent, old)).run(), { done: ['2027-01-01'], failed: ['2026-12-30'], gone: ['2026-11-20'] });
});

test('a scan pushed after midnight; a fault on an old day is no missing day', async () => {
  const a = scan('2026-12-01'), b = scan('2026-12-02'), pushes = [['2026-12-02T05:13:23Z', sha1('b')], ['2026-12-02T00:20:00Z', sha1('a')]];
  const given = { scans: { [sha1('a')]: a, [sha1('b')]: b }, pushes };
  assert.deepEqual(await days(world(given), anchorsOf(b, a)).run(), { done: [a.day, b.day], failed: [], gone: [] });
  // Its commit cleaned up, and only the next day's left: gone. Refused by GitHub, or other records than on chain: failed.
  assert.deepEqual(await days(world({ scans: { [sha1('b')]: b }, pushes }), anchorsOf(b, a)).run(), { done: [b.day], failed: [], gone: [a.day] });
  assert.deepEqual(await days(world({ scans: { [sha1('a')]: { down: true }, [sha1('b')]: b }, pushes }), anchorsOf(a)).run(), { done: [], failed: [a.day], gone: [] });
  const refused = world({ ...given, api: { '/releases': () => new Response('{}', { status: 403 }) } });
  assert.deepEqual(await days(refused, anchorsOf(b, a)).run(), { done: [], failed: [a.day, b.day], gone: [] });
  assert.deepEqual(await days(world(given), anchorsOf({ ...a, root: 'f'.repeat(64) })).run(), { done: [], failed: [a.day], gone: [] });
});

test('the job asks for every anchor, and is red only when a day failed', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { main } = require('../scripts/trust-days');
  const code = (r) => main([], {}, { run: async () => ({ done: [], failed: [], gone: [], ...r }) });
  assert.deepEqual([await code({}), await code({ gone: ['2026-11-20'] }), await code({ done: ['2027-01-01'], failed: ['2026-12-30'] })], [0, 0, 1]);
  let asked;
  await createTrustDays({ token: 't', fetchImpl: () => assert.fail(), anchors: async (o) => { asked = o; return []; } }).run();
  assert.ok(asked.limit >= 1000, 'a year of anchors has more transactions than the usual twenty');
});

test('an upload that broke off is done again; a finished file is never touched', async () => {
  const a = scan('2026-12-30'), b = scan('2026-12-31');
  const kept = { id: 1, name: fileOf(a.day), state: 'uploaded', size: 3, body: Buffer.from('old') }, half = { id: 2, name: fileOf(b.day), state: 'starter', size: 0 };
  let broken = 'starter';
  const w = world({ scans: { [sha1('a')]: a, [sha1('b')]: b }, pushes: [['2026-12-31T05:13:23Z', sha1('b')], ['2026-12-30T05:13:23Z', sha1('a')]], releases: { 'trust-records-2026-12': [kept, half] }, breakUpload: () => broken });
  assert.deepEqual((await days(w, anchorsOf(b, a)).run()).failed, [b.day], 'broke off again');
  broken = 'short';
  assert.deepEqual((await days(w, anchorsOf(b, a)).run()).failed, [b.day]);
  assert.deepEqual(w.stored.get('trust-records-2026-12').map((f) => f.name), [fileOf(a.day)], 'a file of the wrong size does not stay');
  broken = false;
  assert.deepEqual((await days(w, anchorsOf(b, a)).run()).done, [b.day]);
  const files = w.stored.get('trust-records-2026-12');
  assert.deepEqual(files.map((f) => [f.name, f.state]), [[fileOf(a.day), 'uploaded'], [fileOf(b.day), 'uploaded']]);
  assert.equal(files[0].body.toString(), 'old');
});

test('a dry run builds and checks, and writes nothing; GitHub answering an error is no missing release', async () => {
  const a = scan('2027-01-01');
  const given = { scans: { [sha1('a')]: a }, pushes: [['2027-01-01T05:13:23Z', sha1('a')]] };
  const w = world(given);
  assert.deepEqual((await days(w, anchorsOf(a)).run({ dryRun: true })).done, [a.day]);
  assert.ok(w.calls.every((c) => c.startsWith('GET')));
  const down = world({ ...given, api: { '/releases/tags/trust-records-2027-01': () => new Response('{}', { status: 502 }) } });
  await assert.rejects(days(down, anchorsOf(a)).run(), /HTTP 502/);
  assert.equal(down.stored.size, 0);
});

test('the recount, without any of this code: the same root, a changed record, a day without an anchor', async () => {
  const { main, rootOf: own, anchorOf } = await import('../scripts/recount.mjs');
  for (const n of [1, 2, 3, 5, 8, 13]) assert.equal(own(scan('2026-12-31', n).lines), rootOf(scan('2026-12-31', n).lines), `${n} records`);
  const a = scan('2026-12-31', 7), b = scan('2026-11-11', 3), c = scan('2026-12-30', 5);
  const tx = (i, hex, extra = {}) => ({ id: i, transactionHash: `tx${i}`, origin: { type: 'self' }, details: { type: 'registerData', outcome: 'success', registeredData: hex }, ...extra });
  const other = cbor('{"FZDL":1,"index":"Fizzl Pay deliveries","day":"2026-12-31","root":"x","records":7}');
  const txs = [tx(9, v4('2027-01-01', 'c'.repeat(64), 4)), tx(8, v4(a.day, 'd'.repeat(64), 7)), tx(7, other), tx(6, v4(a.day, 'e'.repeat(64), 7), { origin: { type: 'account' } }), tx(5, v4(a.day, a.root, 7)), tx(4, v4(a.day, 'b'.repeat(64), 7), { origin: { type: 'account' } }), tx(3, v4(c.day, c.root, 6)), tx(1, v1(b.day, b.root, 3))];
  const files = new Map([a, b, c].map((s) => [urlOf(s.day), s]));
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.host === 'github.com') return files.has(url) ? new Response(zlib.gzipSync(files.get(url).lines.join('\n') + '\n')) : new Response('', { status: 404 });
    assert.equal(u.searchParams.get('order'), 'd');
    const from = Number(u.searchParams.get('from') || Infinity);
    return Response.json({ transactions: txs.filter((t) => t.id < from).slice(0, Number(u.searchParams.get('limit'))) });
  };
  const run = async (...argv) => { const said = []; return { code: await main(argv, { fetchImpl, log: (m) => said.push(m) }), said: said.join('\n') }; };
  const ok = await run(a.day);
  assert.equal(ok.code, 0, ok.said);
  assert.match(ok.said, /transaction +tx5\nSAME/, 'the first of two registrations of a day counts, as in the proof');
  assert.equal((await run(b.day)).code, 0, 'the 45 bytes of the first weeks');
  assert.equal((await run(c.day)).code, 1, 'the same root with another count on chain');
  const { onChain } = await import('../scripts/recount.mjs');
  assert.equal((await onChain(b.day, { fetchImpl, limit: 2 })).tx, 'tx1', 'page after page');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recount-'));
  const file = path.join(dir, 'x.gz');
  fs.writeFileSync(file, zlib.gzipSync(a.lines.join('\n').replace('"go"', '"no_go"')));
  const no = await run(a.day, file);
  assert.deepEqual([no.code, /DIFFERENT/.test(no.said)], [1, true]);
  fs.writeFileSync(file, zlib.gzipSync(a.lines.slice(1).join('\n')));
  assert.equal((await run(a.day, file)).code, 1, 'a record left out');
  fs.writeFileSync(file, zlib.gzipSync(a.lines.join('\n')));
  assert.equal((await run(a.day, file)).code, 0, 'without the last line end');
  assert.match((await run('2026-12-25', file)).said, /nothing registered/);
  assert.equal((await run('2026-12-26')).code, 2, 'no file yet');
  assert.equal((await run()).code, 2);
  fs.rmSync(dir, { recursive: true });

  const line = cbor(`FZTI/2 x402 Trust Index 2026-12-06: 12 records, root ${a.root}. Verify: fizzl.eu/concordium`);
  assert.deepEqual(anchorOf(line), { day: '2026-12-06', root: a.root, count: 12 });
  assert.equal(anchorOf(other), null);
  assert.ok(levelsOf(Buffer.alloc(32)).length);
});
