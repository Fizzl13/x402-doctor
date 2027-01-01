// Real payments on chain: how many USDC payments, from how many different wallets, reached each payout address in
// the Trust Index on Base. Only transfers the payer signed count: with EIP-3009 (transferWithAuthorization, the way
// x402's exact scheme settles USDC), or through x402's own Permit2 proxies (the "upto" scheme, which Cloudflare's
// Monetization Gateway uses, and "exact" via Permit2; the proxy logs Settled() in the same transaction). Plain
// transfers, other Permit2 transfers and Circle Gateway batches don't. x402 Doctor's own test wallet is left out. Collected every hour by scripts/onchain-payments.js (payments.json on the payments-data branch);
// the preflight and /trust read it here. A signal only: new sellers start at zero.
//
// Closed loops: USDC sent out of a payout address is read too, per recipient. A payer that also received USDC from
// the payout address it paid is "paid back"; when every ordinary payer of a seller was paid back, and at least half
// of what came in went back to them, the count is a closed loop (a seller paying its own endpoint and sweeping the
// money back looks on chain like a busy seller). A sweep through a third wallet isn't seen.
//
// Solana's counts (lib/onchain-payments-solana.js, payments-solana.json) and the XRP Ledger's
// (lib/onchain-payments-xrpl.js, payments-xrpl.json, in RLUSD or USDC), Stellar's (lib/onchain-payments-stellar.js,
// payments-stellar.json), Algorand's (lib/onchain-payments-algorand.js, payments-algorand.json), X Layer's
// (lib/onchain-payments-xlayer.js, payments-xlayer.json) and Monad's (lib/onchain-payments-monad.js,
// payments-monad.json), Polygon's and Arbitrum's (lib/onchain-payments-evm.js, payments-polygon.json and
// payments-arbitrum.json), all collected by collect() below, have the same shape and are read here too.

const { isEvmAddress, isSolanaAddress, isXrplAddress, isStellarAddress, isAlgorandAddress, burnAddress } = require('./networks');
const { fingerprint, OLD_PRINT } = require('./payee-history');

const BASE = 'eip155:8453';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'; // Transfer(address,address,uint256)
const AUTH_USED = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5'; // AuthorizationUsed(address,bytes32)
// x402's Permit2 proxies (contracts/evm in x402-foundation/x402: the same CREATE2 address on every chain) and the events
// they log when they settle a payment: Settled() and SettledWithPermit() (with an EIP-2612 permit for Permit2 first).
const PERMIT2_PROXIES = ['0x402085c248eea27d92e8b30b2c58ed07f9e20001', '0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002']; // exact, upto
const PROXY_SETTLED = ['0x97088ec3606cfe8cc112180570d03fcde05f9b8e1bfef8e27784eaf5dd5691b6', '0xde5b89d10fc800c459329c382fabfcad0be0ed7e5328e01fae04e507b09ef5d8'];
// Base made a block every 2 seconds until 5 Nov 2026 ~17:55 UTC (block ~53,556,000), and every 0.2 seconds since.
// collect() measures the block time of the blocks it reads (two block timestamps per run), so a change like that one
// can't put payments on the wrong day; this is only the fallback, and the block count of a day read before 6 Nov 2026
// (days then stored blocks only: 43,200 a day).
const BLOCK_SECONDS = 2;
const BLOCKS_PER_DAY = 86400 / BLOCK_SECONDS;
const PUBLIC_RPC = 'https://base-rpc.publicnode.com'; // serves logs for the recent blocks without a key
const ARCHIVE_SAFE = 9000; // blocks the public node still serves; older ones need BASE_RPC_URL
const KEEP_DAYS = 8; // today and the 7 days before it
const WINDOW_DAYS = 7;
const DEMAND_TOP = 30; // sellers per list whose demand Jev judges in the background
const MAX_PAYERS = 5000; // per payout address per day; more is reported as "at least"
const MAX_RECIPIENTS = 300; // wallets a payout address sent USDC to, per day (only payers among them matter)
// A wallet that paid this many different payout addresses in the window: a checker, scanner or test harness, not an
// ordinary buyer. On 21 Oct 2026, 19 such wallets were the only payers of 522 of the 926 payout addresses paid.
const WIDE_SELLERS = 10;
const RETURN_DAYS = 3; // a wallet that paid the same payout address on this many days of the window is a returning buyer
const MOST_RETURNING = 12; // sellers with the most returning buyers, named beside the list by money
const OWN_PAYERS = new Set(['0xa12871853f653f76ec303b94ac4fb6c46578a3f1']); // x402 Doctor's spot-buy and index-payment wallet

const DATA_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments.json';
const SOLANA_DATA_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments-solana.json';
const XRPL_DATA_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments-xrpl.json';
// Who the XRPL payout addresses are (hub merchant names, endpoint hosts), from the daily scan.
const XRPL_PAYTOS_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/paytos-xrpl.json';
const STELLAR_DATA_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments-stellar.json';
// The hosts of the Trust Index endpoints that pay to each Stellar payout account, from the daily scan.
const STELLAR_PAYTOS_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/paytos-stellar.json';
const ALGORAND_DATA_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments-algorand.json';
// The hosts of the Trust Index endpoints that pay to each Algorand payout address, from the daily scan.
const ALGORAND_PAYTOS_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/paytos-algorand.json';
const XLAYER_DATA_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments-xlayer.json';
// The hosts of the Trust Index endpoints that pay to each X Layer payout address, from the daily scan.
const XLAYER_PAYTOS_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/paytos-xlayer.json';
const MONAD_DATA_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments-monad.json';
// The hosts of the Trust Index endpoints that pay to each Monad payout address, from the daily scan.
const MONAD_PAYTOS_URL = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/paytos-monad.json';
// More EVM networks (lib/onchain-payments-evm.js): payments-<key>.json and paytos-<key>.json, as on Monad.
// The same keys and networks as CHAINS in lib/onchain-payments-evm.js (which requires this file, so they are listed here).
const EVM_KEYS = ['polygon', 'arbitrum', 'avalanche', 'optimism', 'celo', 'bsc'];
const EVM_NETWORKS = { polygon: 'eip155:137', arbitrum: 'eip155:42161', avalanche: 'eip155:43114', optimism: 'eip155:10', celo: 'eip155:42220', bsc: 'eip155:56' };
const evmDataUrl = (k) => `https://raw.githubusercontent.com/Fizzl13/x402-doctor/payments-data/payments-${k}.json`;
const evmPayTosUrl = (k) => `https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/paytos-${k}.json`;
const TTL_MS = 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

