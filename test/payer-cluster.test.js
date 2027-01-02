// Payer cluster check (lib/payer-cluster.js) against a simulated Base chain: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSanctions } = require('../lib/sanctions');
const { createPayerCluster, validateQuery, usdc, USDC_BASE, ZERO_ADDRESS } = require('../lib/payer-cluster');

const LATEST = 40_000_000;
const DAY = 86400;
const NOW = Date.parse('2026-12-19T12:00:00Z');
const pad = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;

// wallets: address -> { block, funder, amount (units), emptiedAfter? }; funders: address -> { code, nonce }
function fakeChain({ wallets, funders, down = false }) {
  const calls = [];
  const blockTime = (b) => Math.floor(NOW / 1000) - (LATEST - b) * 2;
  const fetchImpl = async (_url, init) => {
    if (down) throw new Error('connect ECONNREFUSED');
    const { id, method, params } = JSON.parse(init.body);
    calls.push(method);
    const ok = (result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
    if (method === 'eth_blockNumber') return ok(`0x${LATEST.toString(16)}`);
    if (method === 'eth_call') {
      assert.equal(params[0].to, USDC_BASE);
      const who = `0x${params[0].data.slice(-40)}`;
      const at = Number(BigInt(params[1]));
      const w = wallets[who];
      const has = w && at >= w.block && !(w.emptyAt && at >= w.emptyAt);
      return ok(`0x${(has ? w.amount : 0).toString(16).padStart(64, '0')}`);
    }
    if (method === 'eth_getLogs') {
      const b = Number(BigInt(params[0].fromBlock));
      const to = `0x${params[0].topics[2].slice(-40)}`;
      const w = wallets[to];
      if (!w || w.block !== b || w.noLog) return ok([]);
      const real = { topics: [params[0].topics[0], pad(w.funder), params[0].topics[2]], data: `0x${w.amount.toString(16).padStart(64, '0')}`, transactionHash: `0xtx${b}` };
      // A zero-value spam transfer from another address can come first in the same block.
      const spam = { topics: [params[0].topics[0], pad('0x00000000000000000000000000000000000005ab'), params[0].topics[2]], data: `0x${'0'.repeat(64)}`, transactionHash: '0xspam' };
      return ok(w.spamFirst ? [spam, real] : [real]);
    }
    if (method === 'eth_getBlockByNumber') return ok({ timestamp: `0x${blockTime(Number(BigInt(params[0]))).toString(16)}` });
    if (method === 'eth_getCode') return ok(funders[params[0]]?.code || '0x');
    if (method === 'eth_getTransactionCount') return ok(`0x${(funders[params[0]]?.nonce || 0).toString(16)}`);
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { message: 'unknown method' } }) };
  };
  return { fetchImpl, calls, wallets };
}

const listed = (bad) => ({ enabled: true, ready: async () => ({}), check: (a) => ({ listed: bad.includes(a.toLowerCase()), entries: [] }) });

const FACTORY = '0x6ab0bc1d16a9d59504cfa858def210f9ddadd53d';
const BRIDGE = '0x4b5c71082d027d16d2a146465d66f9eec11634f6';
const W = ['0x3a5db87d8fcf46cca13bd7155982a32e2e24b2b0', '0x83fb3ba8b4fac9c6e5166a8da29d610708176a54', '0xddf44350ff7e0f5ea6bbf576158e0db2a0f8021e'];
const BIG = '0x79f896ff38690000000000000000000000000001';
const NEWW = '0x0000000000000000000000000000000000000abc';

