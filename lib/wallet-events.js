'use strict';

// ERC-8478 rule wallet-set-at needs the latest ERC-8004 MetadataSet event for an agent's "agentWallet" key at or before
// block B. Free public nodes serve eth_getLogs only over short block ranges (Tenderly's public Base gateway: 1,000
// blocks), so the log is read in chunks from the delegation's walletSetAt up to B, and what was read is kept per
// agent: later checks read only the new blocks. A node that serves any range (PAYEE_LOGS_RPC_URL, e.g. a paid plan)
// is asked in one call instead. A read that would take longer than `budget` chunks goes on in the background, and the
// check answers not-read (wallet-event) until it is done.
//
// Public nodes per network, first choice first, each with the widest range it serves. publicnode serves 50,000
// blocks a call (49,999 to stay inside it); Tenderly's gateway 1,000 and it rate-limits hard: on 18 Dec 2026 a
// restart left 9 million blocks to catch up (the seed was from 27 Nov), ~9,000 Tenderly calls that answered "rate
// limit exceeded", so payee-identity read not-read on our own services for hours after each deploy. A node that
// fails is skipped for the rest of that read and the next one is tried.

const { METADATA_SET_TOPIC, AGENT_WALLET_KEY_TOPIC } = require('./payee');

const PUBLIC_LOGS_RPC = {
  'eip155:8453': [
    { url: 'https://base-rpc.publicnode.com', chunk: 49_999 },
    { url: 'https://base.gateway.tenderly.co', chunk: 1_000 },
  ],
};

