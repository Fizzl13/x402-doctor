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

function createPayerCluster({ rpcUrl = process.env.BASE_RPC_URL || 'https://mainnet.base.org', fetchImpl = globalThis.fetch, sanctions = null, now = () => Date.now(), timeoutMs = 10000, retryMs = 1000, queueWaitMs = QUEUE_WAIT_MS, deadlineMs = LOOKUP_DEADLINE_MS } = {}) {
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

  // One JSON-RPC call; a 429 (rate limit) is retried twice after a short wait. `stop` (the lookup's AbortSignal) ends
  // it at once.
  async function rpc(method, params, stop = null, attempt = 0) {
    stop?.throwIfAborted?.();
    try {
      return await rpcOnce(method, params, stop);
    } catch (err) {
      if (err.retryable && attempt < 2 && !stop?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, retryMs * (attempt + 1)));
        return rpc(method, params, stop, attempt + 1);
      }
      throw err;
    }
  }

  async function rpcOnce(method, params, stop = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onStop = () => controller.abort();
    stop?.addEventListener?.('abort', onStop, { once: true });
    let res;
    let body;
    // The timeout covers the whole call, body included.
    try {
      res = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: controller.signal,
      });
      if (res.ok) body = await res.json().catch((err) => { if (err?.name === 'AbortError') throw err; return null; });
    } catch (err) {
      throw rpcError(`Base RPC unreachable (${err.name === 'AbortError' ? 'timeout' : err.message})`);
    } finally {
      clearTimeout(timer);
      stop?.removeEventListener?.('abort', onStop);
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      const err = rpcError(`Base RPC answered ${res.status}`);
      err.retryable = res.status === 429;
      throw err;
    }
    if (!body || body.error || !('result' in body)) throw rpcError(`Base RPC error${body?.error?.message ? `: ${body.error.message}` : ''}`);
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

  // true / false, or null when the list is on but not loaded (screening off: false, see sanctionsState).
  function screen(address) {
    if (!sanctions?.enabled) return false;
    const hit = sanctions.check(address);
    return hit ? hit.listed === true : null;
  }
  const sanctionsState = (...results) => (!sanctions?.enabled ? 'off' : results.some((r) => r === null) ? 'unavailable' : 'done');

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
      out.sanctions_screen = sanctionsState(walletSanctioned);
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
    out.sanctions_screen = sanctionsState(walletSanctioned, funderSanctioned);
    out.note = 'go / caution / no_go is about the operator behind the wallet, not about whether a payment will settle. caution is never proof of abuse: testers and directories also use fresh wallets. Only ordinary wallets (EOAs) are counted as funders: an operator that funds its wallets through a contract or a bridge is not seen this way, and a very busy funder (funder_very_busy) can be an exchange or a large factory. wallet.funded is the last time the USDC balance went from zero to positive.';
    return out;
  }

  return { lookup, validateQuery, rpc, stats: () => ({ cached: cache.size, funders: funders.size }) };
}

module.exports = { createPayerCluster, validateQuery, networkOf, usdc, USDC_BASE, BASE_NETWORK, SHARED_FUNDER_WALLETS, BUSY_FUNDER_TXS, SMALL_FUNDING_USDC, VERY_BUSY_TXS, ZERO_ADDRESS, MAX_RUNNING };
