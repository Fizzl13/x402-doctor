'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWalletEvents } = require('../lib/wallet-events');

// A node whose eth_getLogs serves at most `max` blocks per call, with setting events at the given blocks.
function node({ events, max = 10, wallets = {} }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push(method);
    if (method === 'eth_getLogs') {
      const from = parseInt(params[0].fromBlock, 16), to = parseInt(params[0].toBlock, 16);
      if (to - from + 1 > max) return { json: async () => ({ error: { message: 'range too large' } }) };
      const logs = events.filter((b) => b >= from && b <= to).map((b) => ({ blockNumber: `0x${b.toString(16)}`, logIndex: '0x0', data: `0xset${b}` }));
      return { json: async () => ({ result: logs }) };
    }
    if (method === 'eth_call') {
      const b = parseInt(params[1], 16);
      const at = Object.keys(wallets).map(Number).filter((k) => k <= b).sort((x, y) => y - x)[0];
      return { json: async () => ({ result: `0x${'0'.repeat(24)}${(at === undefined ? '0'.repeat(40) : wallets[at].slice(2))}` }) };
    }
    throw new Error(method);
  };
  return { fetchImpl, calls };
}
const ID = { network: 'eip155:8453', chainId: 8453, registry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', agentId: '7', block: 100 };

test('wallet events: reads the log in chunks from walletSetAt, and keeps what it read', async () => {
  const n = node({ events: [40, 75] });
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: {}, fetchImpl: n.fetchImpl, chunk: 10, budget: 20 });
  assert.deepEqual(await walletEvent(ID, 40), { block: 75, data: '0xset75' }, 'the latest setting from 40 on is the one in 75');
  const before = n.calls.length;
  assert.deepEqual(await walletEvent({ ...ID, block: 105 }, 75), { block: 75, data: '0xset75' });
  assert.equal(n.calls.length - before, 1, 'only the 5 new blocks are read');
  assert.equal(await walletEvent({ ...ID, block: 105 }, 80), null, 'nothing set from 80 on: the setting is earlier');
});

test('wallet events: a long history is read in the background; the check is not-read until then', async () => {
  const n = node({ events: [5] });
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: {}, fetchImpl: n.fetchImpl, chunk: 10, budget: 3, log: { warn() {} } });
  await assert.rejects(walletEvent(ID, 1), /still reading/);
  for (let i = 0; i < 50 && n.calls.length < 10; i++) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await walletEvent(ID, 1), { block: 5, data: '0xset5' });
});

test('wallet events: walletSetAt finds the block the current wallet was set, also after a rotation away and back', async () => {
  const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20);
  const n = node({ events: [20, 50, 80], wallets: { 20: A, 50: B, 80: A } });
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: {}, fetchImpl: n.fetchImpl, chunk: 10, budget: 20 });
  // A binary search alone could stop at 20; the log from there on shows the later setting in 80.
  assert.equal(await walletEvent.walletSetAt({ ...ID, agentWallet: A }), 80);
});

test('wallet events: a seed saves reading the old history again', async () => {
  const n = node({ events: [] });
  const key = `eip155:8453:${ID.registry.toLowerCase()}:7`;
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: {}, fetchImpl: n.fetchImpl, chunk: 10, budget: 2, seed: { [key]: { from: 1, to: 95, latest: { block: 30, data: '0xset30' } } } });
  assert.deepEqual(await walletEvent(ID, 30), { block: 30, data: '0xset30' });
  assert.equal(n.calls.length, 1, 'only blocks 96 to 100');
});

test('wallet events: public nodes in order, each at its own range; a node that fails hands over to the next', async () => {
  const { PUBLIC_LOGS_RPC } = require('../lib/wallet-events');
  assert.deepEqual(PUBLIC_LOGS_RPC['eip155:8453'].map((n) => n.chunk), [49_999, 1_000], 'publicnode first (50,000-block limit), Tenderly after');
  const seen = [];
  const fetchImpl = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    const from = parseInt(params[0].fromBlock, 16), to = parseInt(params[0].toBlock, 16);
    seen.push([url, to - from + 1]);
    if (url === 'https://busy') return { json: async () => ({ error: { message: 'rate limit exceeded' } }) };
    const logs = from <= 40 && 40 <= to ? [{ blockNumber: '0x28', logIndex: '0x0', data: '0xset40' }] : [];
    return { json: async () => ({ result: logs }) };
  };
  const nodes = { 'eip155:8453': [{ url: 'https://busy', chunk: 50 }, { url: 'https://wide', chunk: 50 }] };
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: nodes, fetchImpl, budget: 20, log: { warn() {} } });
  const t0 = Date.now();
  assert.deepEqual(await walletEvent(ID, 1), { block: 40, data: '0xset40' });
  assert.ok(seen.some(([u]) => u === 'https://busy'), 'tried the first node');
  assert.deepEqual(seen.filter(([u]) => u === 'https://wide').map(([, n]) => n), [50, 50], 'blocks 1-100 from the second node, 50 a call');
  assert.ok(Date.now() - t0 < 10_000);
});

test('wallet events: a 9-million-block catch-up on the first public node is ~180 calls, not ~9,000', async () => {
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    const { params } = JSON.parse(init.body);
    const from = parseInt(params[0].fromBlock, 16), to = parseInt(params[0].toBlock, 16);
    calls++;
    if (to - from + 1 > 49_999) return { json: async () => ({ error: { message: 'exceed maximum block range: 50000' } }) };
    return { json: async () => ({ result: [] }) };
  };
  const key = `eip155:8453:${ID.registry.toLowerCase()}:7`;
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', fetchImpl, budget: 400, log: { warn() {} }, seed: { [key]: { from: 52_163_222, to: 62_961_759, latest: { block: 52_163_222, data: '0xseed' } } } });
  assert.deepEqual(await walletEvent({ ...ID, block: 72_035_169 }, 52_163_222), { block: 52_163_222, data: '0xseed' }, 'nothing set after the seed: the seeded event stays the latest');
  assert.ok(calls <= 182, `${calls} calls`);
});

