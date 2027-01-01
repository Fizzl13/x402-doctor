// Real payments on chain (lib/onchain-payments.js) against a fake Base node: signed USDC transfers to watched payout
// addresses, counted per UTC day, and USDC sent back out of them (closed loops). No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mergePayTos, collect, windowOf, totalsOf, createOnchainPayments, TRANSFER, AUTH_USED, USDC, PERMIT2_PROXIES, PROXY_SETTLED } = require('../lib/onchain-payments');
const { payTosOf } = require('../lib/trust-scan');

const P1 = '0x1111111111111111111111111111111111111111';
const P2 = '0x2222222222222222222222222222222222222222';
const A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OWN = '0xA12871853F653F76EC303B94AC4fb6C46578a3F1';
const pad = (a) => `0x${a.toLowerCase().slice(2).padStart(64, '0')}`;
const hex = (n) => `0x${n.toString(16)}`;

// A node whose chain tip is `tip` (2-second blocks, tip at headIso). transfers: [block, from, to, micro-USDC, signed],
// signed true (EIP-3009), 'proxy' (settled through x402's Permit2 proxy) or false (a plain transfer).
// limits: { maxSpan } refuses wider getLogs ranges; { archiveBelow } refuses blocks older than that.
function fakeNode({ tip, headIso, transfers, maxSpan = Infinity, archiveBelow = 0, blockSeconds = 2 }) {
  const calls = [];
  const logs = transfers.map(([block, from, to, value, signed], i) => ({ block, from: from.toLowerCase(), to: to.toLowerCase(), value, signed, tx: `0x${String(i + 1).padStart(64, '0')}` }));
  const reply = (result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
  const fail = (message) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message } }) });
  const fetchImpl = async (_url, { body }) => {
    const { method, params } = JSON.parse(body);
    calls.push(method);
    if (method === 'eth_blockNumber') return reply(hex(tip));
    if (method === 'eth_getBlockByNumber') {
      const b = parseInt(params[0], 16);
      return reply({ number: params[0], timestamp: hex(Math.round(Date.parse(headIso) / 1000 - blockSeconds * (tip - b))) });
    }
    if (method === 'eth_getLogs') {
      const f = params[0];
      const from = parseInt(f.fromBlock, 16), to = parseInt(f.toBlock, 16);
      if (to - from + 1 > maxSpan) return fail('query returned more than 10000 results');
      if (from < archiveBelow) return fail('Archive requests require a personal token');
      const inRange = logs.filter((l) => l.block >= from && l.block <= to);
      if (Array.isArray(f.address)) {
        assert.deepEqual(f.address, PERMIT2_PROXIES);
        assert.deepEqual(f.topics, [PROXY_SETTLED]);
        calls.push('proxy');
        return reply(inRange.filter((l) => l.signed === 'proxy').map((l) => ({ address: PERMIT2_PROXIES[1], topics: [PROXY_SETTLED[0]], data: '0x', blockNumber: hex(l.block), transactionHash: l.tx })));
      }
      assert.equal(f.address.toLowerCase(), USDC);
      if (f.topics[0] === TRANSFER) {
        // Transfers to the payout addresses (topic 2), or out of them (topic 1).
        const senders = f.topics[1] ? new Set(f.topics[1]) : null, targets = f.topics[2] ? new Set(f.topics[2]) : null;
        return reply(inRange.filter((l) => (!senders || senders.has(pad(l.from))) && (!targets || targets.has(pad(l.to)))).map((l) => ({ topics: [TRANSFER, pad(l.from), pad(l.to)], data: hex(l.value), blockNumber: hex(l.block), transactionHash: l.tx })));
      }
      if (f.topics[0] === AUTH_USED) {
        const who = new Set(f.topics[1]);
        return reply(inRange.filter((l) => l.signed === true && who.has(pad(l.from))).map((l) => ({ topics: [AUTH_USED, pad(l.from), pad('0x01')], data: '0x', blockNumber: hex(l.block), transactionHash: l.tx })));
      }
    }
    return fail(`unexpected ${method}`);
  };
  return { fetchImpl, calls };
}