const lc = (a) => String(a).toLowerCase();
// EVM addresses are kept lowercase; Solana's base58 addresses are case-sensitive and kept as they are.
const keyOf = (a) => (isEvmAddress(a) ? lc(a) : String(a));
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const pad = (a) => `0x${lc(a).slice(2).padStart(64, '0')}`;
const addrOf = (topic) => `0x${String(topic).slice(26).toLowerCase()}`;
const hex = (n) => `0x${n.toString(16)}`;
const groups = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
const watchable = (a) => isEvmAddress(a) && !burnAddress(a);

// The payout addresses on Base the daily scan saw (scan results' pay_tos), kept for 14 days after they were last seen.
function mergePayTos(previous, results, date, keepDays = 14) {
  const seen = { ...(previous?.pay_tos || {}) };
  for (const r of results) for (const a of r?.pay_tos || []) if (watchable(a)) seen[lc(a)] = date;
  const cutoff = dayOf(Date.parse(`${date}T00:00:00Z`) - keepDays * 86400000);
  for (const [a, last] of Object.entries(seen)) if (last < cutoff) delete seen[a];
  return { network: BASE, updated: date, pay_tos: seen };
}

// One JSON-RPC call, tried on each node in turn. A node that refuses (rate limit, range, no archive) hands over to
// the next; the last error is thrown.
async function rpc(nodes, method, params, fetchImpl) {
  let last;
  for (const url of nodes) {
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000) });
      const body = await res.json().catch(() => null);
      if (body && 'result' in body && !body.error) return body.result;
      last = new Error(body?.error?.message || `HTTP ${res.status}`);
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

// The chain collect() reads by default. Another EVM chain (X Layer, lib/onchain-payments-xlayer.js) passes its own:
// its network, its dollar tokens (6 decimals, EIP-3009) and its block time.
const BASE_CHAIN = { network: BASE, tokens: [USDC], blockSeconds: BLOCK_SECONDS };
const emptyState = (chain) => ({
  version: 1, network: chain.network, ...(chain.symbol ? { symbol: chain.symbol } : {}),
  ...(chain.tokens.length === 1 ? { token: chain.tokens[0] } : { tokens: chain.tokens }),
  ...(chain.blockSeconds !== BLOCK_SECONDS ? { per_day: 86400 / chain.blockSeconds } : {}),
  updated: null, last_block: null, days: {}, pay_tos: {},
});

