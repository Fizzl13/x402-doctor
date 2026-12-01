// Doctor starts the day's Trust Index anchor (concordium-next trust-anchor.yml) when GitHub dropped its scheduled runs:
// only once today's scan is served, only when anchors/<today>.json is missing, at most once per two hours, and not
// when GitHub can't say.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAnchorWatch, createAnchorLookup } = require('../lib/anchor-watch');

const T = Date.parse('2026-12-01T09:30:00Z');
const quiet = { log() {}, error() {} };
const setup = ({ updated = '2026-12-01T05:52:00Z', anchored = false, enabled = true } = {}) => {
  const starts = [];
  const asked = [];
  let at = T;
  const w = createAnchorWatch({
    dispatcher: { enabled, dispatch: async () => { starts.push(at); return true; } },
    trustIndex: { updated: () => updated },
    anchored: async (day) => { asked.push(day); return typeof anchored === 'function' ? anchored(day) : anchored; },
    now: () => at, log: quiet,
  });
  return { w, starts, asked, later: (ms) => { at += ms; } };
};

test("starts the anchor when today's scan is served and today is not anchored; then waits two hours", async () => {
  const s = setup();
  assert.equal(await s.w.tick(), true);
  assert.deepEqual(s.asked, ['2026-12-01']);
  assert.equal(await s.w.tick(), false, 'not again within two hours');
  s.later(2 * 60 * 60 * 1000);
  assert.equal(await s.w.tick(), true);
  assert.equal(s.starts.length, 2);
});

test('does nothing when the day is anchored, unknown, the scan is not today\'s, or there is no token', async () => {
  for (const [opts, why] of [
    [{ anchored: true }, 'anchored'],
    [{ anchored: null }, 'GitHub could not say'],
    [{ updated: '2026-11-30T05:49:00Z' }, "Doctor still serves yesterday's scan"],
    [{ updated: null }, 'nothing loaded'],
    [{ enabled: false }, 'no token'],
  ]) {
    const s = setup(opts);
    assert.equal(await s.w.tick(), false, why);
    assert.equal(s.starts.length, 0, why);
  }
});

test('the lookup reads anchors/<day>.json in concordium-next: 200 anchored, 404 not, anything else unknown', async () => {
  const seen = [];
  const reply = { '2026-12-01': 200, '2026-12-02': 404, '2026-12-03': 403 };
  const lookup = createAnchorLookup({ token: 't', fetchImpl: async (url, init) => { seen.push([url, init.headers.authorization]); const day = /anchors\/(.+)\.json/.exec(url)[1]; return new Response('{}', { status: reply[day] }); } });
  assert.equal(await lookup('2026-12-01'), true);
  assert.equal(await lookup('2026-12-02'), false);
  assert.equal(await lookup('2026-12-03'), null);
  assert.equal(seen[0][0], 'https://api.github.com/repos/Fizzl13/concordium-next/contents/anchors/2026-12-01.json?ref=main');
  assert.equal(seen[0][1], 'Bearer t');
  const down = createAnchorLookup({ token: 't', fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(await down('2026-12-01'), null);
});