test('mergePayTos: lowercase Base payout addresses with the day last seen; placeholders skipped, old ones dropped', () => {
  let m = mergePayTos(null, [{ pay_tos: [P1.toUpperCase().replace('0X', '0x'), '0x0000000000000000000000000000000000000000'] }, { pay_tos: ['nope'] }, {}], '2026-10-01');
  assert.deepEqual(m.pay_tos, { [P1]: '2026-10-01' });
  m = mergePayTos(m, [{ pay_tos: [P2] }], '2026-10-15');
  assert.deepEqual(m.pay_tos, { [P1]: '2026-10-01', [P2]: '2026-10-15' }, '14 days: still kept');
  m = mergePayTos(m, [], '2026-10-16');
  assert.deepEqual(m.pay_tos, { [P2]: '2026-10-15' });
  assert.equal(m.network, 'eip155:8453');
});

test('collect: signed USDC payments per payout address per day; unsigned transfers, our own wallet and self-payments left out', async () => {
  // The tip (after 10 confirmations) is block 100000 at 00:10 UTC on 19 Oct: block 99700 is midnight.
  const node = fakeNode({
    tip: 100010,
    headIso: '2026-10-19T00:10:20Z',
    transfers: [
      [99000, A, P1, 10000, true], // 18 Oct, 23:36
      [99100, A, P1, 20000, true],
      [99200, B, P1, 30000, false], // a plain transfer, not an x402 payment
      [99300, OWN, P1, 50000, true], // x402 Doctor's own test purchase
      [99400, P1, P1, 10000, true],
      [99800, B, P2, 40000, true], // 19 Oct
      [99900, A, '0x3333333333333333333333333333333333333333', 10000, true], // not watched
    ],
  });
  const lines = [];
  const state = await collect(null, { payTos: [P1, P2], nodes: ['https://node.test'], fetchImpl: node.fetchImpl, now: () => Date.parse('2026-10-19T00:11:00Z'), log: (l) => lines.push(l) });
  assert.equal(state.last_block, 100000);
  assert.deepEqual(state.pay_tos[P1].d['2026-10-18'], [2, 30000, [A.slice(2, 12)]]);
  assert.deepEqual(state.pay_tos[P2].d['2026-10-19'], [1, 40000, [B.slice(2, 12)]]);
  assert.equal(state.pay_tos[P1].since, '2026-10-19');
  // First run: the last 9,000 blocks, split at midnight.
  assert.deepEqual(state.days, { '2026-10-18': { covered: 8700, seconds: 17400 }, '2026-10-19': { covered: 301, seconds: 602 } });
  assert.match(lines.at(-1), /3 signed payments and 0 outgoing transfers added, up to block 100000/);

  // A day later: the window is the complete days before today that were read.
  const later = { ...state, updated: '2026-10-19T23:00:00.000Z', pay_tos: { ...state.pay_tos, [P1]: { ...state.pay_tos[P1], since: '2026-10-18' } } };
  assert.equal(windowOf(later, P2), null, 'watched since 19 Oct: no complete day yet');
  const w = windowOf(later, P1.toUpperCase().replace('0X', '0x'));
  assert.deepEqual({ ...w, as_of: undefined }, { network: 'eip155:8453', pay_to: P1, days: 1, payments: 2, payers: 1, payers_wide: 0, payers_paid_back: 0, usd_paid_back: 0, usd: 0.03, coverage: 0.201, as_of: undefined });
  const t = totalsOf(later);
  assert.deepEqual([t.days, t.watched, t.pay_tos_paid, t.payments, t.payers, t.usd], [1, 2, 1, 2, 1, 0.03]);
});