function setup(extra = {}) {
  const wallets = {
    [W[0]]: { block: 35_000_000, funder: FACTORY, amount: 136325 },
    [W[1]]: { block: 35_100_000, funder: FACTORY, amount: 184128 },
    [W[2]]: { block: 35_200_000, funder: FACTORY, amount: 253077 },
    [BIG]: { block: 30_000_000, funder: BRIDGE, amount: 25_000_000 },
    [NEWW]: { block: LATEST - 1000, funder: '0x00000000000000000000000000000000000000f1', amount: 5_000_000 },
  };
  const funders = { [FACTORY]: { code: '0x', nonce: 498 }, [BRIDGE]: { code: '0x6080', nonce: 1 }, '0x00000000000000000000000000000000000000f1': { code: '0x', nonce: 3 }, ...extra.addFunders };
  const chain = fakeChain({ wallets, funders, ...extra });
  return { chain, cluster: createPayerCluster({ rpcUrl: 'http://rpc.invalid', fetchImpl: chain.fetchImpl, now: () => NOW, ...extra.opts }) };
}

test('validateQuery: 0x address required, Base only, checked before payment', () => {
  assert.match(validateQuery({}).error, /address is required/);
  assert.match(validateQuery({ address: 'abc' }).error, /0x/);
  assert.equal(validateQuery({ address: W[0], network: 'solana' }).code, 'unsupported_network');
  assert.deepEqual(validateQuery({ address: W[0], network: 'base' }), { address: W[0], network: 'eip155:8453' });
  assert.deepEqual(validateQuery({ address: W[0], network: 'eip155:8453' }), { address: W[0], network: 'eip155:8453' });
});

test('usdc formats 6-decimal units', () => {
  assert.equal(usdc(136325n), '0.136325');
  assert.equal(usdc(25000000n), '25');
  assert.equal(usdc(0n), '0');
});

test('a wallet factory: busy EOA funder, small funding: caution; the third wallet from it adds funder_shared', async () => {
  const { cluster } = setup();
  const first = await cluster.lookup(W[0]);
  assert.equal(first.verdict, 'caution');
  assert.deepEqual(first.reasons, ['small_funding_from_busy_wallet']);
  assert.equal(first.funder.address, FACTORY);
  assert.equal(first.funder.kind, 'eoa');
  assert.equal(first.funder.sent_txs, 498);
  assert.equal(first.funder.funding.amount, '0.136325');
  assert.equal(first.funder.funding.tx, '0xtx35000000');
  assert.equal(first.cluster.same_funder_asked, 1);
  await cluster.lookup(W[1]);
  const third = await cluster.lookup(W[2]);
  assert.deepEqual(third.reasons, ['funder_shared', 'small_funding_from_busy_wallet']);
  assert.equal(third.cluster.same_funder_asked, 3);
  // Asking about the same wallet again does not grow the cluster.
  assert.equal((await cluster.lookup(W[2])).cluster.same_funder_asked, 3);
});

test('a contract funder (bridge, onramp) is go with funder_is_contract and no cluster count', async () => {
  const { cluster } = setup();
  const out = await cluster.lookup(BIG);
  assert.equal(out.verdict, 'go');
  assert.deepEqual(out.reasons, ['funder_is_contract']);
  assert.equal(out.funder.kind, 'contract');
  assert.equal(out.cluster, null);
});

test('a wallet funded less than a day ago is caution wallet_new', async () => {
  const { cluster } = setup();
  const out = await cluster.lookup(NEWW);
  assert.equal(out.verdict, 'caution');
  assert.deepEqual(out.reasons, ['wallet_new']);
  assert.equal(out.wallet.age_days, 0);
});

test('a sanctioned funder or wallet is no_go; the pattern alone never is', async () => {
  const { cluster } = setup({ opts: { sanctions: listed([FACTORY]) } });
  const out = await cluster.lookup(W[0]);
  assert.equal(out.verdict, 'no_go');
  assert.deepEqual(out.reasons, ['funder_sanctioned']);
  assert.equal(out.sanctions_screen, 'done');
  const payer = createPayerCluster({ fetchImpl: setup().chain.fetchImpl, now: () => NOW, sanctions: listed([BIG]) });
  const p = await payer.lookup(BIG);
  assert.equal(p.verdict, 'no_go');
  assert.ok(p.reasons.includes('payer_sanctioned'));
});