// `seed`: what was already read, { "<network>:<registry lower case>:<agentId>": { from, to, latest } }, so a restart
// doesn't read months of history again (lib/agent-wallet-events.json, our own agents).
// Bounds, because anyone can ask for any agent id (GET /api/v1/agent-wallet-set-at, or a 402 with a delegation):
// `maxRunning` background reads at a time (each can be hundreds of node calls; more wait for a later ask) and
// `maxKeys` agents kept in memory (the oldest read go first; the seed's are always kept).
function createWalletEvents({ rpcUrlFor, logsRpcUrl = process.env.PAYEE_LOGS_RPC_URL || null, publicNodes = PUBLIC_LOGS_RPC, chunk = 1000, budget = 40, maxRunning = 3, maxKeys = 5000, fetchImpl = fetch, log = console, seed = {} } = {}) {
  const cache = new Map(Object.entries(seed)); // key -> { from, to, latest: { block, data } | null }
  const seeded = new Set(Object.keys(seed));
  const running = new Map(); // key -> promise of a background read
  const reading = new Map(); // key -> reads in flight (foreground or background): never dropped while read
  const keyOf = (identity) => `${identity.network}:${identity.registry.toLowerCase()}:${BigInt(identity.agentId).toString()}`;
  const remember = (key, value) => {
    cache.delete(key); // to the end: the most recently read
    cache.set(key, value);
    if (cache.size <= maxKeys) return;
    for (const k of cache.keys()) {
      if (cache.size <= maxKeys) break;
      if (!seeded.has(k) && k !== key && !reading.has(k)) cache.delete(k);
    }
  };
  const track = async (key, fn) => {
    reading.set(key, (reading.get(key) || 0) + 1);
    try { return await fn(); } finally { const n = reading.get(key) - 1; if (n > 0) reading.set(key, n); else reading.delete(key); }
  };
  let id = 0;
  async function call(url, method, params) {
    let last;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(15000) });
        const body = await res.json();
        if (!body.error) return body.result;
        last = new Error(body.error.message || 'rpc error');
      } catch (err) {
        last = err;
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    throw last;
  }
  const filter = (identity, from, to) => [{
    address: identity.registry,
    topics: [METADATA_SET_TOPIC, `0x${BigInt(identity.agentId).toString(16).padStart(64, '0')}`, AGENT_WALLET_KEY_TOPIC],
    fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`,
  }];
  const lastOf = (logs) => {
    const list = (logs || []).filter((l) => !l.removed).sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16));
    const l = list[list.length - 1];
    return l ? { block: parseInt(l.blockNumber, 16), data: l.data } : null;
  };

  // Reads [from, to] in chunks; returns the latest event in it, or null.
  // The nodes to read a network's logs from: the public ones above, else the network's own node at `chunk`.
  const nodesFor = (network) => {
    const pub = publicNodes[network];
    if (pub && pub.length) return pub;
    const url = rpcUrlFor(network);
    return url ? [{ url, chunk }] : [];
  };
  // Runs fn(node) on the first node that answers; throws the last error when none does.
  async function onAnyNode(network, fn) {
    const nodes = nodesFor(network);
    if (!nodes.length) throw new Error(`no node for ${network}`);
    let last;
    for (const node of nodes) {
      try { return await fn(node); } catch (err) { last = err; }
    }
    throw last;
  }
  async function scan(node, identity, from, to, maxChunks = Infinity) {
    let latest = null, at = from, n = 0;
    while (at <= to) {
      if (n >= maxChunks) return { latest, next: at };
      const end = Math.min(at + node.chunk - 1, to);
      const found = lastOf(await call(node.url, 'eth_getLogs', filter(identity, at, end)));
      if (found) latest = found;
      at = end + 1;
      n++;
    }
    return { latest, next: null };
  }

  // The latest event in [from, B], or null when there is none; throws when it can't be read (yet).
  async function walletEvent(identity, from) {
    const B = identity.block;
    if (!(from >= 0) || from > B) return null;
    if (logsRpcUrl) return lastOf(await call(logsRpcUrl, 'eth_getLogs', filter(identity, from, B)));
    const nodes = nodesFor(identity.network);
    if (!nodes.length) throw new Error(`no node for ${identity.network}`);
    const key = keyOf(identity);
    const have = cache.get(key);
    // What's still to read: before what's cached (when this delegation names an earlier block) and after it.
    const ranges = [];
    if (!have) ranges.push([from, B]);
    else {
      if (from < have.from) ranges.push([from, have.from - 1]);
      if (have.to < B) ranges.push([have.to + 1, B]);
    }
    const blocks = ranges.reduce((n, [a, b]) => n + (b - a + 1), 0);
    const merge = (results) => {
      // `ranges` were worked out from `have`: without it the read covers only part of [from, B], so it can't be kept.
      if (have && !cache.has(key)) throw new Error('the agent wallet history was dropped while it was read; ask again');
      const now = cache.get(key) || { from, to: from - 1, latest: null };
      let latest = now.latest;
      for (const r of results) if (r && (!latest || r.block > latest.block)) latest = r;
      remember(key, { from: Math.min(now.from, from), to: Math.max(now.to, B), latest });
    };
    const readAll = (node) => (async () => {
      const found = [];
      for (const [a, b] of ranges) found.push((await scan(node, identity, a, b)).latest);
      return found;
    })();
    if (blocks > nodes[0].chunk * budget) {
      if (!running.has(key)) {
        // Our own agents (the seed) always get a read; others share maxRunning.
        if (!seeded.has(key) && running.size >= maxRunning) throw new Error(`busy: ${running.size} agent wallet histories are being read; ask again in a few minutes`);
        running.set(key, (async () => {
          try {
            merge(await track(key, () => onAnyNode(identity.network, readAll)));
          } catch (err) {
            log.warn?.(`[payee] agent wallet history of ${key} not read: ${String(err?.message || err).slice(0, 120)}`);
          } finally {
            running.delete(key);
          }
        })());
      }
      throw new Error(`still reading ${blocks} blocks of the agent wallet's history`);
    }
    merge(await track(key, () => onAnyNode(identity.network, readAll)));
    const latest = cache.get(key).latest;
    return latest && latest.block >= from && latest.block <= B ? latest : null;
  }

  // The block in which the identity's current agent wallet was set (a delegation's walletSetAt): the first block
  // from which getAgentWallet returns it (a binary search over historical eth_call), then the latest setting event
  // from there on, which also catches a wallet rotated away and back. Throws while the history is still being read.
  walletEvent.walletSetAt = async function walletSetAt(identity) {
    const data = `0x00339509${BigInt(identity.agentId).toString(16).padStart(64, '0')}`;
    const walletAt = (b) => onAnyNode(identity.network, async (node) => `0x${String(await call(node.url, 'eth_call', [{ to: identity.registry, data }, `0x${b.toString(16)}`])).slice(-40)}`.toLowerCase());
    const want = String(identity.agentWallet).toLowerCase();
    const key = keyOf(identity);
    const known = cache.get(key)?.latest;
    // Busy before the binary search, so a refused ask costs no node calls.
    if (!known && !seeded.has(key) && !running.has(key) && !logsRpcUrl && running.size >= maxRunning) throw new Error(`busy: ${running.size} agent wallet histories are being read; ask again in a few minutes`);
    let lo;
    if (known && (await walletAt(known.block)) === want) lo = known.block;
    else {
      let a = 1, b = identity.block;
      while (a < b) { const mid = Math.floor((a + b) / 2); if ((await walletAt(mid)) === want) b = mid; else a = mid + 1; }
      lo = a;
    }
    const ev = await walletEvent(identity, lo);
    if (!ev) throw new Error(`no agent wallet setting event from block ${lo}`);
    return ev.block;
  };
  return walletEvent;
}

module.exports = { createWalletEvents, PUBLIC_LOGS_RPC };