test('collect: payments settled through x402\'s Permit2 proxy (upto, as Cloudflare\'s gateway pays) count; the proxy is only asked when needed', async () => {
  const node = fakeNode({
    tip: 100010,
    headIso: '2026-10-19T00:10:20Z',
    transfers: [
      [99800, A, P1, 45000, 'proxy'], // upto: settled for less than the 50000 maximum
      [99810, B, P1, 30000, false], // a plain transfer: still not a payment
      [99820, OWN, P1, 50000, 'proxy'], // our own wallet: still left out
    ],
  });
  const state = await collect(null, { payTos: [P1], nodes: ['https://node.test'], fetchImpl: node.fetchImpl, now: () => Date.parse('2026-10-19T00:11:00Z') });
  assert.deepEqual(state.pay_tos[P1].d['2026-10-19'], [1, 45000, [A.slice(2, 12)]]);

  // Only EIP-3009 payments in the range: the proxy's logs aren't asked for.
  const plain = fakeNode({ tip: 100010, headIso: '2026-10-19T00:10:20Z', transfers: [[99800, A, P1, 10000, true]] });
  await collect(null, { payTos: [P1], nodes: ['https://node.test'], fetchImpl: plain.fetchImpl, now: () => Date.parse('2026-10-19T00:11:00Z') });
  assert.ok(!plain.calls.includes('proxy'));
});

test('collect: the block time is measured, so 0.2-second blocks (Base since 5 Nov 2026) land on the right day', async () => {
  // Tip after 10 confirmations: block 100000 at 00:10:00 UTC on 19 Oct, 0.2 s blocks, so 19 Oct starts at block 97000.
  const node = fakeNode({
    tip: 100010,
    headIso: '2026-10-19T00:10:02Z',
    blockSeconds: 0.2,
    transfers: [
      [96000, A, P1, 10000, true], // 18 Oct, 23:56:40
      [99000, A, P1, 20000, true], // 19 Oct, 00:06:40 (with 2-second blocks it would have counted as 18 Oct, 23:36)
    ],
  });
  const state = await collect(null, { payTos: [P1], nodes: ['https://node.test'], fetchImpl: node.fetchImpl, now: () => Date.parse('2026-10-19T00:11:00Z') });
  assert.deepEqual(state.pay_tos[P1].d['2026-10-18'], [1, 10000, [A.slice(2, 12)]]);
  assert.deepEqual(state.pay_tos[P1].d['2026-10-19'], [1, 20000, [A.slice(2, 12)]]);
  // 9,000 blocks of 0.2 s: 30 minutes, 20 of them before midnight.
  assert.deepEqual(state.days, { '2026-10-18': { covered: 6000, seconds: 1200 }, '2026-10-19': { covered: 3001, seconds: 600 } });
});

test('coverage: seconds of the day read; days stored before 6 Nov 2026 count 43,200 blocks a day, marked days 1 of 1', () => {
  const { dayCoverage } = require('../lib/onchain-payments');
  assert.equal(dayCoverage({ days: { d: { covered: 21600 } } }, 'd'), 0.5, 'old Base day: blocks of 2 s');
  assert.equal(dayCoverage({ days: { d: { covered: 432000, seconds: 86400 } } }, 'd'), 1, '0.2 s blocks, a full day');
  assert.equal(dayCoverage({ days: { d: { covered: 201996, seconds: 90000 } } }, 'd'), 1, 'never above 1');
  assert.equal(dayCoverage({ per_day: 1, days: { d: { covered: 1 } } }, 'd'), 1, 'Solana and the others mark a day read');
  assert.equal(dayCoverage({ days: {} }, 'd'), 0);
});

test('wallets that pay 10 or more payout addresses (checkers, scanners) are counted apart, per address and in total', () => {
  const day = '2026-10-20';
  const addr = (i) => `0x${String(i).padStart(40, 'a')}`;
  const pay_tos = {};
  // Twelve sellers paid by the same wallet W; the first also by an ordinary buyer O, the last by a wallet paying 2.
  for (let i = 1; i <= 12; i++) pay_tos[addr(i)] = { since: '2026-10-19', d: { [day]: [3, 30000, ['wwwwwwwwww', ...(i === 1 ? ['oooooooooo'] : []), ...(i >= 11 ? ['tttttttttt'] : [])]] } };
  const state = { version: 1, updated: '2026-10-21T08:00:00.000Z', days: { [day]: { covered: 43200 } }, pay_tos };
  assert.equal(windowOf(state, addr(1)).payers_wide, 1, 'W pays 12 sellers');
  assert.deepEqual([windowOf(state, addr(1)).payers, windowOf(state, addr(5)).payers, windowOf(state, addr(5)).payers_wide], [2, 1, 1]);
  assert.deepEqual([windowOf(state, addr(12)).payers, windowOf(state, addr(12)).payers_wide], [2, 1], 'paying 2 sellers is not wide');
  const t = totalsOf(state);
  assert.deepEqual([t.pay_tos_paid, t.pay_tos_paid_only_wide, t.payers, t.payers_wide, t.wide_sellers], [12, 9, 3, 1, 10]);
});

