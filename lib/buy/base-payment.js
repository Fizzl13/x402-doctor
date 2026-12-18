// Which Base transaction paid this purchase? A seller's PAYMENT-RESPONSE header is the seller's own word: a seller can
// send none, or name any transaction (one that never happened, or an earlier payment of the same wallet that already
// has a record). So before Fizzl Buy writes an on-chain record of a purchase it paid on Base
// (lib/buy/attest-hook.js basePurchaseOf), it looks the payment up itself: the inkoper signed an EIP-3009
// authorization with its own nonce (the payment header it sent, lib/spot-wallet.js paymentFor), and USDC emits
// AuthorizationUsed(wallet, nonce) in the one transaction that settled exactly that authorization. A transaction
// with that event is this payment (to the seller and amount the inkoper signed), and nothing else is.
'use strict';

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
// keccak256("AuthorizationUsed(address,bytes32)")
const AUTHORIZATION_USED = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const DEFAULT_RPC = 'https://mainnet.base.org';
// Base makes a block every 2 s: 1800 blocks is the last hour, ample for a payment made seconds ago.
const LOOKBACK_BLOCKS = 1800;
// A seller may settle a little after it answers, and a public RPC may be a block behind the facilitator's node.
const WAITS_MS = [0, 5000, 20000, 60000];

const HEX32 = /^0x[0-9a-f]{64}$/;
const HEX20 = /^0x[0-9a-f]{40}$/;

// The payer and nonce of an x402 "exact" EVM payment header (v1 X-PAYMENT or v2 PAYMENT-SIGNATURE, base64 JSON), or
// null when it is not an EIP-3009 authorization.
function authorizationOf(header) {
  try {
    const a = JSON.parse(Buffer.from(String(header?.value ?? header ?? ''), 'base64').toString('utf8'))?.payload?.authorization;
    const from = String(a?.from || '').toLowerCase();
    const nonce = String(a?.nonce || '').toLowerCase();
    return HEX20.test(from) && HEX32.test(nonce) ? { from, nonce } : null;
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
// after the last wait (the seller never settled: the inkoper was not paid out). Throws only when Base could not be read
// at all, so the caller can tell "not paid" from "not known".
async function findPayment(from, nonce, { rpcUrl = DEFAULT_RPC, fetchImpl = globalThis.fetch, timeoutMs = 10000, waits = WAITS_MS, blocks = LOOKBACK_BLOCKS, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  from = String(from || '').toLowerCase();
  nonce = String(nonce || '').toLowerCase();
  if (!HEX20.test(from) || !HEX32.test(nonce)) return null;
  const opts = { rpcUrl, fetchImpl, timeoutMs };
  const topicFrom = `0x${'0'.repeat(24)}${from.slice(2)}`;
  let answered = false;
  let lastErr = null;
  for (const ms of waits) {
    if (ms) await wait(ms);
    try {
      const head = BigInt(await rpcCall('eth_blockNumber', [], opts));
      const fromBlock = `0x${(head > BigInt(blocks) ? head - BigInt(blocks) : 0n).toString(16)}`;
      const logs = await rpcCall('eth_getLogs', [{ address: USDC, fromBlock, toBlock: 'latest', topics: [AUTHORIZATION_USED, topicFrom, nonce] }], opts);
      answered = true;
      // Logs exist only for transactions that succeeded; USDC itself refuses a nonce used twice.
      const hit = (Array.isArray(logs) ? logs : []).find((l) => String(l.address).toLowerCase() === USDC && String(l.topics?.[0]).toLowerCase() === AUTHORIZATION_USED
        && String(l.topics?.[1]).toLowerCase() === topicFrom && String(l.topics?.[2]).toLowerCase() === nonce && !l.removed);
      if (hit && HEX32.test(String(hit.transactionHash).toLowerCase())) return String(hit.transactionHash).toLowerCase();
    } catch (err) {
      lastErr = err;
    }
  }
  if (!answered && lastErr) throw lastErr;
  return null;
}

module.exports = { authorizationOf, findPayment, USDC, AUTHORIZATION_USED, DEFAULT_RPC };
