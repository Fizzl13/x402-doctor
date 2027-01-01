// The day files for the Hugging Face dataset (scripts/hf-days.js), and what the card says about them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { dayFiles } = require('../scripts/hf-days');
const { card } = require('../scripts/hf-export');

const file = (day, line = '["https://a.example/x",{"h":"g","v":"go"}]') => ({ name: `trust-records-${day}.ndjson.gz`, state: 'uploaded', browser_download_url: `https://github.com/f/${day}`, gz: zlib.gzipSync(`${line}\n`) });
function net(files, there, fail = {}) {
  const asked = [];
  return { asked, fetchImpl: async (url, o = {}) => {
    const u = new URL(url);
    asked.push(url);
    if (fail[u.host]-- > 0) return new Response('{}', { status: 503 });
    if (u.host === 'huggingface.co') { assert.equal(u.pathname, '/api/datasets/me/index/tree/main/days'); return there ? Response.json(there.map((d) => ({ type: 'file', path: `days/trust-records-${d}.ndjson.gz` }))) : new Response('{}', { status: 404 }); }
    if (u.host === 'api.github.com') { assert.equal(o.headers.authorization, 'Bearer t'); return Response.json([{ tag_name: 'v1', assets: [file('2027-01-09')] }, { tag_name: 'trust-records-2026-12', assets: files }]); }
    const f = files.find((x) => x.browser_download_url === url);
    return f.status ? new Response('', { status: f.status }) : new Response(f.gz);
  } };
}
const run = async (n, log = { warn() {} }) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hf-days-'));
  const added = await dayFiles({ dataset: 'me/index', out, fetchImpl: n.fetchImpl, githubToken: 't', log, pause: async () => {} });
  const has = (f) => fs.existsSync(path.join(out, f));
  const result = { added, recount: has('recount.mjs'), days: has('days') ? fs.readdirSync(path.join(out, 'days')) : [], bytes: has(`days/${added[0]}`) ? fs.readFileSync(path.join(out, 'days', added[0])) : null };
  fs.rmSync(out, { recursive: true });
  return result;
};
const name = (day) => `trust-records-${day}.ndjson.gz`;

test('the files the dataset misses, from 31 December on, byte for byte', async () => {
  const files = [file('2027-01-02'), file('2026-12-30'), file('2026-12-31'), file('2027-01-01'), { ...file('2027-01-03'), state: 'starter' }];
  const first = await run(net(files, null));
  assert.deepEqual(first.added, [name('2026-12-31'), name('2027-01-01'), name('2027-01-02')]);
  assert.deepEqual([first.days, first.recount], [first.added, true]);
  assert.deepEqual(first.bytes, files[2].gz);
  const later = net(files, ['2026-12-31', '2027-01-01']);
  assert.deepEqual((await run(later)).added, [name('2027-01-02')]);
  assert.equal(later.asked.filter((u) => u.includes('github.com/f/')).length, 1);
  assert.deepEqual(await run(net(files, ['2026-12-31', '2027-01-01', '2027-01-02'])), { added: [], recount: true, days: [], bytes: null });
});

test('a broken or refused file is left out, the others go on; without any file the card says nothing', async () => {
  const said = [];
  const files = [{ ...file('2026-12-31'), status: 502 }, { ...file('2027-01-01'), gz: file('2027-01-01').gz.subarray(0, 20) }, file('2027-01-02', '["https://a.example/x",{"h":"g","dn":["2026-12-29","verified"]}]'), file('2027-01-03')];
  assert.deepEqual((await run(net(files, null), { warn: (m) => said.push(m) })).added, [name('2027-01-03')]);
  assert.match(said.join('\n'), /12-31.*HTTP 502\n.*01-01.*not added.*\n.*01-02.*nohumans/);
  assert.deepEqual(await run(net([file('2026-12-30')], null)), { added: [], recount: false, days: [], bytes: null });
  assert.equal((await run(net(files, null))).recount, false, "the card's example is the first day: not without that file");
  const network = file('2026-12-31', '["https://a.example/x",{"h":"g","pt":{"eip155:8453":"aa","dn":"25f94a2a5c"}}]');
  assert.deepEqual((await run(net([network], null))).added, [name('2026-12-31')], 'a network a seller called "dn" is no delivery result');
  assert.deepEqual((await run(net([file('2026-12-31', '["https://a.example/x",{"h":"\u2028","dn":["2026-12-29","verified"]}]')], null))).added, []);
});

test('a list that fails is asked again; without the releases the card keeps what the dataset has', async () => {
  const files = [file('2026-12-31'), file('2027-01-01')];
  assert.equal((await run(net(files, null, { 'huggingface.co': 2, 'api.github.com': 2 }))).added.length, 2);
  assert.deepEqual(await run(net(files, ['2026-12-31'], { 'api.github.com': 3 })), { added: [], recount: true, days: [], bytes: null });
  await assert.rejects(run(net(files, null, { 'huggingface.co': 3 })), /huggingface\.co answered 503/);
});

test('the card tells how to recount a day, only when the files are there', () => {
  const given = { date: '2027-01-02', rows: [], daily: [] };
  const text = card({ ...given, days: true });
  assert.match(text, /## Recount a day yourself[\s\S]*node recount\.mjs 2026-12-31 trust-records-2026-12-31\.ndjson\.gz[\s\S]*does not say that each test was right/);
  assert.match(text, /\n- merkle-tree\n/);
  assert.match(text, /\n## How it is collected/);
  assert.doesNotMatch(card(given), /recount|merkle|`days\//i);
});