test('closed loops: USDC sent back from a payout address to the wallets that paid it', async () => {
  // P1: A pays it 3 times ($0.03), and P1 sweeps $0.03 back to A the same day: a closed loop.
  // P2: B pays $0.04, P2 refunds B $0.01 and sends $5 to an exchange C: paid back, but not a loop.
  const C = '0xcccccccccccccccccccccccccccccccccccccccc';
  const node = fakeNode({
    tip: 100010,
    headIso: '2026-10-19T00:10:20Z',
    transfers: [
      [99000, A, P1, 10000, true], [99010, A, P1, 10000, true], [99020, A, P1, 10000, true],
      [99030, P1, A, 30000, false], // the sweep back: a plain transfer
      [99040, B, P2, 40000, true],
      [99050, P2, B, 10000, false], [99060, P2, C, 5000000, false],
      [99070, C, P2, 1, false], // into P2 but not signed: not a payment
    ],
  });
  const lines = [];
  const state = await collect(null, { payTos: [P1, P2], nodes: ['https://node.test'], fetchImpl: node.fetchImpl, now: () => Date.parse('2026-10-19T00:11:00Z'), log: (l) => lines.push(l) });
  assert.match(lines.at(-1), /4 signed payments and 3 outgoing transfers added/);
  assert.deepEqual(state.pay_tos[P1].d['2026-10-18'], [3, 30000, [A.slice(2, 12)], { [A.slice(2, 12)]: 30000 }]);
  assert.deepEqual(state.pay_tos[P2].d['2026-10-18'][3], { [B.slice(2, 12)]: 10000, [C.slice(2, 12)]: 5000000 });

  const later = { ...state, updated: '2026-10-19T23:00:00.000Z', pay_tos: Object.fromEntries(Object.entries(state.pay_tos).map(([a, e]) => [a, { ...e, since: '2026-10-18' }])) };
  const w1 = windowOf(later, P1), w2 = windowOf(later, P2);
  assert.deepEqual([w1.payers, w1.payers_paid_back, w1.usd_paid_back, w1.closed_loop], [1, 1, 0.03, true]);
  assert.deepEqual([w2.payers, w2.payers_paid_back, w2.usd_paid_back, w2.closed_loop], [1, 1, 0.01, undefined], 'a refund of a quarter: not a loop');
  const t = totalsOf(later);
  assert.deepEqual([t.pay_tos_paid, t.pay_tos_closed_loop, t.payers_paid_back, t.usd_paid_back], [2, 1, 2, 0.04]);
});

test('closed loops: a wide payer paid back, or an address that only sends, is not a loop or a paid seller', () => {
  const day = '2026-10-20';
  const addr = (i) => `0x${String(i).padStart(40, 'a')}`;
  const pay_tos = {};
  // W pays 12 sellers; seller 1 pays W back everything; seller 2 has no payments, only sends USDC out.
  for (let i = 1; i <= 12; i++) pay_tos[addr(i)] = { since: '2026-10-19', d: { [day]: [1, 10000, ['wwwwwwwwww'], ...(i === 1 ? [{ wwwwwwwwww: 10000 }] : [])] } };
  pay_tos[addr(13)] = { since: '2026-10-19', d: { [day]: [0, 0, [], { oooooooooo: 70000 }] } };
  const state = { version: 1, updated: '2026-10-21T08:00:00.000Z', days: { [day]: { covered: 43200 } }, pay_tos };
  assert.deepEqual([windowOf(state, addr(1)).payers_paid_back, windowOf(state, addr(1)).closed_loop], [1, undefined], 'no ordinary payer: not called a loop');
  assert.equal(windowOf(state, addr(13)).payments, 0);
  const t = totalsOf(state);
  assert.deepEqual([t.pay_tos_paid, t.pay_tos_closed_loop], [12, 0], 'sending only is not being paid');
});