// Reads the blocks since the last run and adds every signed USDC payment to a watched payout address to its day.
// Blocks the nodes can no longer serve are skipped and show up as lower coverage for their day.
async function collect(state, { payTos, chain = BASE_CHAIN, nodes = [PUBLIC_RPC], fetchImpl = fetch, now = Date.now, chunk = 2000, archiveSafe = ARCHIVE_SAFE, confirmations = 10, maxBlocks = 60000, log = () => {} } = {}) {
  const s = state?.version === 1 && (state.network || BASE) === chain.network ? JSON.parse(JSON.stringify(state)) : emptyState(chain);
  // One token as a plain address (as Base has always asked), several as a list.
  const address = chain.tokens.length === 1 ? chain.tokens[0] : chain.tokens;
  // Amounts are kept in millionths of a dollar on every chain: an 18-decimal dollar token (BNB Chain) is scaled down.
  const scale = 10n ** BigInt(Math.max(0, (chain.decimals ?? 6) - 6));
  const micros = (data) => Number(BigInt(data) / scale);
  const today = dayOf(now());
  const watch = [...new Set((payTos || []).filter(watchable).map(lc))];
  for (const a of watch) if (!s.pay_tos[a]) s.pay_tos[a] = { since: today, d: {} };
  const watched = new Set(watch);

  const head = parseInt(await rpc(nodes, 'eth_blockNumber', [], fetchImpl), 16) - confirmations;
  const tsAt = async (b) => parseInt((await rpc(nodes, 'eth_getBlockByNumber', [hex(b), false], fetchImpl)).timestamp, 16);
  const headTs = await tsAt(head);
  let from = s.last_block === null ? head - archiveSafe : s.last_block + 1;
  if (head - from > maxBlocks) {
    log(`blocks ${from}-${head - maxBlocks - 1} skipped (more than ${maxBlocks} behind)`);
    from = head - maxBlocks;
  }
  // The block time of the blocks read this run, from the first block's timestamp and the tip's (a chain can change
  // it: Base went from 2 s to 0.2 s on 5 Nov 2026). The chain's usual block time when that can't be read.
  let blockSeconds = chain.blockSeconds;
  if (head > from) {
    try {
      const measured = (headTs - await tsAt(from)) / (head - from);
      if (measured > 0 && Number.isFinite(measured)) blockSeconds = measured;
    } catch { /* keep the usual block time */ }
  }
  const tsOf = (b) => (headTs - blockSeconds * (head - b)) * 1000;

  const getLogs = (filter) => rpc(nodes, 'eth_getLogs', [filter], fetchImpl);
  async function signedPayments(a, b) {
    const range = { fromBlock: hex(a), toBlock: hex(b) };
    const transfers = [];
    for (const g of groups(watch, 1000)) transfers.push(...await getLogs({ address, topics: [TRANSFER, null, g.map(pad)], ...range }));
    const payers = [...new Set(transfers.map((l) => addrOf(l.topics[1])))].filter((p) => !OWN_PAYERS.has(p));
    const signed = new Set();
    for (const g of groups(payers, 1000)) for (const l of await getLogs({ address, topics: [AUTH_USED, g.map(pad)], ...range })) signed.add(`${l.transactionHash}|${lc(l.address || '')}|${addrOf(l.topics[1])}`);
    const isSigned = (l) => signed.has(`${l.transactionHash}|${lc(l.address || '')}|${addrOf(l.topics[1])}`);
    // A transfer without an EIP-3009 authorization may still be an x402 payment settled through x402's Permit2 proxy:
    // the proxy's Settled() log is in the same transaction. Only asked when there is such a transfer.
    const proxied = new Set();
    if (transfers.some((l) => !isSigned(l) && !OWN_PAYERS.has(addrOf(l.topics[1])))) {
      for (const l of await getLogs({ address: PERMIT2_PROXIES, topics: [PROXY_SETTLED], ...range })) proxied.add(l.transactionHash);
    }
    const pays = transfers.filter((l) => {
      const payer = addrOf(l.topics[1]), to = addrOf(l.topics[2]);
      return payer !== to && !OWN_PAYERS.has(payer) && watched.has(to) && (isSigned(l) || proxied.has(l.transactionHash));
    });
    // USDC leaving the payout addresses, signed or not: a sweep back to the wallet that paid is a plain transfer.
    const outs = [];
    for (const g of groups(watch, 1000)) outs.push(...await getLogs({ address, topics: [TRANSFER, g.map(pad)], ...range }));
    return { pays, outs: outs.filter((l) => watched.has(addrOf(l.topics[1])) && addrOf(l.topics[1]) !== addrOf(l.topics[2])) };
  }
  // A range the node won't serve in one go (too many results, too wide): halve it. Rate limits and missing archive
  // data are not helped by that and go straight up.
  const tooBig = (err) => /range|results|response size|too large|exceed/i.test(err?.message || '') && !/rate|request limit|archive/i.test(err?.message || '');
  async function read(a, b) {
    try {
      return await signedPayments(a, b);
    } catch (err) {
      if (b - a < 50 || !tooBig(err)) throw err;
      const mid = Math.floor((a + b) / 2);
      const [x, y] = [await read(a, mid), await read(mid + 1, b)];
      return { pays: [...x.pays, ...y.pays], outs: [...x.outs, ...y.outs] };
    }
  }
  function cover(a, b) {
    while (a <= b) {
      const ts = tsOf(a);
      const day = dayOf(ts);
      const nextMidnight = Date.parse(`${day}T00:00:00Z`) + 86400000;
      const end = Math.min(b, a + Math.ceil((nextMidnight - ts) / 1000 / blockSeconds) - 1);
      // covered: blocks read that day; seconds: how much of the day they span (what coverage is measured in).
      const prev = s.days[day] || {};
      s.days[day] = { covered: (prev.covered || 0) + (end - a + 1), seconds: Math.round(secondsOf(s, prev) + (end - a + 1) * blockSeconds) };
      a = end + 1;
    }
  }

  let added = 0, sent = 0;
  for (let a = from; a <= head; ) {
    const b = Math.min(a + chunk - 1, head);
    let logs, outs;
    try {
      ({ pays: logs, outs } = await read(a, b));
    } catch (err) {
      if (head - a > archiveSafe) {
        log(`blocks ${a}-${head - archiveSafe - 1} skipped: ${err.message}`);
        a = head - archiveSafe;
        continue;
      }
      log(`stopped at block ${a}: ${err.message}`);
      break;
    }
    for (const l of logs) {
      const entry = s.pay_tos[addrOf(l.topics[2])];
      const day = dayOf(tsOf(parseInt(l.blockNumber, 16)));
      const d = (entry.d[day] ||= [0, 0, []]);
      d[0] += 1;
      d[1] += micros(l.data);
      const payer = addrOf(l.topics[1]).slice(2, 12); // a 40-bit prefix tells payers apart without listing them
      if (!d[2].includes(payer) && d[2].length < MAX_PAYERS) d[2].push(payer);
      added++;
    }
    // d[3]: micro-USDC the payout address sent that day, per recipient (40-bit prefix).
    for (const l of outs) {
      const entry = s.pay_tos[addrOf(l.topics[1])];
      const day = dayOf(tsOf(parseInt(l.blockNumber, 16)));
      const d = (entry.d[day] ||= [0, 0, []]);
      const out = (d[3] ||= {});
      const to = addrOf(l.topics[2]).slice(2, 12);
      if (to in out || Object.keys(out).length < MAX_RECIPIENTS) out[to] = (out[to] || 0) + micros(l.data);
      sent++;
    }
    cover(a, b);
    s.last_block = b;
    a = b + 1;
  }

  // Keep today and the 7 days before it; forget payout addresses that are no longer listed and have nothing left.
  const cutoff = dayOf(Date.parse(`${today}T00:00:00Z`) - (KEEP_DAYS - 1) * 86400000);
  for (const day of Object.keys(s.days)) if (day < cutoff) delete s.days[day];
  for (const [a, entry] of Object.entries(s.pay_tos)) {
    for (const day of Object.keys(entry.d)) if (day < cutoff) delete entry.d[day];
    if (!watched.has(a) && !Object.keys(entry.d).length) delete s.pay_tos[a];
  }
  s.updated = new Date(now()).toISOString();
  log(`${added} signed payments and ${sent} outgoing transfers added, up to block ${s.last_block}`);
  return s;
}

