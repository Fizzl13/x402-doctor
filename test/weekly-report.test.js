// Weekly x402 health report from the Trust Index (lib/weekly-report.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { weeklyReport, weeklyStats } = require('../lib/weekly-report');

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const days = ['2026-09-22', '2026-09-23', '2026-09-24', '2026-09-25', '2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29'];
const res = (url, h, last) => [url, { url, h, last }];
const go = (price, networks = [BASE]) => ({ verdict: 'go', codes: [], price_usd: price, networks });

// The window is the last 7 days (09-23 .. 09-29); the first letter (09-22) is outside it.
const index = {
  days,
  resources: Object.fromEntries([
    res('https://a.example/one', 'gggggggg', go(0.01, [BASE, SOLANA])),
    res('https://a.example/two', 'gggggggg', go(0.02)),
    res('https://b.example/broke', '-gggggnn', { verdict: 'no_go', codes: ['no_402'], networks: [] }),
    res('https://c.example/fixed', 'nnnnnnng', go(0.001)),
    res('https://d.example/test', 'cccccccc', { verdict: 'caution', codes: ['testnet_only'], price_usd: 0.01, networks: ['eip155:84532'] }),
    res('https://e.example/new', '-------g', go(0.05)),
    res('https://f.example/flaky', 'gngngngx', { verdict: 'error', codes: ['unreachable'], networks: [] }),
    res('https://g.example/gone', 'ggggg---', go(0.01)),
  ]),
};

test('weekly stats: shares, reasons, networks and the week in one number each', () => {
  const s = weeklyStats(index);
  assert.deepEqual(s.window, { from: '2026-09-23', to: '2026-09-29', days: 7 });
  assert.equal(s.resources, 7, 'the one not scanned today is left out');
  assert.equal(s.hosts, 6);
  assert.equal(s.clean, 4);
  assert.equal(s.caution, 1);
  assert.equal(s.no_go, 2, 'no_go and unreachable');
  assert.equal(s.clean_pct, 57.1);
  assert.deepEqual(s.reasons.map((r) => [r.code, r.count]), [['no_402', 1], ['testnet_only', 1], ['unreachable', 1]]);
  assert.match(s.reasons[0].fix, /answer 402/);
  assert.deepEqual(s.networks.map((n) => [n.network, n.count]), [[BASE, 4], [SOLANA, 1], ['eip155:84532', 1]]);
  assert.equal(s.median_price_usd, 0.01);
  assert.deepEqual(s.this_week, { broke: 2, fixed: 1, added: 1, flaky: 1 });
});