test('collect: a range the node finds too wide is halved; blocks it no longer serves are skipped, not retried forever', async () => {
  let node = fakeNode({ tip: 50010, headIso: '2026-10-19T12:00:00Z', transfers: [[45000, A, P1, 10000, true], [49000, B, P1, 10000, true]], maxSpan: 3000 });
  let state = await collect(null, { payTos: [P1], nodes: ['https://node.test'], fetchImpl: node.fetchImpl, chunk: 9001, now: () => Date.parse('2026-10-19T12:00:30Z') });
  assert.deepEqual(state.pay_tos[P1].d['2026-10-19'], [2, 20000, [A.slice(2, 12), B.slice(2, 12)]]);

  // 20,000 blocks later, and the node only serves the last 9,000: the rest is skipped and lowers coverage.
  node = fakeNode({ tip: 70010, headIso: '2026-10-19T23:06:40Z', transfers: [[55000, A, P1, 10000, true], [69000, A, P1, 10000, true]], archiveBelow: 61000 });
  const lines = [];
  state = await collect(state, { payTos: [P1], nodes: ['https://node.test'], fetchImpl: node.fetchImpl, now: () => Date.parse('2026-10-19T23:07:00Z'), log: (l) => lines.push(l) });
  assert.equal(state.last_block, 70000);
  assert.deepEqual(state.pay_tos[P1].d['2026-10-19'], [3, 30000, [A.slice(2, 12), B.slice(2, 12)]], 'block 55000 was skipped');
  assert.ok(lines.some((l) => /blocks 50001-60999 skipped: Archive requests/.test(l)), lines.join('\n'));
  assert.equal(state.days['2026-10-19'].covered, 9001 + 9001);
});

test('collect: no payout addresses or nothing new is a no-op; days older than 8 are dropped', async () => {
  const node = fakeNode({ tip: 1010, headIso: '2026-10-19T12:00:00Z', transfers: [] });
  const old = { version: 1, network: 'eip155:8453', token: USDC, updated: '2026-10-10T00:00:00.000Z', last_block: 1000, days: { '2026-10-01': { covered: 43200 }, '2026-10-18': { covered: 43200 } }, pay_tos: { [P1]: { since: '2026-10-01', d: { '2026-10-01': [1, 1, ['aa']] } }, [P2]: { since: '2026-10-01', d: { '2026-10-01': [1, 1, ['bb']] } } } };
  const s = await collect(old, { payTos: [P1], nodes: ['https://node.test'], fetchImpl: node.fetchImpl, now: () => Date.parse('2026-10-19T12:00:30Z') });
  assert.equal(s.last_block, 1000);
  assert.deepEqual(Object.keys(s.days), ['2026-10-18']);
  assert.deepEqual(s.pay_tos, { [P1]: { since: '2026-10-01', d: {} } }, 'P2 is no longer listed and has nothing left');
});