test('list on but not loadable: sanctions_screen unavailable and caution sanctions_unavailable, never a plain go', async () => {
  const { cluster } = setup({ opts: { sanctions: { enabled: true, ready: async () => null, check: () => null } } });
  const out = await cluster.lookup(BIG);
  assert.equal(out.sanctions_screen, 'unavailable');
  assert.equal(out.verdict, 'caution');
  assert.ok(out.reasons.includes('sanctions_unavailable'));
});

test('an old list is named with its date, whatever it said; a fresh one is not', async () => {
  const day = 86_400_000;
  let t = NOW;
  const sanctions = createSanctions({ list: { addresses: [{ address: FACTORY, entries: [{ name: 'TEST' }] }], checkedAt: new Date(NOW).toISOString() }, now: () => t, fetchImpl: async () => { throw new Error('down'); } });
  const { cluster } = setup({ opts: { sanctions } });
  const said = async (w) => { const r = await cluster.lookup(w); return [r.verdict === 'no_go', r.sanctions_screen, r.sanctions_list]; };
  const old = { stale: true, checked_at: new Date(NOW).toISOString() };
  assert.deepEqual(await said(W[0]), [true, 'done', undefined]);
  t = NOW + 4 * day;
  assert.deepEqual([await said(W[0]), await said(BIG)], [[true, 'done', old], [false, 'done', old]]);
  t = NOW + 11 * day; // it clears nobody any more
  const last = await said(BIG);
  assert.deepEqual([(await said(W[0]))[0], last], [true, [false, 'unavailable', old]]);
});

test('screening off (SANCTIONS=off): sanctions_screen off, no caution for it', async () => {
  const { cluster } = setup({ opts: { sanctions: { enabled: false, ready: async () => null, check: () => null } } });
  const out = await cluster.lookup(BIG);
  assert.equal(out.sanctions_screen, 'off');
  assert.equal(out.verdict, 'go');
});

test('the list is loaded on first use: a fresh process still screens (ready() before check())', async () => {
  let loaded = false;
  const sanctions = { enabled: true, ready: async () => { loaded = true; return {}; }, check: (a) => (loaded ? { listed: a.toLowerCase() === BIG, entries: [] } : null) };
  const { cluster } = setup({ opts: { sanctions } });
  const out = await cluster.lookup(BIG);
  assert.equal(out.verdict, 'no_go');
  assert.deepEqual(out.reasons.slice(0, 1), ['payer_sanctioned']);
  assert.equal(out.sanctions_screen, 'done');
});

test('a wallet without USDC is not cached: funded later, the next lookup finds the funder', async () => {
  const { cluster, chain } = setup();
  const later = '0x0000000000000000000000000000000000000bbb';
  assert.deepEqual((await cluster.lookup(later)).reasons, ['funding_unknown']);
  chain.wallets[later] = { block: 39_000_000, funder: FACTORY, amount: 2_000_000 };
  const out = await cluster.lookup(later);
  assert.equal(out.funder.address, FACTORY);
});

test('minted USDC (CCTP, from the zero address) is funder_is_mint, never counted as a shared funder', async () => {
  const { cluster, chain } = setup();
  const minted = ['0x0000000000000000000000000000000000000c01', '0x0000000000000000000000000000000000000c02', '0x0000000000000000000000000000000000000c03'];
  for (const [i, w] of minted.entries()) chain.wallets[w] = { block: 36_000_000 + i, funder: ZERO_ADDRESS, amount: 500_000 };
  let out;
  for (const w of minted) out = await cluster.lookup(w);
  assert.equal(out.verdict, 'go');
  assert.deepEqual(out.reasons, ['funder_is_mint']);
  assert.equal(out.funder.kind, 'mint');
  assert.equal(out.funder.address, null);
  assert.equal(out.cluster, null);
});