test('weekly report: markdown and posts name no seller, and the X post fits', () => {
  const { markdown, posts } = weeklyReport(index);
  for (const text of [markdown, posts.x, posts.discord, posts.reddit]) assert.doesNotMatch(text, /[a-g]\.example/);
  assert.match(markdown, /# x402 health, week ending 2026-09-29/);
  assert.match(markdown, /\| Don't answer 402 at all/);
  assert.ok(posts.x_length <= 280, `X post is ${posts.x_length} characters`);
  assert.match(posts.x, /57\.1% clean/);
  assert.match(posts.x, /#1 problem: 1 don't answer 402\./);
  assert.match(posts.discord, /DM me your endpoint/);
  assert.match(posts.discord, /2 endpoints stopped being payable this week.*wallet\.fizzl\.eu/);
  assert.match(markdown, /Fizzl endpoint monitor.*https:\/\/wallet\.fizzl\.eu/);
});

test('weekly report: one host with a large share of the endpoints is counted apart, never named', () => {
  const many = (host, n, h, last) => Array.from({ length: n }, (_, i) => res(`https://${host}/e${i}`, h, last));
  const down = { verdict: 'no_go', codes: ['server_error'], networks: [] };
  const others = Array.from({ length: 1000 }, (_, i) => res(`https://seller${i}.example/x`, 'gggggggg', go(0.01)));
  const farm = { days, resources: Object.fromEntries([...many('farm.example', 1200, 'gggggggn', down), ...others]) };
  const r = weeklyReport(farm);
  const l = r.stats.largest_host;
  assert.deepEqual([l.resources, l.share_pct, l.down, l.reason.code, l.broke], [1200, 54.5, true, 'server_error', 1200]);
  assert.deepEqual([l.without.resources, l.without.clean_pct, l.without.no_go_pct, l.without.broke], [1000, 100, 0, 0]);
  assert.equal(r.stats.no_go_pct, 54.5, 'the totals themselves are unchanged');
  assert.match(r.posts.x, /One host with 1,200 endpoints couldn't be paid on 2026-09-29\. Without it: 1,000 endpoints, 100% clean/);
  assert.ok(r.posts.x_length <= 280);
  assert.match(r.posts.discord, /One host with 1,200 endpoints \(54\.5% of those checked\) could not be paid on 2026-09-29 \(answer with a server error\)/);
  assert.match(r.posts.discord, /This week \(without that host\): 0 stopped being payable/);
  assert.match(r.posts.reddit, /\*\*Title:\*\* x402 health, week ending 2026-09-29: 100% of 1,000 listed endpoints clean, not counting one host with 1,200 \(down that day\)/);
  assert.match(r.markdown, /- One host with 1,200 endpoints .*Without it: \*\*100%\*\* clean/);
  assert.match(r.markdown, /\| Answered with a server error \(5xx\): down or failing \| 1,200 \|/);
  for (const text of [r.markdown, r.posts.x, r.posts.discord, r.posts.reddit]) assert.doesNotMatch(text, /farm\.example/);

  // A healthy host with a large share moves the totals too: counted apart as well, as payable.
  const healthy = weeklyReport({ days, resources: Object.fromEntries([...many('farm.example', 1200, 'gggggggg', go(0.01)), ...others]) });
  assert.equal(healthy.stats.largest_host.down, false);
  assert.match(healthy.posts.x, /One host with 1,200 endpoints is 54\.5% of all\./);
  // Under the minimum of 1,000 endpoints: nothing extra, whatever its share.
  assert.equal(weeklyReport({ days, resources: Object.fromEntries([...many('farm.example', 600, 'gggggggg', go(0.01)), ...others.slice(0, 100)]) }).stats.largest_host, undefined);
  // Below the share or the minimum: nothing extra.
  assert.equal(weeklyReport(index).stats.largest_host, undefined);
  // A smaller share that moves the clean share by 5 points or more is counted apart too (here 1,200 of 10,200:
  // 11.8% of the endpoints, clean 88.2% with it and 100% without), with its reason in plain words.
  const cautious = { verdict: 'caution', codes: ['challenge_mismatch'], price_usd: 0.01, networks: [BASE] };
  const many9k = Array.from({ length: 9000 }, (_, i) => res(`https://shop${i}.example/x`, 'gggggggg', go(0.01)));
  const mid = weeklyReport({ days, resources: Object.fromEntries([...many('farm.example', 1200, 'cccccccc', cautious), ...many9k]) });
  assert.equal(mid.stats.largest_host.share_pct, 11.8);
  assert.equal(mid.stats.largest_host.reason.code, 'challenge_mismatch');
  assert.match(mid.posts.discord, /One host with 1,200 endpoints \(11\.8% of those checked\) was 100% payable/);
  assert.match(mid.markdown, /asks for a different payment than its PAYMENT-REQUIRED header/);
  // The same share without moving the clean share: nothing extra.
  const same = weeklyReport({ days, resources: Object.fromEntries([...many('farm.example', 1200, 'gggggggg', go(0.01)), ...many9k]) });
  assert.equal(same.stats.largest_host, undefined);
});

test('weekly report: an empty index is an error, not an empty report', () => {
  assert.throws(() => weeklyReport({ days: [], resources: {} }), /empty index/);
});

test('weekly stats: test, staging and tunnel endpoints are left out of the numbers and counted apart', () => {
  const withTest = { ...index, resources: { ...index.resources, ...Object.fromEntries([
    res('https://staging.h.example/x', 'cccccccc', { verdict: 'caution', codes: ['testnet_only'], networks: ['eip155:84532'] }),
    res('https://demo.ngrok-free.dev/y', 'nnnnnnnn', { verdict: 'no_go', codes: ['no_402'], networks: [] }),
  ]) } };
  const s = weeklyStats(withTest);
  assert.equal(s.resources, weeklyStats(index).resources);
  assert.deepEqual(s.left_out_test, { resources: 2, hosts: 2 });
  const { markdown, posts } = weeklyReport(withTest);
  assert.match(markdown, /Left out: \*\*2\*\* test, staging or tunnel endpoints on 2 hosts/);
  assert.match(posts.discord, /2 test\/staging endpoints left out/);
});

test('weekly stats: x402 and MPP counted apart, MPP reasons in plain words', () => {
  const mpp = (url, h, last) => [url, { url, h, last, p: 'mpp' }];
  const withMpp = { ...index, resources: { ...index.resources, ...Object.fromEntries([
    mpp('https://m.example/a', 'gggggggg', go(0.01)),
    mpp('https://m.example/b', 'cccccccc', { verdict: 'caution', codes: ['mpp_no_expires'], price_usd: 0.01, networks: [BASE] }),
  ]) } };
  assert.equal(weeklyStats(index).protocols.length, 1);
  const s = weeklyStats(withMpp);
  assert.deepEqual(s.protocols.find((p) => p.protocol === 'mpp'), { protocol: 'mpp', resources: 2, clean_pct: 50, payable_pct: 100 });
  assert.equal(s.reasons.find((r) => r.code === 'mpp_no_expires').why, 'send an MPP challenge without an expiry');
  const { markdown, posts } = weeklyReport(withMpp);
  assert.match(markdown, /By protocol: x402 \d+ \([\d.]+% clean, [\d.]+% payable\), MPP 2 \(50% clean, 100% payable\)/);
  assert.match(markdown, /listed in the CDP Bazaar, the MPP directory and other public lists/);
  assert.match(posts.discord, /By protocol: .*MPP 2/);
  assert.doesNotMatch(markdown, /Mpp_/);
});

test('weekly stats: MPP endpoints that need input are not judged, but counted apart', () => {
  const withInput = { ...index, resources: { ...index.resources, 'https://m.example/q': { url: 'https://m.example/q', p: 'mpp', h: '-------', last: { verdict: 'needs_input', codes: ['needs_input'], networks: [] } } } };
  const s = weeklyStats(withInput);
  assert.equal(s.resources, weeklyStats(index).resources);
  assert.equal(s.not_judged_needs_input, 1);
  assert.match(weeklyReport(withInput).markdown, /Not counted: \*\*1\*\* endpoints without example input to judge them by: MPP endpoints that check their input/);
});

test('weekly report: the spot-buy of the window (or the Sunday before it) is added; older, dry or missing runs are not', () => {
  const run = (date, extra = {}) => ({ date, summary: { live: true, bought: 29, paid_and_delivered_pct: 82.8, outcomes: { delivered: 23, off_schema: 1, error_not_charged: 4, payment_rejected: 1 }, charged_without_answer: { count: 0, usd: 0 }, ...extra } });
  const { stats, markdown, posts } = weeklyReport(index, { spot: run('2026-09-28') });
  assert.deepEqual(stats.spot, { date: '2026-09-28', bought: 29, delivered: 24, pct: 82.8, lost: 0, lost_usd: 0, errors: 5 });
  assert.match(markdown, /## Paid and delivered \(spot-buy\)/);
  assert.match(markdown, /\*\*82\.8%\*\* paid and delivered \(24 of 29\)/);
  assert.match(markdown, /\*\*0\*\* took the money without an answer\./);
  assert.match(posts.x, /We also bought 29 at random: 82\.8% paid and delivered\./);
  assert.ok(posts.x_length <= 280, `X post is ${posts.x_length} characters`);
  assert.match(posts.discord, /Spot-buy: we bought 29 payable endpoints at random; 82\.8% paid and delivered/);
  assert.match(posts.reddit, /Paid and delivered \(spot-buy\)/);
  assert.equal(weeklyReport(index, { spot: run('2026-09-22') }).stats.spot.date, '2026-09-22', 'the day before the window (the Sunday run before a Monday report) counts');
  assert.equal(weeklyReport(index, { spot: run('2026-09-21') }).stats.spot, undefined, 'older than the window');
  assert.equal(weeklyReport(index, { spot: run('2026-09-28', { live: false }) }).stats.spot, undefined, 'dry run');
  assert.equal(weeklyReport(index).stats.spot, undefined);
  const lost = weeklyReport(index, { spot: run('2026-09-28', { charged_without_answer: { count: 2, usd: 0.006 } }) });
  assert.match(lost.markdown, /\*\*2\*\* took the money without an answer \(\$0\.006 in total\)/);
});

test('weekly report: a reason mostly carried by one host says so, never naming it; price_very_high has a fix', () => {
  const many = (host, n, code, h = 'cccccccc') => Array.from({ length: n }, (_, i) => res(`https://${host}/r${i}`, h, { verdict: 'caution', codes: [code], price_usd: 1000, networks: [BASE] }));
  const idx = {
    days,
    resources: Object.fromEntries([
      ...many('pricey.example', 60, 'price_very_high'),
      ...many('other.example', 5, 'price_very_high'),
      ...Array.from({ length: 30 }, (_, i) => res(`https://s${i}.example/x`, 'gggggggg', go(0.01))),
    ]),
  };
  const { stats, markdown, posts } = weeklyReport(idx);
  const r = stats.reasons.find((x) => x.code === 'price_very_high');
  assert.equal(r.count, 65);
  assert.equal(r.one_host, 60);
  assert.match(r.fix, /atomic units/);
  assert.match(markdown, /\| Ask more than \$100 a call \| 65 \| check the amount in atomic units .*\(60 of them on one host\) \|/);
  for (const t of [markdown, posts.x, posts.discord, String(posts.reddit)]) assert.doesNotMatch(t, /pricey\.example/);
  // Spread over many hosts: no note.
  const spread = { days, resources: Object.fromEntries(Array.from({ length: 60 }, (_, i) => res(`https://h${i}.example/x`, 'nnnnnnnn', { verdict: 'no_go', codes: ['no_402'], networks: [] }))) };
  assert.equal(weeklyStats(spread).reasons[0].one_host, undefined);
});
