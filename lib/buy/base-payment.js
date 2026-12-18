// Did the inkoper's wallet really pay on Base? A seller's PAYMENT-RESPONSE header is the seller's own word: a seller
// can send one without ever being paid. Before Fizzl Buy writes an on-chain record of a purchase it paid on Base
// (lib/buy/attest-hook.js basePurchaseOf), the transaction is read back from Base: it must have succeeded and moved
// USDC out of the inkoper's own wallet. Anything else (not found, failed, another token, another sender, an RPC error)
// is no proof, and no record is written.
'use strict';

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const DEFAULT_RPC = 'https://mainnet.base.org';

const topicAddress = (t) => (typeof t === 'string' && t.length === 66 ? `0x${t.slice(26)}`.toLowerCase() : null);

// true when tx succeeded and has a USDC Transfer from wallet. Never throws.
async function paidFromWallet(tx, wallet, { rpcUrl = DEFAULT_RPC, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  if (!/^0x[0-9a-f]{64}$/i.test(String(tx || '')) || !/^0x[0-9a-f]{40}$/i.test(String(wallet || ''))) return false;
  try {
    const res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [tx] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const receipt = (await res.json())?.result;
    if (!receipt || receipt.status !== '0x1') return false;
    const from = wallet.toLowerCase();
    return (receipt.logs || []).some((l) => String(l.address).toLowerCase() === USDC && l.topics?.[0] === TRANSFER && topicAddress(l.topics[1]) === from);
  } catch {
    return false;
  }
}

module.exports = { paidFromWallet, USDC, DEFAULT_RPC };