test('a very busy funder (10,000+ transactions): caution funder_very_busy, still counted; never a clean go', async () => {
  const hot = '0x00000000000000000000000000000000000000ee';
  const { cluster, chain } = setup({ addFunders: { [hot]: { code: '0x', nonce: 20000 } } });
  const users = ['0x0000000000000000000000000000000000000d01', '0x0000000000000000000000000000000000000d02', '0x0000000000000000000000000000000000000d03'];
  for (const [i, w] of users.entries()) chain.wallets[w] = { block: 36_100_000 + i, funder: hot, amount: 200_000 };
  let out;
  for (const w of users) out = await cluster.lookup(w);
  assert.equal(out.verdict, 'caution');
  assert.deepEqual(out.reasons, ['funder_very_busy', 'funder_shared']);
  assert.equal(out.funder.kind, 'eoa');
  assert.equal(out.funder.sent_txs, 20000);
  assert.equal(out.cluster.same_funder_asked, 3);
});

test('a zero-value spam transfer before the funding in the same block is skipped', async () => {
  const { cluster, chain } = setup();
  const w = '0x0000000000000000000000000000000000000e01';
  chain.wallets[w] = { block: 37_000_000, funder: FACTORY, amount: 3_000_000, spamFirst: true };
  const out = await cluster.lookup(w);
  assert.equal(out.funder.address, FACTORY);
  assert.equal(out.funder.funding.amount, '3');
});

test('no readable transfer in the block: funding_unknown with its own note, not "holds no USDC"', async () => {
  const { cluster, chain } = setup();
  const w = '0x0000000000000000000000000000000000000f01';
  chain.wallets[w] = { block: 37_100_000, funder: FACTORY, amount: 1_000_000, noLog: true };
  const out = await cluster.lookup(w);
  assert.deepEqual(out.reasons, ['funding_unknown']);
  assert.doesNotMatch(out.note, /holds no USDC/);
});

test('two calls about one wallet at once search the chain once', async () => {
  const { cluster, chain } = setup();
  const [a, b] = await Promise.all([cluster.lookup(W[0]), cluster.lookup(W[0])]);
  assert.equal(a.funder.address, b.funder.address);
  assert.equal(chain.calls.filter((m) => m === 'eth_blockNumber').length, 1);
});

test('a wallet without USDC now: funding_unknown, go, no bisection', async () => {
  const { cluster, chain } = setup();
  const out = await cluster.lookup('0x00000000000000000000000000000000000000aa');
  assert.equal(out.verdict, 'go');
  assert.deepEqual(out.reasons, ['funding_unknown']);
  assert.equal(chain.calls.filter((m) => m === 'eth_call').length, 1);
});

test('answers are cached: a second lookup of a wallet makes no chain calls', async () => {
  const { cluster, chain } = setup();
  await cluster.lookup(W[0]);
  const n = chain.calls.length;
  assert.ok(n < 40, `bisection stays small (${n} calls)`);
  await cluster.lookup(W[0]);
  assert.equal(chain.calls.length, n);
});

test('chain down: a 503 error with code chain_unavailable (the route then charges nothing)', async () => {
  const { cluster } = setup({ down: true });
  await assert.rejects(cluster.lookup(W[0]), (err) => err.statusCode === 503 && err.code === 'chain_unavailable');
});

// A chain that counts how many lookups are inside it at once (any method) and can be slowed, made to fail or stalled.
// Each RPC call honours its abort signal, as fetch does.
function meteredChain({ delayMs = 5, failWallets = new Set(), stall = false } = {}) {
  const base = setup().chain;
  let calls = 0;
  let open = 0; // calls of any method not finished yet
  const live = new Map(); // wallet -> open calls
  let peak = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    open++;
    const { method, params } = JSON.parse(init.body);
    const who = method === 'eth_call' ? `0x${params[0].data.slice(-40)}` : null;
    if (who) {
      live.set(who, (live.get(who) || 0) + 1);
      peak = Math.max(peak, live.size);
    }
    try {
      await new Promise((resolve, reject) => {
        const t = stall ? null : setTimeout(resolve, delayMs);
        init.signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
      });
      if (who && failWallets.has(who)) return { ok: false, status: 500, body: null, json: async () => ({}) };
      return await base.fetchImpl(url, init);
    } finally {
      open--;
      if (who) {
        const n = live.get(who) - 1;
        if (n) live.set(who, n); else live.delete(who);
      }
    }
  };
  return { fetchImpl, peak: () => peak, calls: () => calls, open: () => open };
}

