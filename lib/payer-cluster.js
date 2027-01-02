// Payer cluster check (GET /api/v1/payer-cluster): is this Base wallet one of many run by one operator?
//
// One wallet tells a seller little; the operator behind a swarm of fresh wallets shows in what the wallets share. This
// check looks at the money: who first funded the wallet with USDC, whether that funder is a contract (a bridge, onramp
// or relayer: many honest wallets share one) or an ordinary wallet (EOA), how busy that EOA is, and how many other
// wallets x402 Doctor was asked about came from the same funder. It screens the wallet and its funder against the
// OFAC SDN list (lib/sanctions.js).
//
// Only public chain data and this process's own lookups. The verdict is never no_go on a pattern alone (testers and
// directories use fresh wallets too): no_go only for a sanctioned wallet or funder.
//
// The first funding is found without an indexer: the USDC balance is read at past blocks (an archive RPC) to find the
// block where it turned positive, then that block's Transfer log names the sender. That takes ~30 RPC calls, so a
// found funding is cached (it never changes); "not found" is not cached. The balance must be positive now: a wallet that
// holds no USDC now, or whose transfer can't be read, gets "funding_unknown". Background: fizzl-brain
// research/swarm-scan-2026-12-19.md and drafts/swarm-check-design.md.

const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BASE_NETWORK = 'eip155:8453';
const NETWORK_ALIASES = new Set(['base', 'eip155:8453']);
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
// A funder EOA that has sent this many transactions and funded the wallet with less than SMALL_FUNDING_USDC looks like
// a wallet factory (the 19 Dec 2026 scan: ~500 transactions, 0.14 to 0.25 USDC per wallet).
const BUSY_FUNDER_TXS = 100;
const SMALL_FUNDING_USDC = 1;
// This many wallets asked about with the same EOA funder is a cluster.
const SHARED_FUNDER_WALLETS = 3;
const NEW_WALLET_MS = 24 * 3600 * 1000;
// An EOA with this many sent transactions may be an exchange or payout hot wallet (thousands of honest users share
// one) or a large wallet factory; the chain alone can't tell which. It gets caution funder_very_busy instead of the
// factory reasons, and is still counted.
const VERY_BUSY_TXS = 10000;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_CACHE = 5000;
const MAX_FUNDERS = 5000;
const MAX_WALLETS_PER_FUNDER = 1000;
// Lookups running at once (each is ~30 sequential RPC calls); more wait their turn, at most QUEUE_WAIT_MS. One lookup
// may take at most LOOKUP_DEADLINE_MS. Past either, the answer is a 503 (not charged).
const MAX_RUNNING = 4;
const QUEUE_WAIT_MS = 20000;
const LOOKUP_DEADLINE_MS = 60000;
// Public Base nodes that serve archive reads (eth_call at an old block) and eth_getLogs, tried in turn. One public
// node alone rate-limits the ~30 reads of a lookup (mainnet.base.org answered 429 from production on 19 Dec 2026).
// PAYER_CLUSTER_RPC_URLS (comma-separated) replaces the list; BASE_RPC_URL (one URL, shared with the rest of
// x402 Doctor) is tried first, with this list behind it.
const DEFAULT_BASE_RPCS = ['https://mainnet.base.org', 'https://base-mainnet.public.blastapi.io', 'https://base.drpc.org'];
const NO_LOGS_HOSTS = new Set(['mainnet.base.org']); // refuses eth_getLogs ("request limit reached", -32011)
const RPC_MIN_GAP_MS = 120; // per node, between two calls (production callers pass it)
const RPC_TIMEOUT_MS = 6000; // per call in production: with other nodes to try, a hung one should not cost 10 s
const RPC_COOLDOWN_MS = 2000; // a node that failed rests this long (doubling, at most 30 s)
const RPC_PRUNED_COOLDOWN_MS = 10 * 60 * 1000; // a node without the old state rests longer
const RPC_REST_WAIT_MS = 40000; // how long one call may wait for a resting node (the lookup deadline is 60 s)
const sharedNodeState = new Map(); // url -> { until, next, fails }: one state per node for all production instances

