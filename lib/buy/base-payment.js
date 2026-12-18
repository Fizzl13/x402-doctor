// Which Base transaction paid this purchase? A seller's PAYMENT-RESPONSE header is the seller's own word: a seller can
// send none, or name any transaction (one that never happened, or an earlier payment of the same wallet that already
// has a record). So before Fizzl Buy writes an on-chain record of a purchase it paid on Base
// (lib/buy/attest-hook.js basePurchaseOf), it looks the payment up itself: the inkoper signed an EIP-3009
// authorization with its own nonce (the payment header of that very request, lib/spot-wallet.js paymentScope), and
// USDC emits AuthorizationUsed(wallet, nonce) in the one transaction that settled exactly that authorization. A
// transaction with that event is this payment (to the seller and amount the inkoper signed), and nothing else is.
'use strict';

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
// keccak256("AuthorizationUsed(address,bytes32)")
const AUTHORIZATION_USED = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
// mainnet.base.org refuses eth_getLogs ("request limit reached"); the public node serves logs for about the last
// 9,000 blocks without a key (lib/onchain-payments.js). BASE_LOGS_RPC_URL can name another node that serves logs.
const DEFAULT_RPC = 'https://base-rpc.publicnode.com';
// Base makes a block every 0.2 s (since 5 Nov 2026): 3,000 blocks is the last 10 minutes before the first look,
// and the window stays put while the lookup waits, so it ends well inside what the public node serves.
const LOOKBACK_BLOCKS = 3000;
// A seller may settle a little after it answers (or on purpose late, while the authorization is valid), and a
// public RPC may be a block behind the facilitator's node. After these, a look a minute until the authorization
// has expired (validBefore) and SETTLE_MARGIN_MS more, at most MAX_WAIT_MS after the first look.
const WAITS_MS = [0, 5000, 20000, 60000];
const EVERY_MS = 60000;
const SETTLE_MARGIN_MS = 30000;
const MAX_WAIT_MS = 10 * 60 * 1000;

const HEX32 = /^0x[0-9a-f]{64}$/;
const HEX20 = /^0x[0-9a-f]{40}$/;

// The payer, payee, value, nonce and validBefore (unix seconds) of an x402 "exact" EVM payment header (v1 X-PAYMENT
// or v2 PAYMENT-SIGNATURE, base64 JSON), or null when it is not an EIP-3009 authorization.
function authorizationOf(header) {
  try {
    const a = JSON.parse(Buffer.from(String(header?.value ?? header ?? ''), 'base64').toString('utf8'))?.payload?.authorization;
    const from = String(a?.from || '').toLowerCase();
    const to = String(a?.to || '').toLowerCase();
    const nonce = String(a?.nonce || '').toLowerCase();
    if (!HEX20.test(from) || !HEX32.test(nonce)) return null;
    const value = /^\d{1,30}$/.test(String(a?.value ?? '')) ? String(a.value) : null;
    const validBefore = /^\d{1,15}$/.test(String(a?.validBefore ?? '')) ? Number(a.validBefore) : null;
    return { from, to: HEX20.test(to) ? to : null, value, nonce, validBefore };
  } catch {
    return null;
  }
}

async function rpcCall(method, params, { rpcUrl, fetchImpl, timeoutMs }) {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await res.json();
  if (j?.error || j?.result === undefined) throw new Error(j?.error?.message || `no answer to ${method} (HTTP ${res.status})`);
  return j.result;
}

// The hash of the transaction that settled the authorization (from, nonce) in USDC on Base, or null when there is none
// once the authorization has expired (validBefore, unix seconds; the seller can no longer settle it), or after
// MAX_WAIT_MS. Throws only when Base could not be read at all, so the caller can tell "not paid" from "not known".
async function findPayment(from, nonce, { validBefore = null, rpcUrl = DEFAULT_RPC, fetchImpl = globalThis.fetch, timeoutMs = 10000, waits = WAITS_MS, every = EVERY_MS, margin = SETTLE_MARGIN_MS, maxWait = MAX_WAIT_MS, blocks = LOOKBACK_BLOCKS, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  from = String(from || '').toLowerCase();
  nonce = String(nonce || '').toLowerCase();
  if (!HEX20.test(from) || !HEX32.test(nonce)) return null;
  const opts = { rpcUrl, fetchImpl, timeoutMs };
  const topicFrom = `0x${'0'.repeat(24)}${from.slice(2)}`;
  const start = now();
  const until = Math.min(start + maxWait, Number.isFinite(validBefore) ? validBefore * 1000 + margin : start);
  let fromBlock = null;
  let answered = false;
  let lastErr = null;
  for (let i = 0; ; i += 1) {
    const ms = i < waits.length ? waits[i] : every;
    if (i > 0 && i >= waits.length && now() + ms > until + every) break;
    if (ms) await wait(ms);
    try {
      if (fromBlock === null) {
        const head = BigInt(await rpcCall('eth_blockNumber', [], opts));
        fromBlock = `0x${(head > BigInt(blocks) ? head - BigInt(blocks) : 0n).toString(16)}`;
      }
      const logs = await rpcCall('eth_getLogs', [{ address: USDC, fromBlock, toBlock: 'latest', topics: [AUTHORIZATION_USED, topicFrom, nonce] }], opts);
      answered = true;
      // Logs exist only for transactions that succeeded; USDC itself refuses a nonce used twice.
      const hit = (Array.isArray(logs) ? logs : []).find((l) => String(l.address).toLowerCase() === USDC && String(l.topics?.[0]).toLowerCase() === AUTHORIZATION_USED
        && String(l.topics?.[1]).toLowerCase() === topicFrom && String(l.topics?.[2]).toLowerCase() === nonce && !l.removed);
      if (hit && HEX32.test(String(hit.transactionHash).toLowerCase())) return String(hit.transactionHash).toLowerCase();
    } catch (err) {
      lastErr = err;
    }
    if (i + 1 >= waits.length && now() >= until) break;
  }
  if (!answered && lastErr) throw lastErr;
  return null;
}

module.exports = { authorizationOf, findPayment, USDC, AUTHORIZATION_USED, DEFAULT_RPC };