const wallet = (i) => `0x${(0xa000 + i).toString(16).padStart(40, '0')}`;

test('limiter: never more than MAX_RUNNING wallets searched at once; a failed search frees its slot at once', async () => {
  const { MAX_RUNNING } = require('../lib/payer-cluster');
  const fails = new Set([wallet(0), wallet(2), wallet(4), wallet(6)]);
  const chain = meteredChain({ failWallets: fails });
  // A 500 is now tried on the other nodes first (short cooldowns here), then the search fails.
  const cluster = createPayerCluster({ fetchImpl: chain.fetchImpl, now: () => NOW, timeoutMs: 1000, queueWaitMs: 2000, retryMs: 5 });
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => cluster.lookup(wallet(i))));
  assert.ok(chain.peak() <= MAX_RUNNING, `peak ${chain.peak()}`);
  assert.equal(chain.peak(), MAX_RUNNING);
  for (const [i, r] of results.entries()) {
    if (fails.has(wallet(i))) assert.match(r.reason.message, /answered 500/, `wallet ${i}`);
    else assert.equal(r.status, 'fulfilled', `wallet ${i}: ${r.reason && r.reason.message}`);
  }
  // No slot leaked: a fresh lookup on the same instance starts at once (no queue wait), and a failed wallet is not cached.
  fails.delete(wallet(0));
  const started = Date.now();
  const again = await cluster.lookup(wallet(0));
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(again.reasons, ['funding_unknown']);
});

test('limiter: a lookup that starts in the same tick a slot frees cannot push the count past the cap', async () => {
  const { MAX_RUNNING } = require('../lib/payer-cluster');
  const chain = meteredChain({ delayMs: 2 });
  const cluster = createPayerCluster({ fetchImpl: chain.fetchImpl, now: () => NOW, timeoutMs: 1000, queueWaitMs: 2000 });
  const first = Array.from({ length: MAX_RUNNING + 2 }, (_, i) => cluster.lookup(wallet(20 + i)));
  // Each time one finishes, start another in the same tick.
  const extra = first.map((p, i) => p.then(() => cluster.lookup(wallet(40 + i))));
  await Promise.all([...first, ...extra]);
  assert.ok(chain.peak() <= MAX_RUNNING, `peak ${chain.peak()}`);
});

test('limiter: a full queue answers 503 busy after the wait limit instead of hanging', async () => {
  const chain = meteredChain({ stall: true });
  const cluster = createPayerCluster({ fetchImpl: chain.fetchImpl, now: () => NOW, queueWaitMs: 30, deadlineMs: 300, timeoutMs: 300 });
  const held = [1, 2, 3, 4].map((i) => cluster.lookup(wallet(60 + i)).catch((e) => e));
  await assert.rejects(cluster.lookup(W[0]), (err) => err.statusCode === 503 && err.code === 'busy');
  await Promise.all(held);
});

test('deadline: the caller gets a 503 and the search is stopped: no more chain calls, slot handed on', async () => {
  const chain = meteredChain({ stall: true });
  const cluster = createPayerCluster({ fetchImpl: chain.fetchImpl, now: () => NOW, deadlineMs: 40, timeoutMs: 5000 });
  await assert.rejects(cluster.lookup(W[0]), (err) => err.statusCode === 503 && /too slow/.test(err.message));
  await new Promise((r) => setTimeout(r, 20));
  const after = chain.calls();
  assert.equal(chain.open(), 0, 'no call still open');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(chain.calls(), after, 'no calls after the deadline');
});

test('a response body that never ends times out', async () => {
  const hangingBody = async (_u, init) => ({ ok: true, status: 200, json: () => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))) });
  const slowBody = createPayerCluster({ fetchImpl: hangingBody, now: () => NOW, timeoutMs: 30 });
  await assert.rejects(slowBody.lookup(W[0]), (err) => err.statusCode === 503 && /timeout/.test(err.message));
});