// How many seconds of a day were read. Days from before 6 Nov 2026 stored blocks only; Solana, the XRP Ledger,
// Stellar and Algorand mark a day read with covered 1 and per_day 1.
function secondsOf(state, d) {
  if (!d) return 0;
  if (Number.isFinite(d.seconds)) return d.seconds;
  return ((d.covered || 0) * 86400) / (state.per_day || BLOCKS_PER_DAY);
}
const dayCoverage = (state, day) => Math.min(1, secondsOf(state, state?.days?.[day]) / 86400);

// The complete days the window covers: the 7 days before the day of the last update that have data.
function windowDays(state, days = WINDOW_DAYS) {
  if (!state?.updated) return [];
  const today = state.updated.slice(0, 10);
  const out = [];
  for (let i = days; i >= 1; i--) {
    const day = dayOf(Date.parse(`${today}T00:00:00Z`) - i * 86400000);
    if (state.days[day]?.covered) out.push(day);
  }
  return out;
}

// The payers that paid WIDE_SELLERS or more payout addresses in these days, worked out once per file and window.
const wideCache = new WeakMap();
function widePayers(state, days) {
  const key = days.join();
  const cached = wideCache.get(state);
  if (cached?.key === key) return cached.wide;
  const sellers = new Map();
  for (const entry of Object.values(state.pay_tos)) {
    const mine = new Set();
    for (const day of days) if (entry.d[day] && day >= entry.since) for (const p of entry.d[day][2]) mine.add(p);
    for (const p of mine) sellers.set(p, (sellers.get(p) || 0) + 1);
  }
  const wide = new Set([...sellers].filter(([, n]) => n >= WIDE_SELLERS).map(([p]) => p));
  wideCache.set(state, { key, wide });
  return wide;
}

// One payout address over these days: its payers, and those it sent USDC back to (with how much).
function loopOf(entry, days, wide) {
  const payers = new Set(), sentTo = new Map();
  let micro = 0;
  for (const day of days) {
    const d = entry.d[day];
    if (!d || day < entry.since) continue;
    micro += d[1];
    for (const p of d[2]) payers.add(p);
    for (const [to, v] of Object.entries(d[3] || {})) sentTo.set(to, (sentTo.get(to) || 0) + v);
  }
  const back = [...payers].filter((p) => sentTo.has(p));
  const backMicro = back.reduce((n, p) => n + sentTo.get(p), 0);
  const ordinary = [...payers].filter((p) => !wide.has(p));
  // Closed: every ordinary payer was paid back, and at least half of what came in went back to them.
  const closed = ordinary.length > 0 && ordinary.every((p) => sentTo.has(p)) && backMicro * 2 >= micro;
  return { back, backMicro, closed };
}

// The wide payers always come from the whole window: an address watched since yesterday has the same checkers.
function sumOf(state, entries, days) {
  let payments = 0, micro = 0, capped = false, backMicro = 0;
  const payers = new Set(), back = new Set();
  const wide = widePayers(state, windowDays(state));
  for (const entry of entries) {
    for (const day of days) {
      const d = entry.d[day];
      if (!d || day < entry.since) continue;
      payments += d[0];
      micro += d[1];
      for (const p of d[2]) payers.add(p);
      if (d[2].length >= MAX_PAYERS) capped = true;
    }
    const loop = loopOf(entry, days, wide);
    for (const p of loop.back) back.add(p);
    backMicro += loop.backMicro;
  }
  // Seconds of each day read (Base and the other EVM chains); Solana and the rest mark a day read.
  const covered = days.reduce((n, day) => n + dayCoverage(state, day), 0);
  // payers_wide: how many of these payers paid WIDE_SELLERS or more payout addresses in the whole window.
  // payers_paid_back: how many received USDC from a payout address they paid; usd_paid_back: how much.
  return {
    payments, payers: payers.size, ...(capped ? { payers_at_least: true } : {}), payers_wide: [...payers].filter((p) => wide.has(p)).length,
    payers_paid_back: back.size, usd_paid_back: Math.round(backMicro / 1e4) / 100,
    usd: Math.round(micro / 1e4) / 100, coverage: Math.min(1, Math.round((covered / days.length) * 1000) / 1000),
  };
}

// The token the counts are in, when it isn't USDC (the XRP Ledger's are in RLUSD or USDC).
const symbolOf = (state) => (state.symbol ? { symbol: state.symbol } : {});

// How the payers spread over the window: the share seen on one day only, how many were seen every day, and payments
// per wallet per day. A week of fresh wallets with hundreds of calls each reads differently from returning buyers
// (lib/jev-demand.js weighs it). Payers are 40-bit prefixes per day, so this counts wallets, not people.
function demandOf(entry, days) {
  if (days.length < 2) return null; // one day says nothing about who comes back
  const seen = new Map();
  let payments = 0, payerDays = 0, capped = false, paidDays = 0;
  for (const day of days) {
    const d = entry.d[day];
    if (!d || day < entry.since || !d[2].length) continue;
    paidDays++;
    payments += d[0];
    const ps = new Set(d[2]);
    payerDays += ps.size;
    if (d[2].length >= MAX_PAYERS) capped = true;
    for (const p of ps) seen.set(p, (seen.get(p) || 0) + 1);
  }
  if (!seen.size) return null;
  const counts = [...seen.values()];
  return {
    paid_days: paidDays,
    payers_one_day_pct: Math.round((100 * counts.filter((n) => n === 1).length) / seen.size),
    payers_every_day: counts.filter((n) => n === days.length).length,
    payments_per_payer_day: Math.round((payments / payerDays) * 10) / 10,
    ...(capped ? { payers_capped: true } : {}),
  };
}