test('payee reads: the network node first, then the public nodes; one failing node hands over to the next', async () => {
  const { payeeRpcUrls, onFirstNode } = require('../lib/diagnose');
  const urls = payeeRpcUrls('eip155:8453', { 'eip155:8453': 'https://own' });
  assert.deepEqual(urls, ['https://own', 'https://base-rpc.publicnode.com', 'https://base.gateway.tenderly.co']);
  assert.deepEqual(payeeRpcUrls('eip155:8453', { 'eip155:8453': 'https://base-rpc.publicnode.com' }), ['https://base-rpc.publicnode.com', 'https://base.gateway.tenderly.co'], 'no node twice');
  const tried = [];
  const got = await onFirstNode(urls, async (u) => { tried.push(u); if (u === 'https://own') throw new Error('request limit reached'); return `ok from ${u}`; });
  assert.equal(got, 'ok from https://base-rpc.publicnode.com');
  assert.deepEqual(tried, ['https://own', 'https://base-rpc.publicnode.com']);
  await assert.rejects(onFirstNode(['a', 'b'], async (u) => { throw new Error(`down ${u}`); }), /down b/, 'the last error when none answers');
});

test('wallet events: only a few long reads at a time, and a bounded number of agents kept (the seed always)', async () => {
  const n = node({ events: [5] });
  const seedKey = `eip155:8453:${ID.registry.toLowerCase()}:1`;
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: {}, fetchImpl: n.fetchImpl, chunk: 10, budget: 3, maxRunning: 2, maxKeys: 2, log: { warn() {} }, seed: { [seedKey]: { from: 1, to: 100, latest: { block: 5, data: '0xset5' } } } });
  await assert.rejects(walletEvent({ ...ID, agentId: '11' }, 1), /still reading/);
  await assert.rejects(walletEvent({ ...ID, agentId: '12' }, 1), /still reading/);
  await assert.rejects(walletEvent({ ...ID, agentId: '13' }, 1), /^Error: busy:/, 'a third long read waits');
  await assert.rejects(walletEvent({ ...ID, agentId: '11' }, 1), /still reading/, 'an agent already being read is not busy');
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 30));
  await assert.rejects(walletEvent({ ...ID, agentId: '13' }, 1), /still reading/, 'room again once the reads are done');
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 30));
  // Kept: the seed, plus at most maxKeys - 1 others (the most recent); the seed answers without a node call.
  const before = n.calls.length;
  assert.deepEqual(await walletEvent({ ...ID, agentId: '1' }, 1), { block: 5, data: '0xset5' });
  assert.equal(n.calls.length, before);
  assert.deepEqual(await walletEvent({ ...ID, agentId: '13' }, 1), { block: 5, data: '0xset5' }, 'the latest read is kept');
  assert.equal(n.calls.length, before);
  await assert.rejects(walletEvent({ ...ID, agentId: '11' }, 1), /still reading/, 'the oldest read was dropped');
});

test('wallet events: an agent being read is never dropped (no false "already read" range); the seed is never busy; leading zeros are one agent', async () => {
  // Events at 20, 30 and 60; agent 7 known for [50, 100] (latest 60). Asked again from 20 while two other agents are
  // read: 7 must not be dropped mid-read, or [50, 100] would count as read without being read and 30 would be the answer.
  const n = node({ events: [20, 30, 60] });
  const walletEvent = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: {}, fetchImpl: n.fetchImpl, chunk: 10, budget: 20, maxKeys: 2, log: { warn() {} } });
  assert.deepEqual(await walletEvent(ID, 50), { block: 60, data: '0xset60' });
  const again = walletEvent({ ...ID, block: 120 }, 20);
  await Promise.all([walletEvent({ ...ID, agentId: '8', block: 120 }, 100), walletEvent({ ...ID, agentId: '9', block: 120 }, 100)]);
  assert.deepEqual(await again, { block: 60, data: '0xset60' });
  assert.deepEqual(await walletEvent({ ...ID, agentId: '0007', block: 120 }, 20), { block: 60, data: '0xset60' }, '0007 is agent 7');

  const seedKey = `eip155:8453:${ID.registry.toLowerCase()}:1`;
  const m = node({ events: [5] });
  const busy = createWalletEvents({ rpcUrlFor: () => 'x', publicNodes: {}, fetchImpl: m.fetchImpl, chunk: 10, budget: 3, maxRunning: 1, log: { warn() {} }, seed: { [seedKey]: { from: 90, to: 95, latest: null } } });
  await assert.rejects(busy({ ...ID, agentId: '11' }, 1), /still reading/);
  await assert.rejects(busy({ ...ID, agentId: '12' }, 1), /^Error: busy:/);
  await assert.rejects(busy({ ...ID, agentId: '1' }, 1), /still reading/, 'our own agent is read even when the others are busy');
  const ethCalls = () => m.calls.filter((c) => c === 'eth_call').length; // the binary search (the reads above use getLogs)
  const calls = ethCalls();
  await assert.rejects(busy.walletSetAt({ ...ID, agentId: '13', agentWallet: '0x' + 'aa'.repeat(20) }), /^Error: busy:/);
  assert.equal(ethCalls(), calls, 'a busy walletSetAt makes no binary search');
});