// ---- the node pool (BASE_RPC_URL list, cooldowns, pacing) ----
test('node list: PAYER_CLUSTER_RPC_URLS-style pool, else BASE_RPC_URL first with the public nodes behind it', () => {
  const { rpcUrlsFrom, nodeListFrom, DEFAULT_BASE_RPCS } = require('../lib/payer-cluster');
  assert.deepEqual(rpcUrlsFrom(' https://a.example , https://b.example,https://a.example, ftp://x, '), ['https://a.example', 'https://b.example']);
  assert.deepEqual(rpcUrlsFrom('https://user:secret@a.example/v2/k'), [], 'no credentials in a URL');
  assert.deepEqual(rpcUrlsFrom('https://a b.example/v2/k'), [], 'not a URL');
  assert.deepEqual(nodeListFrom({ rpcUrls: 'https://p.example,https://q.example', rpcUrl: 'https://one.example' }), ['https://p.example', 'https://q.example']);
  assert.deepEqual(nodeListFrom({ rpcUrl: 'https://one.example' }), ['https://one.example', ...DEFAULT_BASE_RPCS]);
  assert.deepEqual(nodeListFrom({ rpcUrl: 'https://mainnet.base.org' }), DEFAULT_BASE_RPCS, 'no duplicate');
  assert.deepEqual(nodeListFrom({}), DEFAULT_BASE_RPCS);
  assert.ok(DEFAULT_BASE_RPCS.length >= 2);
});

function poolChain(behaviour) {
  // behaviour(url, method, n) -> 'ok' | a status number | { error: {...} }; n counts calls to that url
  const base = setup().chain;
  const hits = new Map();
  const fetchImpl = async (url, init) => {
    const { method } = JSON.parse(init.body);
    const n = (hits.get(url) || 0) + 1;
    hits.set(url, n);
    const b = behaviour(url, method, n);
    if (b === 'ok') return base.fetchImpl(url, init);
    if (typeof b === 'number') return { ok: false, status: b, body: null, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, ...b }) };
  };
  return { fetchImpl, hits };
}

test('pool: a rate-limited node rests and the lookup goes on through the others', async () => {
  const chain = poolChain((url) => (url === 'https://a.example' ? 429 : 'ok'));
  const cluster = createPayerCluster({ rpcUrls: 'https://a.example,https://b.example', fetchImpl: chain.fetchImpl, now: () => NOW, retryMs: 60000 });
  const out = await cluster.lookup(W[0]);
  assert.equal(out.verdict, 'caution');
  assert.equal(chain.hits.get('https://a.example'), 1, 'the 429 node was asked once, then rested');
  assert.ok(chain.hits.get('https://b.example') > 10);
});

test('pool: "request limit reached" and "pruned" in a JSON-RPC error move on; a revert does not', async () => {
  const limited = poolChain((url) => (url === 'https://a.example' ? { error: { code: -32011, message: 'request limit reached' } } : 'ok'));
  const c1 = createPayerCluster({ rpcUrls: 'https://a.example,https://b.example', fetchImpl: limited.fetchImpl, now: () => NOW, retryMs: 60000 });
  assert.equal((await c1.lookup(W[0])).verdict, 'caution');
  assert.equal(limited.hits.get('https://a.example'), 1);

  const pruned = poolChain((url, method) => (url === 'https://a.example' && method === 'eth_call' ? { error: { code: -32603, message: 'state at block #5000001 is pruned' } } : 'ok'));
  const c2 = createPayerCluster({ rpcUrls: 'https://a.example,https://b.example', fetchImpl: pruned.fetchImpl, now: () => NOW, retryMs: 1 });
  assert.equal((await c2.lookup(W[0])).verdict, 'caution');
  assert.ok(pruned.hits.get('https://a.example') <= 2, 'a pruned node rests long, even with a short retry');

  const revert = poolChain(() => ({ error: { code: 3, message: 'execution reverted' } }));
  const c3 = createPayerCluster({ rpcUrls: 'https://a.example,https://b.example', fetchImpl: revert.fetchImpl, now: () => NOW });
  await assert.rejects(c3.lookup(W[0]), /execution reverted/);
  const total = [...revert.hits.values()].reduce((a, b) => a + b, 0);
  assert.equal(total, 1, 'a wrong call is not retried on other nodes');
});