// The calls here are fixed and well-formed, so only a revert means "this call is wrong"; anything else a node says
// (rate limit, an unknown error, a 404 from a retired endpoint) is about that node: rest it and ask the next.
const isRevert = (code, msg) => code === 3 || /revert/i.test(msg);

let warnedBadRpc = false;
function rpcUrlsFrom(value) {
  const raw = (Array.isArray(value) ? value : String(value || '').split(',')).map((u) => String(u).trim()).filter(Boolean);
  const list = [];
  for (const u of raw) {
    try {
      const parsed = new URL(u);
      // No user:password in the URL: fetch refuses it with the URL (secret included) in the error.
      // https://host/ and https://host are one node (one pace, one rest).
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) list.push(parsed.pathname === '/' && !parsed.search ? u.replace(/\/+$/, '') : u);
    } catch { /* not a URL */ }
  }
  if (raw.length && !list.length && !warnedBadRpc) {
    warnedBadRpc = true;
    console.warn('[payer-cluster] an RPC URL setting holds no usable URL (no scheme, user:password or not a URL); it is ignored');
  }
  return [...new Set(list)];
}

// The node list: an explicit pool, else the one configured URL with the public nodes behind it, else the public nodes.
function nodeListFrom({ rpcUrls, rpcUrl }) {
  const pool = rpcUrlsFrom(rpcUrls);
  if (pool.length) return pool;
  return [...new Set([...rpcUrlsFrom(rpcUrl), ...DEFAULT_BASE_RPCS])];
}

function hexToBigInt(hex) {
  return hex && hex !== '0x' ? BigInt(hex) : 0n;
}