// Returning buyers of one payout address: on how many days of the window each wallet paid it, without the wallets that
// paid WIDE_SELLERS or more payout addresses (checkers, fleets). Days, not payments: a script makes fifty payments in an
// hour, a buyer comes back on another day. Null for a window too short to come back in and for an address no ordinary
// wallet paid. A closed loop keeps its count: `closed_loop` says next to it what those wallets probably are.
function daysPerBuyer(entry, days, wide) {
  if (days.length < RETURN_DAYS) return null;
  const seen = new Map();
  let capped = false;
  for (const day of days) {
    const d = entry.d[day];
    if (!d || day < entry.since) continue;
    if (d[2].length >= MAX_PAYERS) capped = true;
    for (const p of new Set(d[2])) if (!wide.has(p)) seen.set(p, (seen.get(p) || 0) + 1);
  }
  return seen.size ? { seen, back: [...seen].filter(([, n]) => n >= RETURN_DAYS).map(([p]) => p), everyDay: [...seen.values()].filter((n) => n === days.length).length, capped } : null;
}
function returningOf(entry, days, wide) {
  const b = daysPerBuyer(entry, days, wide);
  return b ? { payers: b.back.length, of: b.seen.size, min_days: RETURN_DAYS, every_day: b.everyDay, ...(b.capped ? { at_least: true } : {}) } : null;
}
// The same for all payout addresses together, without closed loops (a seller paying itself is no buyer who comes back):
// `payers` of the `of` wallets came back to at least one seller, `pay_tos` sellers have at least one such wallet, and
// `pairs` counts a wallet once for every seller it came back to.
function returningTotal(state, days) {
  const wide = widePayers(state, days);
  const all = new Set(), back = new Set();
  let payTos = 0, pairs = 0, capped = false;
  for (const entry of Object.values(state.pay_tos)) {
    const own = days.filter((day) => day >= entry.since);
    const b = daysPerBuyer(entry, own, wide);
    if (!b || loopOf(entry, own, wide).closed) continue;
    if (b.capped) capped = true;
    for (const p of b.seen.keys()) all.add(p);
    for (const p of b.back) back.add(p);
    pairs += b.back.length;
    if (b.back.length) payTos++;
  }
  return all.size ? { payers: back.size, of: all.size, pay_tos: payTos, pairs, min_days: RETURN_DAYS, ...(capped ? { at_least: true } : {}) } : null;
}
// The sentence the pre-payment check and the web check end the payment count with. It stands alone: the sentences before
// it are about all payers, this one only about those that are not checkers.
function returningNote(w) {
  const r = w?.returning;
  if (!r) return '';
  const when = `on ${r.min_days} or more separate days.`;
  if (r.of === 1) return ` The only wallet${w.payers_wide ? ' that is not a checker' : ''} ${r.payers ? 'paid' : 'did not pay'} ${when}`;
  // A capped count misses payers, so "none" and "all" would claim too much.
  if (r.at_least && !r.payers) return '';
  const least = r.at_least ? 'at least ' : '';
  const many = !r.payers ? 'none' : r.at_least || r.payers !== r.of ? `${least}${r.payers}` : r.of === 2 ? 'both' : 'all';
  return ` Of the ${least}${r.of} wallets${w.payers_wide ? ' that are not checkers' : ''}, ${many} paid ${when}`;
}

// One payout address over the window, or null when it isn't watched or there is no complete day yet.
function windowOf(state, payTo) {
  const entry = state?.pay_tos?.[keyOf(payTo)];
  if (!entry) return null;
  const days = windowDays(state).filter((day) => day >= entry.since);
  if (!days.length) return null;
  const wide = widePayers(state, windowDays(state));
  const closed = loopOf(entry, days, wide).closed;
  const demand = demandOf(entry, days);
  const returning = returningOf(entry, days, wide);
  return { network: state.network || BASE, ...symbolOf(state), pay_to: keyOf(payTo), days: days.length, ...sumOf(state, [entry], days), ...(closed ? { closed_loop: true } : {}), ...(demand ? { demand } : {}), ...(returning ? { returning } : {}), as_of: state.updated };
}

// All watched payout addresses together, for /trust and the summary.
// XRP Ledger: the window's x402 payments by the mark the paying client put on them (t54's source tag, @x402/xrpl's
// invoice, or both), over the days counted that way (`days`; the split started on 3 Nov 2026). Nothing for other chains.
function markersOf(state, days) {
  if (!state.markers) return {};
  const counted = days.filter((day) => state.markers[day]);
  if (!counted.length) return {};
  const by = {};
  for (const day of counted) {
    for (const [mark, [n, micro]] of Object.entries(state.markers[day])) {
      const e = (by[mark] ||= { payments: 0, usd: 0 });
      e.payments += n;
      e.usd += micro;
    }
  }
  for (const e of Object.values(by)) e.usd = Math.round(e.usd / 1e4) / 100;
  return { by_marker: { days: counted.length, ...by } };
}

function totalsOf(state) {
  const days = windowDays(state);
  if (!days.length) return null;
  const entries = Object.values(state.pay_tos);
  const paid = entries.filter((e) => days.some((day) => e.d[day]?.[0] > 0 && day >= e.since));
  // Payout addresses whose every payer in the window paid WIDE_SELLERS or more of them: no ordinary buyer seen.
  const wide = widePayers(state, days);
  const onlyWide = paid.filter((e) => days.every((day) => !e.d[day] || day < e.since || e.d[day][2].every((p) => wide.has(p)))).length;
  const closed = paid.filter((e) => loopOf(e, days, wide).closed).length;
  // Stellar and Algorand: how many of the watched accounts were found through a facilitator's fee account, not a registry.
  const found = state.found ? { watched_found: Object.keys(state.found).length } : {};
  const returning = returningTotal(state, days);
  return { network: state.network || BASE, ...symbolOf(state), days: days.length, watched: entries.length, ...found, pay_tos_paid: paid.length, pay_tos_paid_only_wide: onlyWide, pay_tos_closed_loop: closed, wide_sellers: WIDE_SELLERS, ...sumOf(state, entries, days), ...markersOf(state, days), ...(returning ? { returning } : {}), as_of: state.updated };
}