test('pool: every node down gives the 503 error after a bounded number of tries', async () => {
  const chain = poolChain(() => 503);
  const cluster = createPayerCluster({ rpcUrls: 'https://a.example,https://b.example', fetchImpl: chain.fetchImpl, now: () => NOW, retryMs: 1 });
  await assert.rejects(cluster.lookup(W[0]), (err) => err.statusCode === 503 && /answered 503/.test(err.message));
  const total = [...chain.hits.values()].reduce((a, b) => a + b, 0);
  assert.ok(total <= 4, `bounded tries (${total})`);
});

// The times at which one node is called, on a clock of the test's own that moves `step` ms at a time: real timers run late
// on a busy machine, and here a large step is such a late timer.
async function callTimes(t, step, wallets) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const times = [];
  const base = setup().chain;
  const fetchImpl = async (url, init) => { times.push(Date.now()); return base.fetchImpl(url, init); };
  const cluster = createPayerCluster({ rpcUrls: 'https://a.example', fetchImpl, now: () => NOW, minGapMs: 15, timeoutMs: 60_000, queueWaitMs: 60_000, deadlineMs: 60_000 });
  let busy = true;
  const all = Promise.all(wallets.map((w) => cluster.lookup(w))).finally(() => { busy = false; });
  for (let i = 0; busy && i < 20_000; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(step); }
  await all;
  return times;
}

test('pool: calls to one node are spaced minGapMs apart, also when timers run late', async (t) => {
  for (const step of [1, 7, 40]) {
    const times = await callTimes(t, step, [W[0], W[1], W[2]]);
    const gaps = times.slice(1).map((at, i) => at - times[i]);
    assert.ok(gaps.length >= 10, `${gaps.length} gaps`);
    assert.ok(Math.min(...gaps) >= 15, `steps of ${step} ms: min gap ${Math.min(...gaps)} ms`);
    if (step === 1) assert.ok(gaps.filter((g) => g <= 17).length >= 5, `and no longer than needed: ${gaps}`);
    t.mock.timers.reset();
  }
});

test('pool: a clock that is set back holds no call up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const cluster = createPayerCluster({ rpcUrls: 'https://a.example', fetchImpl: setup().chain.fetchImpl, now: () => NOW, minGapMs: 15, deadlineMs: 60_000, queueWaitMs: 60_000, timeoutMs: 60_000 });
  const ends = async (w) => {
    let done = null;
    cluster.lookup(w).then(() => { done = 'answer'; }, (err) => { done = err.message; });
    for (let i = 0; !done && i < 3_000; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(1); }
    return done;
  };
  assert.equal(await ends(W[0]), 'answer');
  t.mock.timers.setTime(NOW - 40 * 86_400_000);
  assert.equal(await ends(W[1]), 'answer');
});

test('pool: a dead node (404, 401, an unknown error) rests instead of failing every lookup', async () => {
  for (const dead of [404, 401, 400, { error: { code: -32000, message: 'Unable to perform request' } }]) {
    const chain = poolChain((url) => (url === 'https://dead.example' ? dead : 'ok'));
    const cluster = createPayerCluster({ rpcUrls: 'https://dead.example,https://b.example', fetchImpl: chain.fetchImpl, now: () => NOW, retryMs: 60000 });
    assert.equal((await cluster.lookup(W[0])).verdict, 'caution', `dead node answering ${JSON.stringify(dead)}`);
    assert.equal(chain.hits.get('https://dead.example'), 1);
  }
});