test('createOnchainPayments: lookup and totals from the published file', async () => {
  const data = { version: 1, updated: '2026-10-19T05:00:00.000Z', last_block: 1, days: { '2026-10-18': { covered: 43200 } }, pay_tos: { [P1]: { since: '2026-10-01', d: { '2026-10-18': [5, 50000, ['aa', 'bb']] } } } };
  const payments = createOnchainPayments({ url: 'https://raw.test/payments.json', fetchImpl: async () => ({ ok: true, json: async () => data }) });
  assert.deepEqual(await payments.lookup(P1, { waitMs: 1000 }), { network: 'eip155:8453', pay_to: P1, days: 1, payments: 5, payers: 2, payers_wide: 0, payers_paid_back: 0, usd_paid_back: 0, usd: 0.05, coverage: 1, as_of: data.updated });
  assert.equal(await payments.lookup(P2), null);
  assert.equal((await payments.totals()).payers, 2);
  // By the Trust Index's fingerprint of the address: today's, and the ten characters from before January 2027.
  const print = require('../lib/payee-history').payToMap([{ network: 'eip155:8453', pay_to: P1 }])['eip155:8453'];
  const found = async (p, network = 'eip155:8453') => (await payments.byFingerprint(network, p))?.pay_to ?? null;
  assert.deepEqual([await found(print), await found(print.slice(0, 10)), await found(print.slice(0, 11)), await found(`${print.slice(0, 31)}x`), await found(print, 'solana:x')], [P1, P1, null, null, null]);
  assert.equal(payments.loaded(), true);
  // Before the file is loaded (or when it can't be), lookup's null doesn't mean "not watched".
  const down = createOnchainPayments({ url: 'https://raw.test/payments.json', fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(down.loaded(), false);
  assert.equal(await down.lookup(P1, { waitMs: 1000 }), null);
  assert.equal(down.loaded(), false);
});

test('payTosOf: the Base payout addresses of a check, lowercase, once each', () => {
  assert.deepEqual(payTosOf([
    { network: 'eip155:8453', pay_to: '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD' },
    { network: 'eip155:8453', pay_to: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' },
    { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', pay_to: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9' },
    { network: 'eip155:137', pay_to: P1 },
  ]), { pay_tos: ['0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'] });
  assert.deepEqual(payTosOf([]), {});
});

test('returning buyers: wallets that paid the same address on 3 or more separate days, checkers left out', () => {
  const { returningNote } = require('../lib/onchain-payments');
  const days = ['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'];
  const addr = (i) => `0x${String(i).padStart(40, 'a')}`;
  const on = (...lists) => Object.fromEntries(lists.map((l, i) => [days[i], l.length ? [l.length * 50, 1000 * l.length, l] : null]).filter(([, v]) => v));
  const pay_tos = {
    // r1 comes back on three days, r2 on four; b makes many payments on one day, t pays on two days.
    [addr(1)]: { since: '2026-12-01', d: on(['r1', 'r2', 'b', 'wide'], ['r1', 'r2', 't', 'wide'], ['r2', 't', 'wide'], ['r1', 'r2', 'wide']) },
    // Paid by the checker only, on every day: no ordinary wallet, so nothing to say.
    [addr(2)]: { since: '2026-12-01', d: on(['wide'], ['wide'], ['wide'], ['wide']) },
    // r2 came back here too: one wallet, two sellers. b came once.
    [addr(3)]: { since: '2026-12-01', d: on(['r2', 'b'], ['r2'], ['r2'], []) },
    // Watched for two complete days: too short to come back three times.
    [addr(4)]: { since: '2026-12-18', d: { [days[2]]: [1, 1000, ['n']], [days[3]]: [1, 1000, ['n']] } },
  };
  for (let i = 5; i <= 14; i++) pay_tos[addr(i)] = { since: '2026-12-01', d: on(['wide']) };
  const state = { version: 1, updated: '2026-12-20T08:00:00.000Z', days: Object.fromEntries(days.map((d) => [d, { covered: 43200 }])), pay_tos };
  assert.deepEqual(windowOf(state, addr(1)).returning, { payers: 2, of: 4, min_days: 3, every_day: 1 });
  assert.equal(windowOf(state, addr(2)).returning, undefined, 'only a checker paid it');
  assert.deepEqual(windowOf(state, addr(3)).returning, { payers: 1, of: 2, min_days: 3, every_day: 0 });
  assert.equal(windowOf(state, addr(4)).returning, undefined, 'two days watched');
  assert.equal(windowOf(state, addr(5)).returning, undefined);

  const t = totalsOf(state).returning;
  assert.deepEqual(t, { payers: 2, of: 4, pay_tos: 2, pairs: 3, min_days: 3 }, 'r2 counts once as a wallet, twice as a pair; n is not counted');
  const { sellersOf } = require('../lib/onchain-payments');
  const list = sellersOf(state, null, { limit: 1 });
  assert.deepEqual(list.total.returning, t);
  assert.equal(list.sellers.length, 1);
  assert.deepEqual(list.most_returning.map((x) => [x.pay_to, x.returning.payers]), [[addr(1), 2], [addr(3), 1]], 'also the ones past the limit');

  assert.equal(returningNote(windowOf(state, addr(1))), ' Of the 4 wallets that are not checkers, 2 paid on 3 or more separate days.');
  assert.equal(returningNote(windowOf(state, addr(3))), ' Of the 2 wallets, 1 paid on 3 or more separate days.');
  const note = (payers, of, more = {}, w = {}) => returningNote({ ...w, returning: { payers, of, min_days: 3, ...more } });
  assert.equal(note(0, 1), ' The only wallet did not pay on 3 or more separate days.');
  assert.equal(note(1, 1, {}, { payers_wide: 1 }), ' The only wallet that is not a checker paid on 3 or more separate days.');
  assert.equal(note(0, 9), ' Of the 9 wallets, none paid on 3 or more separate days.');
  assert.equal(note(2, 2), ' Of the 2 wallets, both paid on 3 or more separate days.');
  assert.equal(note(9, 9), ' Of the 9 wallets, all paid on 3 or more separate days.');
  assert.equal(note(7800, 9000, { at_least: true }, { payers_wide: 3 }), ' Of the at least 9000 wallets that are not checkers, at least 7800 paid on 3 or more separate days.');
  assert.equal(note(9000, 9000, { at_least: true }), ' Of the at least 9000 wallets, at least 9000 paid on 3 or more separate days.');
  assert.equal(note(0, 9000, { at_least: true }), '', 'a capped count cannot say none');
  assert.equal(returningNote({}), '');
  assert.equal(returningNote(null), '');
});

test('returning buyers: a closed loop keeps its count beside the warning, but is not named as a seller buyers return to', () => {
  const { sellersOf } = require('../lib/onchain-payments');
  const days = ['2026-12-16', '2026-12-17', '2026-12-18'];
  const loop = `0x${'1'.repeat(40)}`, real = `0x${'2'.repeat(40)}`;
  const state = {
    version: 1, updated: '2026-12-19T08:00:00.000Z', days: Object.fromEntries(days.map((d) => [d, { covered: 43200 }])),
    pay_tos: {
      [loop]: { since: '2026-12-01', d: Object.fromEntries(days.map((d) => [d, [5, 50000, ['own'], { own: 50000 }]])) },
      [real]: { since: '2026-12-01', d: Object.fromEntries(days.map((d) => [d, [1, 1000, ['buyer']]])) },
    },
  };
  const w = windowOf(state, loop);
  assert.deepEqual([w.closed_loop, w.returning], [true, { payers: 1, of: 1, min_days: 3, every_day: 1 }]);
  assert.deepEqual(sellersOf(state).most_returning.map((x) => x.pay_to), [real]);
  assert.deepEqual(totalsOf(state).returning, { payers: 1, of: 1, pay_tos: 1, pairs: 1, min_days: 3 }, 'only the real buyer');
});

test('checkers are judged over the whole window, also for an address watched for a shorter time', () => {
  const { sellersOf } = require('../lib/onchain-payments');
  const days = ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'];
  const addr = (i) => `0x${String(i).padStart(40, 'b')}`;
  const pay_tos = { [addr(1)]: { since: days[4], d: Object.fromEntries(days.slice(4).map((d) => [d, [1, 1000, ['robot']]])) } };
  // On the first day the robot paid nine other addresses: ten in all over the week, one in the new address's own days.
  for (let i = 2; i <= 10; i++) pay_tos[addr(i)] = { since: '2026-12-01', d: { [days[0]]: [1, 1000, ['robot']] } };
  const state = { version: 1, updated: '2026-12-20T08:00:00.000Z', days: Object.fromEntries(days.map((d) => [d, { covered: 43200 }])), pay_tos };
  const w = windowOf(state, addr(1));
  assert.deepEqual([w.days, w.payers, w.payers_wide, w.returning], [3, 1, 1, undefined]);
  assert.equal(sellersOf(state).most_returning, undefined);
  assert.equal(totalsOf(state).returning, undefined);
});