// Every watched payout address that was paid in the window, most money first, with who it is when the daily scan
// knows (`info`: paytos-xrpl.json's names from the XRPL AI Hub and hosts of Trust Index endpoints, or
// paytos-stellar.json's and paytos-algorand.json's hosts, or the facilitator an account was found through). For the public
// list of who gets paid (GET /api/trust/payments); null when there is no complete day yet.
function sellersOf(state, info = null, { limit = 200 } = {}) {
  const days = windowDays(state);
  if (!days.length) return null;
  const sellers = [];
  for (const payTo of Object.keys(state.pay_tos)) {
    const w = windowOf(state, payTo);
    if (!w?.payments) continue;
    sellers.push({
      pay_to: w.pay_to, name: info?.names?.[payTo] || null, hosts: info?.hosts?.[payTo] || [],
      // In no registry the scan reads: found through this facilitator's fee account (Stellar, Algorand).
      ...(state.found?.[payTo] && !info?.hosts?.[payTo]?.length ? { found_via: state.found[payTo].via } : {}),
      payments: w.payments, usd: w.usd, payers: w.payers, ...(w.payers_at_least ? { payers_at_least: true } : {}), payers_wide: w.payers_wide,
      ...(w.closed_loop ? { closed_loop: true } : {}),
      ...(w.demand ? { demand: w.demand } : {}),
      ...(w.returning ? { returning: w.returning } : {}),
    });
  }
  sellers.sort((a, b) => b.usd - a.usd || b.payments - a.payments);
  // All paid addresses together, also those past the limit: the network's week in one line.
  const returning = returningTotal(state, days);
  const sum = sumOf(state, Object.values(state.pay_tos), days);
  const total = { payments: sum.payments, usd: sum.usd, payers: sum.payers, usd_paid_back: sum.usd_paid_back, ...markersOf(state, days), ...(returning ? { returning } : {}) };
  // The sellers with the most returning buyers, without closed loops: money and coming back are different orders, so
  // some of them are not in the list below when it is cut off.
  const most = sellers.filter((s) => s.returning?.payers && !s.closed_loop).sort((a, b) => b.returning.payers - a.returning.payers || b.usd - a.usd).slice(0, MOST_RETURNING);
  return { network: state.network || BASE, ...symbolOf(state), days, watched: Object.keys(state.pay_tos).length, paid: sellers.length, total, wide_sellers: WIDE_SELLERS, sellers: sellers.slice(0, limit), ...(most.length ? { most_returning: most } : {}), as_of: state.updated };
}

// The sentence the preflight and the web check add about payers this payout address sent USDC back to.
function paidBackNote(w) {
  const back = w?.payers_paid_back || 0;
  const token = w?.symbol || 'USDC';
  if (w?.closed_loop) return ` Every ordinary payer also received ${token} back from this payout address ($${w.usd_paid_back} of the $${w.usd} paid in): this looks like the seller paying its own endpoint, not outside demand.`;
  if (back) return ` ${back === 1 ? 'One of these wallets' : `${back} of these wallets`} also received ${token} from this payout address ($${w.usd_paid_back}), such as refunds or the seller's own wallets.`;
  return '';
}