test('pool: eth_getLogs never goes to mainnet.base.org when another node can take it', async () => {
  const logsAt = [];
  const base = setup().chain;
  const fetchImpl = async (url, init) => {
    if (JSON.parse(init.body).method === 'eth_getLogs') logsAt.push(url);
    return base.fetchImpl(url, init);
  };
  for (let i = 0; i < 3; i++) {
    const cluster = createPayerCluster({ rpcUrls: 'https://mainnet.base.org,https://b.example', fetchImpl, now: () => NOW });
    await cluster.lookup(W[i]);
  }
  assert.ok(logsAt.length >= 3);
  assert.ok(logsAt.every((u) => u === 'https://b.example'), logsAt.join(' '));
});

test('pool: a network error never puts the node URL (or its key) in the message', async () => {
  const fetchImpl = async (url) => { throw new TypeError(`Failed to parse URL from ${url}`); };
  const cluster = createPayerCluster({ rpcUrls: 'https://a.example/v2/SECRETKEY', fetchImpl, now: () => NOW, retryMs: 1 });
  await assert.rejects(cluster.lookup(W[0]), (err) => err.statusCode === 503 && !/SECRET/.test(err.message) && /network error/.test(err.message));
});

test('pool: sharedNodes gives two instances one cooldown per node', async () => {
  const chain = poolChain((url) => (url === 'https://shared-a.example' ? 429 : 'ok'));
  const opts = { rpcUrls: 'https://shared-a.example,https://shared-b.example', fetchImpl: chain.fetchImpl, now: () => NOW, retryMs: 60000, sharedNodes: true };
  await createPayerCluster(opts).lookup(W[0]);
  await createPayerCluster(opts).lookup(W[1]);
  assert.equal(chain.hits.get('https://shared-a.example'), 1, 'the second instance knew the node was resting');
});

test('pool: a stop during a cooldown wait ends the call at once', async () => {
  const chain = poolChain(() => 429);
  const cluster = createPayerCluster({ rpcUrls: 'https://a.example', fetchImpl: chain.fetchImpl, now: () => NOW, retryMs: 60000 });
  const stop = new AbortController();
  const started = Date.now();
  const p = cluster.rpc('eth_blockNumber', [], stop.signal);
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(p, /stopped/);
  assert.ok(Date.now() - started < 1000);
});

test('pool: a call waits for a resting node and then asks it, however many short waits that takes', async () => {
  // One node, 429 once then fine; the rest (400 ms) is waited out in 20 ms steps here: far more steps than tries.
  const chain = poolChain((url, method, n) => (n === 1 ? 429 : 'ok'));
  const cluster = createPayerCluster({ rpcUrls: 'https://wait.example', fetchImpl: chain.fetchImpl, now: () => NOW, retryMs: 400, restStepMs: 20 });
  const out = await cluster.rpc('eth_blockNumber', []);
  assert.ok(out);
  assert.equal(chain.hits.get('https://wait.example'), 2);
});

test('pool: a node resting longer than the wait budget fails fast with the last error, without spinning', async () => {
  const chain = poolChain(() => 429);
  const cluster = createPayerCluster({ rpcUrls: 'https://long.example', fetchImpl: chain.fetchImpl, now: () => NOW, retryMs: 60000, restWaitMs: 1000 });
  const started = Date.now();
  await assert.rejects(cluster.rpc('eth_blockNumber', []), /answered 429/);
  assert.ok(Date.now() - started < 500);
  assert.equal(chain.hits.get('https://long.example'), 1);
});

test('node list: a trailing slash is the same node', () => {
  const { rpcUrlsFrom, nodeListFrom, DEFAULT_BASE_RPCS } = require('../lib/payer-cluster');
  assert.deepEqual(rpcUrlsFrom('https://a.example/,https://a.example'), ['https://a.example']);
  assert.deepEqual(nodeListFrom({ rpcUrl: 'https://mainnet.base.org/' }), DEFAULT_BASE_RPCS);
  assert.deepEqual(rpcUrlsFrom('https://k.example/v2/KEY/'), ['https://k.example/v2/KEY/'], 'a path keeps its slash');
});
