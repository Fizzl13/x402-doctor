// Payer cluster check (lib/payer-cluster.js) against a simulated Base chain: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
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
  assert.deepEqual(out.reasons, ['funder_very_busy']);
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

// A chain whose calls can be held open, to test the lookup limiter.
function slowChain({ hold, fail }) {
  const base = setup().chain;
  let active = 0;
  let peak = 0;
  const fetchImpl = async (url, init) => {
    const { method } = JSON.parse(init.body);
    if (method === 'eth_blockNumber') {
      active++;
      peak = Math.max(peak, active);
      try {
        await hold();
        if (fail()) throw new Error('boom');
        return await base.fetchImpl(url, init);
      } finally {
        active--;
      }
    }
    return base.fetchImpl(url, init);
  };
  return { fetchImpl, peak: () => peak };
}

test('at most MAX_RUNNING lookups search at once; failures release their slot', async () => {
  const { MAX_RUNNING } = require('../lib/payer-cluster');
  let n = 0;
  const chain = slowChain({ hold: () => new Promise((r) => setTimeout(r, 20)), fail: () => (n++ % 2 === 0) });
  const cluster = createPayerCluster({ fetchImpl: chain.fetchImpl, now: () => NOW });
  const wallets = Array.from({ length: 10 }, (_, i) => `0x${(0xa000 + i).toString(16).padStart(40, '0')}`);
  const results = await Promise.allSettled(wallets.map((w) => cluster.lookup(w)));
  assert.equal(chain.peak(), MAX_RUNNING);
  assert.ok(results.some((r) => r.status === 'rejected' && r.reason.statusCode === 503));
  assert.ok(results.some((r) => r.status === 'fulfilled'));
  // A failed search is not cached: the same wallet is searched again and can succeed.
  const again = await createPayerCluster({ fetchImpl: setup().chain.fetchImpl, now: () => NOW }).lookup(W[0]);
  assert.equal(again.funder.address, FACTORY);
});

test('a full queue answers 503 after the wait limit instead of hanging', async () => {
  const never = new Promise(() => {});
  const chain = slowChain({ hold: () => never, fail: () => false });
  const cluster = createPayerCluster({ fetchImpl: chain.fetchImpl, now: () => NOW, queueWaitMs: 30, deadlineMs: 5000, timeoutMs: 5000 });
  for (const i of [1, 2, 3, 4]) cluster.lookup(`0x${(0xb000 + i).toString(16).padStart(40, '0')}`).catch(() => null);
  await assert.rejects(cluster.lookup(W[0]), (err) => err.statusCode === 503 && /busy/.test(err.message));
});

test('one lookup has an overall deadline (503), and a response body that never ends times out', async () => {
  const never = new Promise(() => {});
  const stuck = createPayerCluster({ fetchImpl: slowChain({ hold: () => never, fail: () => false }).fetchImpl, now: () => NOW, deadlineMs: 30 });
  await assert.rejects(stuck.lookup(W[0]), (err) => err.statusCode === 503 && /too slow/.test(err.message));
  const hangingBody = async (_u, init) => ({ ok: true, status: 200, json: () => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))) });
  const slowBody = createPayerCluster({ fetchImpl: hangingBody, now: () => NOW, timeoutMs: 30 });
  await assert.rejects(slowBody.lookup(W[0]), (err) => err.statusCode === 503 && /timeout/.test(err.message));
});