function usdc(units) {
  const n = BigInt(units);
  const whole = n / 1000000n;
  const frac = (n % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

// Normalise the network query: Base only for now.
function networkOf(value) {
  if (value === undefined || value === null || value === '') return BASE_NETWORK;
  return NETWORK_ALIASES.has(String(value).toLowerCase()) ? BASE_NETWORK : null;
}

// Input check before the 402, so nobody pays for a question this route cannot answer.
function validateQuery(query) {
  const address = query.address === undefined ? '' : String(query.address).trim();
  if (!address) return { error: 'address is required, e.g. ?address=0x…&network=base' };
  if (!ADDRESS_RE.test(address)) return { error: 'address must be a 0x… EVM address (40 hex characters)' };
  if (!networkOf(query.network)) return { error: 'network: only Base (eip155:8453) is supported for now', code: 'unsupported_network' };
  return { address, network: BASE_NETWORK };
}

// A small insertion-ordered LRU on a Map.
function remember(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

function rpcError(message) {
  const err = new Error(message);
  err.statusCode = 503;
  err.code = 'chain_unavailable';
  return err;
}

function createPayerCluster({ rpcUrl = process.env.BASE_RPC_URL, rpcUrls = process.env.PAYER_CLUSTER_RPC_URLS, fetchImpl = globalThis.fetch, sanctions = null, now = () => Date.now(), timeoutMs = 10000, retryMs = RPC_COOLDOWN_MS, minGapMs = 0, restWaitMs = RPC_REST_WAIT_MS, restStepMs = 5000, sharedNodes = false, queueWaitMs = QUEUE_WAIT_MS, deadlineMs = LOOKUP_DEADLINE_MS } = {}) {
  // Each node: when it may be used again (cooldown), when its next call may start (pacing), how often it failed in a row.
  // With sharedNodes (production), the paid and the free instance see one state per node: one pace, one cooldown.
  const nodes = nodeListFrom({ rpcUrls, rpcUrl }).map((url) => {
    if (!sharedNodes) return { url, until: 0, next: 0, fails: 0 };
    if (!sharedNodeState.has(url)) sharedNodeState.set(url, { url, until: 0, next: 0, fails: 0 });
    return sharedNodeState.get(url);
  });
  const noLogs = (n) => { try { return NO_LOGS_HOSTS.has(new URL(n.url).hostname); } catch { return false; } };
  let turn = 0;
  const cache = new Map(); // wallet (lowercase) -> funding record
  const funders = new Map(); // funder (lowercase) -> Set of wallets asked about
  const inFlight = new Map(); // wallet (lowercase) -> pending findFunding, so two calls about one wallet search once
  let running = 0;
  const waiting = [];
  let id = 0;

  // A slot is handed straight to the next waiter (running stays the same), so a new caller can't slip in between.
  // fn gets an AbortSignal; at the deadline the caller gets its 503 at once and the search is aborted, but the slot is
  // only handed on once the search has really stopped, so the cap counts real work.
  async function limited(fn) {
    if (running >= MAX_RUNNING) {
      await new Promise((resolve, reject) => {
        const entry = { resolve: () => { clearTimeout(timer); resolve(); } };
        const timer = setTimeout(() => {
          const i = waiting.indexOf(entry);
          if (i >= 0) waiting.splice(i, 1);
          const err = rpcError('payer cluster check busy: too many lookups waiting');
          err.code = 'busy';
          reject(err);
        }, queueWaitMs);
        waiting.push(entry);
      });
    } else {
      running++;
    }
    const release = () => {
      const next = waiting.shift();
      if (next) next.resolve();
      else running--;
    };
    const controller = new AbortController();
    const work = Promise.resolve().then(() => fn(controller.signal));
    work.then(release, release);
    let timer;
    const late = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(rpcError('Base RPC too slow for this lookup'));
      }, deadlineMs);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  const sleep = (ms, stop) => new Promise((resolve, reject) => {
    if (stop?.aborted) return reject(rpcError('Base RPC call stopped'));
    if (ms <= 0) return resolve();
    const t = setTimeout(() => { stop?.removeEventListener?.('abort', onStop); resolve(); }, ms);
    const onStop = () => { clearTimeout(t); reject(rpcError('Base RPC call stopped')); };
    stop?.addEventListener?.('abort', onStop, { once: true });
  });

  // One JSON-RPC call over the node list. A node that is rate-limited, down, slow or without the old state rests for a
  // while and the call goes to the next one; a wrong call (a revert, bad params) fails at once. Calls to one node are
  // spaced minGapMs apart. `stop` (the lookup's AbortSignal) ends it at once.
  async function rpc(method, params, stop = null) {
    let lastErr = null;
    // Only real calls count as tries; waiting for a resting node is bounded by time (and by `stop`, the lookup's
    // deadline), so a call never gives up without asking a node just because the nodes were resting.
    const attempts = Math.max(3, nodes.length * 2);
    const waitUntil = Date.now() + restWaitMs;
    let tries = 0;
    while (tries < attempts) {
      stop?.throwIfAborted?.();
      const t = Date.now();
      let node = null;
      // mainnet.base.org refuses eth_getLogs: leave it out of those when another node can take them.
      const usable = method === 'eth_getLogs' && nodes.some((n) => !noLogs(n)) ? nodes.filter((n) => !noLogs(n)) : nodes;
      for (let k = 0; k < usable.length; k++) {
        const n = usable[(turn + k) % usable.length];
        if (n.until <= t) { node = n; turn = (turn + k + 1) % usable.length; break; }
      }
      if (!node) {
        // All resting: wait for the first one back (at most a few seconds a time), then pick again.
        const first = usable.reduce((a, b) => (b.until < a.until ? b : a));
        if (first.until > waitUntil) throw lastErr || rpcError('Base RPC: every node is resting (rate-limited); try again later');
        await sleep(Math.min(restStepMs, first.until - t) + 1, stop); // +1: timers can fire a ms early
        continue;
      }
      const start = Math.max(Date.now(), node.next);
      node.next = start + minGapMs;
      await sleep(start - Date.now(), stop);
      // Timers run late under load: the gap counts from when the call before this one really started. (More than a whole
      // gap early means the clock was set back: no reason to wait.)
      for (let early; (early = (node.started ?? -Infinity) + minGapMs - Date.now()) > 0 && early <= minGapMs;) await sleep(early, stop);
      node.started = Date.now();
      node.next = Math.max(node.next, node.started + minGapMs);
      if (node.until > Date.now()) continue; // it was put to rest while this call waited its turn
      const began = Date.now();
      tries++;
      try {
        const out = await rpcOnce(node.url, method, params, stop);
        node.fails = 0;
        return out;
      } catch (err) {
        if (!err.retryable || stop?.aborted) throw err;
        lastErr = err;
        // Calls already on their way when the node was put to rest don't make its rest longer.
        if (node.until <= began) {
          node.fails++;
          node.until = Date.now() + (err.pruned ? RPC_PRUNED_COOLDOWN_MS : Math.min(30000, retryMs * 2 ** (node.fails - 1)));
        }
      }
    }
    throw lastErr;
  }

  async function rpcOnce(url, method, params, stop = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onStop = () => controller.abort();
    stop?.addEventListener?.('abort', onStop, { once: true });
    let res;
    let body;
    // The timeout covers the whole call, body included.
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: controller.signal,
      });
      if (res.ok) body = await res.json().catch((err) => { if (err?.name === 'AbortError') throw err; return null; });
    } catch (err) {
      if (stop?.aborted) throw rpcError('Base RPC call stopped');
      // Never the fetch message: it can hold the node URL, and so its key.
      const e = rpcError(`Base RPC unreachable (${err.name === 'AbortError' ? 'timeout' : 'network error'})`);
      e.retryable = true; // another node may answer
      throw e;
    } finally {
      clearTimeout(timer);
      stop?.removeEventListener?.('abort', onStop);
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      const err = rpcError(`Base RPC answered ${res.status}`);
      err.retryable = true; // a 404, 401, 429 or 5xx is about this node, not about the call
      throw err;
    }
    if (!body || body.error || !('result' in body)) {
      const msg = typeof body?.error?.message === 'string' ? body.error.message : '';
      const err = rpcError(`Base RPC error${msg ? `: ${msg.slice(0, 200)}` : ''}`);
      // Only a revert is about the call; no body, a rate limit, pruned state or anything else is about this node.
      err.retryable = !isRevert(body?.error?.code, msg);
      err.pruned = /pruned|archive|missing trie/i.test(msg);
      throw err;
    }
    return body.result;
  }

  const balanceAt = async (wallet, block, stop) => hexToBigInt(await rpc('eth_call', [{ to: USDC_BASE, data: `0x70a08231${'0'.repeat(24)}${wallet.slice(2).toLowerCase()}` }, typeof block === 'number' ? `0x${block.toString(16)}` : block], stop));

  // A block where the USDC balance went from zero to positive, and the transfer into the wallet in it. That is the
  // first funding unless the wallet was emptied and refilled later; then it may be a later one (the search only needs
  // zero at one end and a positive balance at the other).
  async function findFunding(wallet, stop = null) {
    // A few blocks back: a load-balanced RPC can answer eth_blockNumber from a node ahead of the one that serves the call.
    const latest = Number(BigInt(await rpc('eth_blockNumber', [], stop))) - 10;
    if ((await balanceAt(wallet, latest, stop)) === 0n) return { status: 'no_usdc_now' };
    let lo = 0;
    let hi = latest;
    // Invariant: balance at lo is 0 (or lo is before Base's USDC existed), balance at hi is positive.
    while (hi - lo > 1) {
      stop?.throwIfAborted?.();
      const mid = Math.floor((lo + hi) / 2);
      if ((await balanceAt(wallet, mid, stop)) > 0n) hi = mid;
      else lo = mid;
    }
    const topic = `0x${'0'.repeat(24)}${wallet.slice(2).toLowerCase()}`;
    const block = `0x${hi.toString(16)}`;
    const logs = await rpc('eth_getLogs', [{ fromBlock: block, toBlock: block, address: USDC_BASE, topics: [TRANSFER_TOPIC, null, topic] }], stop);
    const header = await rpc('eth_getBlockByNumber', [block, false], stop);
    const time = new Date(Number(BigInt(header.timestamp)) * 1000).toISOString();
    // The first transfer in that block with a real amount (a zero-value spam transfer can come first).
    const first = Array.isArray(logs) ? logs.find((l) => hexToBigInt(l.data) > 0n) : null;
    if (!first) return { status: 'transfer_not_found', block: hi, time };
    const funder = `0x${first.topics[1].slice(-40)}`;
    const amount = usdc(hexToBigInt(first.data));
    // Minted USDC (Circle's CCTP bridge, Circle itself) comes from the zero address: no funder to judge.
    if (funder === ZERO_ADDRESS) return { status: 'found', funder, kind: 'mint', sent_txs: null, amount, time, block: hi, tx: first.transactionHash };
    const [code, nonce] = await Promise.all([rpc('eth_getCode', [funder, 'latest'], stop), rpc('eth_getTransactionCount', [funder, 'latest'], stop)]);
    const sentTxs = Number(BigInt(nonce));
    const isContract = code && code !== '0x' && code !== '0x0';
    return {
      status: 'found',
      funder,
      kind: isContract ? 'contract' : 'eoa',
      sent_txs: sentTxs,
      amount,
      time,
      block: hi,
      tx: first.transactionHash,
    };
  }

  async function lookup(walletInput, { network = BASE_NETWORK } = {}) {
    const wallet = String(walletInput).toLowerCase();
    // The sanctions list loads on first use (lib/sanctions.js); wait for it as the preflight does.
    const screening = sanctions?.enabled ? sanctions.ready().catch(() => null) : null;
    let record = cache.get(wallet);
    if (!record) {
      if (!inFlight.has(wallet)) inFlight.set(wallet, limited((stop) => findFunding(wallet, stop)).finally(() => inFlight.delete(wallet)));
      record = await inFlight.get(wallet);
      // Only a found funding is cached: it never changes. "No USDC yet" can change at the next block.
      if (record.status === 'found') remember(cache, wallet, record, MAX_CACHE);
    }
    if (record.status === 'found' && record.kind === 'eoa') {
      const seen = funders.get(record.funder) || new Set();
      if (seen.size < MAX_WALLETS_PER_FUNDER) seen.add(wallet);
      remember(funders, record.funder, seen, MAX_FUNDERS);
    }
    await screening;
    return answer(walletInput, network, record);
  }

  // true / false, or null when the list is on but not loaded (screening off: false, see screened).
  function screen(address) {
    if (!sanctions?.enabled) return false;
    const hit = sanctions.check(address);
    return hit ? hit.listed === true : null;
  }
  // How the screen went, and with which list when that is an old one.
  function screened(...results) {
    const said = { sanctions_screen: !sanctions?.enabled ? 'off' : results.some((r) => r === null) ? 'unavailable' : 'done' };
    const list = sanctions?.enabled ? sanctions.status?.() : null;
    return list?.stale ? { ...said, sanctions_list: { stale: true, checked_at: list.checked_at } } : said;
  }

  function answer(walletInput, network, record) {
    const reasons = [];
    let verdict = 'go';
    const caution = (code) => { reasons.push(code); if (verdict === 'go') verdict = 'caution'; };
    const walletSanctioned = screen(walletInput);
    if (walletSanctioned) { reasons.push('payer_sanctioned'); verdict = 'no_go'; }
    const out = { address: walletInput, network, verdict, reasons, funder: null, wallet: null, cluster: null };
    if (record.status !== 'found') {
      reasons.push('funding_unknown');
      if (walletSanctioned === null) caution('sanctions_unavailable');
      out.verdict = verdict;
      out.note = record.status === 'no_usdc_now'
        ? 'The wallet holds no USDC on Base now, so its funding was not searched. A cluster can only be judged for a wallet that holds USDC.'
        : 'The block where the wallet\'s USDC balance went from zero to positive has no USDC transfer into it that this check can read.';
      Object.assign(out, screened(walletSanctioned));
      return out;
    }
    const funderSanctioned = record.kind === 'mint' ? false : screen(record.funder);
    if (funderSanctioned) { reasons.push('funder_sanctioned'); verdict = 'no_go'; }
    if (verdict !== 'no_go' && (walletSanctioned === null || funderSanctioned === null)) caution('sanctions_unavailable');
    const seen = record.kind === 'eoa' ? (funders.get(record.funder)?.size || 1) : null;
    if (record.kind === 'contract' || record.kind === 'mint') {
      reasons.push(`funder_is_${record.kind}`);
    } else if (verdict !== 'no_go' && record.sent_txs >= VERY_BUSY_TXS) {
      // An exchange hot wallet or a large factory: say so, without the small-funding reason an exchange always trips;
      // funder_shared still shows when several asked-about wallets share it.
      caution('funder_very_busy');
      if (seen >= SHARED_FUNDER_WALLETS) caution('funder_shared');
    } else if (verdict !== 'no_go') {
      if (seen >= SHARED_FUNDER_WALLETS) caution('funder_shared');
      if (record.sent_txs >= BUSY_FUNDER_TXS && Number(record.amount) < SMALL_FUNDING_USDC) caution('small_funding_from_busy_wallet');
    }
    const ageMs = now() - Date.parse(record.time);
    if (verdict !== 'no_go' && ageMs >= 0 && ageMs < NEW_WALLET_MS) caution('wallet_new');
    out.verdict = verdict;
    out.funder = record.kind === 'mint' ? { address: null, kind: 'mint', sent_txs: null, funding: { amount: record.amount, asset: 'USDC', time: record.time, tx: record.tx } } : { address: record.funder, kind: record.kind, sent_txs: record.sent_txs, funding: { amount: record.amount, asset: 'USDC', time: record.time, tx: record.tx } };
    out.wallet = { funded: record.time, age_days: Math.max(0, Math.floor(ageMs / 86400000)) };
    out.cluster = record.kind === 'eoa' ? { same_funder_asked: seen, scope: 'wallets x402 Doctor was asked about since its last restart' } : null;
    Object.assign(out, screened(walletSanctioned, funderSanctioned));
    out.note = 'go / caution / no_go is about the operator behind the wallet, not about whether a payment will settle. caution is never proof of abuse: testers and directories also use fresh wallets. Only ordinary wallets (EOAs) are counted as funders: an operator that funds its wallets through a contract or a bridge is not seen this way, and a very busy funder (funder_very_busy) can be an exchange or a large factory. wallet.funded is the last time the USDC balance went from zero to positive.';
    return out;
  }

  return { lookup, validateQuery, rpc, stats: () => ({ cached: cache.size, funders: funders.size }) };
}

module.exports = { createPayerCluster, rpcUrlsFrom, nodeListFrom, DEFAULT_BASE_RPCS, RPC_MIN_GAP_MS, RPC_TIMEOUT_MS, validateQuery, networkOf, usdc, USDC_BASE, BASE_NETWORK, SHARED_FUNDER_WALLETS, BUSY_FUNDER_TXS, SMALL_FUNDING_USDC, VERY_BUSY_TXS, ZERO_ADDRESS, MAX_RUNNING };