function createOnchainPayments({ evmUrls = Object.fromEntries(EVM_KEYS.map((k) => [k, { data: process.env[`ONCHAIN_PAYMENTS_${k.toUpperCase()}_URL`] || evmDataUrl(k), paytos: process.env[`${k.toUpperCase()}_PAYTOS_URL`] || evmPayTosUrl(k) }])), url = process.env.ONCHAIN_PAYMENTS_URL || DATA_URL, solanaUrl = process.env.ONCHAIN_PAYMENTS_SOLANA_URL || SOLANA_DATA_URL, xrplUrl = process.env.ONCHAIN_PAYMENTS_XRPL_URL || XRPL_DATA_URL, xrplPayTosUrl = process.env.XRPL_PAYTOS_URL || XRPL_PAYTOS_URL, stellarUrl = process.env.ONCHAIN_PAYMENTS_STELLAR_URL || STELLAR_DATA_URL, stellarPayTosUrl = process.env.STELLAR_PAYTOS_URL || STELLAR_PAYTOS_URL, algorandUrl = process.env.ONCHAIN_PAYMENTS_ALGORAND_URL || ALGORAND_DATA_URL, algorandPayTosUrl = process.env.ALGORAND_PAYTOS_URL || ALGORAND_PAYTOS_URL, xlayerUrl = process.env.ONCHAIN_PAYMENTS_XLAYER_URL || XLAYER_DATA_URL, xlayerPayTosUrl = process.env.XLAYER_PAYTOS_URL || XLAYER_PAYTOS_URL, monadUrl = process.env.ONCHAIN_PAYMENTS_MONAD_URL || MONAD_DATA_URL, monadPayTosUrl = process.env.MONAD_PAYTOS_URL || MONAD_PAYTOS_URL, fetchImpl = fetch, now = Date.now, demand = null } = {}) {
  // Tests never download the real file unless they pass their own fetch.
  const disabled = Boolean(process.env.NODE_TEST_CONTEXT) && fetchImpl === globalThis.fetch;
  let state = { at: 0, data: null, solana: null, xrpl: null, xrplInfo: null, stellar: null, stellarInfo: null, algorand: null, algorandInfo: null, xlayer: null, xlayerInfo: null, monad: null, monadInfo: null, evm: {}, evmInfo: {} };
  let loading = null;

  // Base's file is required; Solana's, the XRP Ledger's and Stellar's are read when they are there (they start later, and a
  // missing one isn't an error).
  const load = async (u, required) => {
    const res = await fetchImpl(u, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) { if (required) throw new Error(`payments HTTP ${res.status}`); return null; }
    const data = await res.json();
    return data?.version === 1 ? data : null;
  };
  function refresh() {
    if (disabled) return Promise.resolve();
    if (!loading) {
      loading = (async () => {
        const optional = (u) => (u ? load(u, false).catch(() => null) : null);
        const info = async (u) => {
          const res = u ? await fetchImpl(u, { signal: AbortSignal.timeout(30000) }).catch(() => null) : null;
          return res?.ok ? res.json().catch(() => null) : null;
        };
        const [data, solana, xrpl, xrplInfo, stellar, stellarInfo, algorand, algorandInfo, xlayer, xlayerInfo, monad, monadInfo] = await Promise.all([load(url, true), optional(solanaUrl), optional(xrplUrl), info(xrplPayTosUrl), optional(stellarUrl), info(stellarPayTosUrl), optional(algorandUrl), info(algorandPayTosUrl), optional(xlayerUrl), info(xlayerPayTosUrl), optional(monadUrl), info(monadPayTosUrl)]);
        const evmLoaded = await Promise.all(EVM_KEYS.map((k) => Promise.all([optional(evmUrls[k]?.data), info(evmUrls[k]?.paytos)])));
        state = { at: now(), data, solana, xrpl, xrplInfo: xrplInfo || state.xrplInfo, stellar, stellarInfo: stellarInfo || state.stellarInfo, algorand, algorandInfo: algorandInfo || state.algorandInfo, xlayer, xlayerInfo: xlayerInfo || state.xlayerInfo, monad, monadInfo: monadInfo || state.monadInfo, evm: Object.fromEntries(EVM_KEYS.map((k, i) => [k, evmLoaded[i][0]])), evmInfo: Object.fromEntries(EVM_KEYS.map((k, i) => [k, evmLoaded[i][1] || state.evmInfo[k] || null])) };
      })()
        .catch((err) => { state = { ...state, at: now() - TTL_MS + RETRY_MS }; console.error('[onchain-payments] refresh failed:', err.message); })
        .finally(() => { loading = null; });
    }
    return loading;
  }
  // An EVM payout address is Base's unless the offer names X Layer or Monad (the same address can be paid on all three).
  const evmKeyOf = (network) => EVM_KEYS.find((k) => EVM_NETWORKS[k] === network);
  const dataFor = (payTo, network) => (network === 'eip155:196' ? state.xlayer : network === 'eip155:143' ? state.monad : evmKeyOf(network) ? state.evm[evmKeyOf(network)] : isAlgorandAddress(payTo) ? state.algorand : isStellarAddress(payTo, 'G') ? state.stellar : isXrplAddress(payTo) ? state.xrpl : isSolanaAddress(payTo) && !isEvmAddress(payTo) ? state.solana : state.data);

  // Jev's demand answers (lib/jev-demand.js) on a list: the ones already known, and the top sellers not judged yet asked
  // in the background, once per loaded file, so a list request never waits for Jev.
  const judging = new WeakSet();
  function withJudged(list, data) {
    if (!list || !demand?.enabled) return list;
    const network = data.network || BASE;
    if (!judging.has(data)) {
      judging.add(data);
      (async () => { for (const r of list.sellers.slice(0, DEMAND_TOP)) { const w = windowOf(data, r.pay_to); if (w) await demand.judge(w); } })().catch(() => {});
    }
    const judged = (r) => {
      const j = r.demand ? demand.known({ network, pay_to: r.pay_to, as_of: data.updated }) : null;
      return j ? { ...r, demand: { ...r.demand, judged: j } } : r;
    };
    return { ...list, sellers: list.sellers.map(judged), ...(list.most_returning ? { most_returning: list.most_returning.map(judged) } : {}) };
  }

  // A payout address from the Trust Index fingerprint of it (lib/payee-history.js: sha256 of the address, lowercased on
  // EVM networks; the shorter one from before January 2027 too), per loaded file. For the atlas card, which knows its
  // seller's endpoints only by those.
  const prints = new WeakMap();
  const sameNetwork = (a, b) => a === b || (String(a).startsWith('algorand:') && String(b).startsWith('algorand:'));
  function byFingerprint(network, fp) {
    const data = [state.data, state.solana, state.xrpl, state.stellar, state.algorand, state.xlayer, state.monad, ...EVM_KEYS.map((k) => state.evm[k])].find((d) => d && sameNetwork(d.network || BASE, network));
    if (!data || typeof fp !== 'string') return null;
    if (!prints.has(data)) {
      const map = new Map();
      for (const a of Object.keys(data.pay_tos)) { const f = fingerprint(String(network).startsWith('eip155:') ? a.toLowerCase() : a); map.set(f, a).set(f.slice(0, OLD_PRINT), a); }
      prints.set(data, map);
    }
    const payTo = prints.get(data).get(fp);
    return payTo ? windowOf(data, payTo) : null;
  }

  const totals = new WeakMap(); // loaded file → its totals
  function totalsOnce(data) {
    if (!totals.has(data)) totals.set(data, totalsOf(data));
    return totals.get(data);
  }
  const lists = new WeakMap(); // loaded file → { limit → list }
  function listOnce(data, info, limit = 200) {
    const byLimit = lists.get(data) || {};
    if (!(limit in byLimit)) byLimit[limit] = sellersOf(data, info, { limit });
    lists.set(data, byLimit);
    return byLimit[limit];
  }

  async function fresh(waitMs) {
    if (!state.at || now() - state.at > TTL_MS) {
      const pending = refresh();
      if (!state.data && waitMs > 0) await Promise.race([pending, new Promise((r) => setTimeout(r, waitMs))]);
    }
  }

  return {
    refresh,
    async lookup(payTo, { waitMs = 0, network } = {}) { await fresh(waitMs); const d = dataFor(payTo, network); return d ? windowOf(d, payTo) : null; },
    async totals({ waitMs = 0 } = {}) { await fresh(waitMs); return state.data ? totalsOnce(state.data) : null; },
    // Base's and Solana's payout addresses paid in the window (GET /api/trust/payments?network=base|solana). No names or
    // hosts: the scan keeps no host list for them. Thousands of addresses, so one list per loaded file.
    async sellersBase({ waitMs = 0, limit } = {}) { await fresh(waitMs); return state.data ? withJudged(listOnce(state.data, null, limit), state.data) : null; },
    async sellersSolana({ waitMs = 0, limit } = {}) { await fresh(waitMs); return state.solana ? withJudged(listOnce(state.solana, null, limit), state.solana) : null; },
    async totalsSolana({ waitMs = 0 } = {}) { await fresh(waitMs); return state.solana ? totalsOnce(state.solana) : null; },
    async totalsXrpl({ waitMs = 0 } = {}) { await fresh(waitMs); return state.xrpl ? totalsOnce(state.xrpl) : null; },
    // The XRPL payout addresses paid in the window, with names (GET /api/trust/payments?network=xrpl).
    async sellersXrpl({ waitMs = 0, limit } = {}) { await fresh(waitMs); return state.xrpl ? sellersOf(state.xrpl, state.xrplInfo, { limit }) : null; },
    async totalsStellar({ waitMs = 0 } = {}) { await fresh(waitMs); return state.stellar ? totalsOnce(state.stellar) : null; },
    // The Stellar payout accounts paid in the window, with their endpoints' hosts (GET /api/trust/payments?network=stellar).
    async sellersStellar({ waitMs = 0, limit } = {}) { await fresh(waitMs); return state.stellar ? sellersOf(state.stellar, state.stellarInfo, { limit }) : null; },
    async totalsAlgorand({ waitMs = 0 } = {}) { await fresh(waitMs); return state.algorand ? totalsOnce(state.algorand) : null; },
    // The Algorand payout addresses paid in the window, with their endpoints' hosts (GET /api/trust/payments?network=algorand).
    async sellersAlgorand({ waitMs = 0, limit } = {}) { await fresh(waitMs); return state.algorand ? sellersOf(state.algorand, state.algorandInfo, { limit }) : null; },
    // X Layer's payout addresses look like Base's: lookup() and loaded() take the offer's network to tell them apart.
    async totalsXlayer({ waitMs = 0 } = {}) { await fresh(waitMs); return state.xlayer ? totalsOnce(state.xlayer) : null; },
    // The X Layer payout addresses paid in the window, with their endpoints' hosts (GET /api/trust/payments?network=xlayer).
    async sellersXlayer({ waitMs = 0, limit } = {}) { await fresh(waitMs); return state.xlayer ? sellersOf(state.xlayer, state.xlayerInfo, { limit }) : null; },
    // Monad's payout addresses look like Base's too: lookup() and loaded() take the offer's network.
    async totalsMonad({ waitMs = 0 } = {}) { await fresh(waitMs); return state.monad ? totalsOnce(state.monad) : null; },
    // The Monad payout addresses paid in the window, with their endpoints' hosts (GET /api/trust/payments?network=monad).
    async sellersMonad({ waitMs = 0, limit } = {}) { await fresh(waitMs); return state.monad ? sellersOf(state.monad, state.monadInfo, { limit }) : null; },
    // Polygon, Arbitrum, Avalanche and Optimism (lib/onchain-payments-evm.js), by key: totals for /api/trust/summary, sellers for
    // GET /api/trust/payments?network=<key>.
    async totalsEvm(key, { waitMs = 0 } = {}) { await fresh(waitMs); return state.evm[key] ? totalsOnce(state.evm[key]) : null; },
    async sellersEvm(key, { waitMs = 0, limit } = {}) { await fresh(waitMs); return state.evm[key] ? sellersOf(state.evm[key], state.evmInfo[key], { limit }) : null; },
    // Whether the counts for this payout address's network are loaded (Base without an address): lookup's null then
    // means the payout address isn't watched (or not for a full day).
    loaded: (payTo, network) => Boolean(payTo ? dataFor(payTo, network) : state.data),
    // The window for a payout address the Trust Index knows by fingerprint (network, fingerprint), or null.
    async byFingerprint(network, fp, { waitMs = 0 } = {}) { await fresh(waitMs); return byFingerprint(network, fp); },
    // Jev's answer on whether a few operators drive this window's traffic (null when off or too little traffic).
    judgeDemand: (w) => (demand?.enabled ? demand.judge(w) : Promise.resolve(null)),
  };
}

module.exports = { BASE, USDC, TRANSFER, AUTH_USED, PERMIT2_PROXIES, PROXY_SETTLED, PUBLIC_RPC, ARCHIVE_SAFE, OWN_PAYERS, WIDE_SELLERS, RETURN_DAYS, mergePayTos, collect, dayCoverage, windowOf, demandOf, totalsOf, sellersOf, paidBackNote, returningOf, returningNote, createOnchainPayments, EVM_KEYS, EVM_NETWORKS };
