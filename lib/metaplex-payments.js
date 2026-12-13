'use strict';

// Payments by Metaplex agents through Fizzl's Solana facilitator, counted from the chain.
//
// Our facilitator pays the network fee of every Solana x402 payment it settles, so each one is a transaction whose
// fee payer is our fee-payer address. A Metaplex agent pays from its own wallet (the asset signer of its Core asset)
// through Core's ExecuteV1 (instruction byte 31), which runs a token transferChecked inside it. This module lists the
// fee payer's transactions and keeps those that have both. On 13 Dec 2026 that finds the two mainnet payments of
// 12 Dec (2q8Jq8aU… 09:59 UTC and 3NTVr5eq… 14:34 UTC) and nothing else.
const { getBase58Encoder } = require('@solana/kit');

const CORE_PROGRAM = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
const EXECUTE_V1 = 31;
const FEE_PAYER = 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const base58 = getBase58Encoder();

// One parsed transaction -> the agent payment in it, or null.
function agentPaymentOf(signature, tx, feePayer = FEE_PAYER) {
  if (!tx || tx.meta?.err) return null;
  const keys = tx.transaction?.message?.accountKeys || [];
  const payerKey = typeof keys[0] === 'string' ? keys[0] : keys[0]?.pubkey;
  if (payerKey !== feePayer) return null;
  const execute = (tx.transaction.message.instructions || []).some((ix) => {
    if (ix.programId !== CORE_PROGRAM || typeof ix.data !== 'string') return false;
    try {
      return base58.encode(ix.data)[0] === EXECUTE_V1;
    } catch {
      return false;
    }
  });
  if (!execute) return null;
  const transfer = (tx.meta?.innerInstructions || []).flatMap((x) => x.instructions || []).find((i) => i.parsed?.type === 'transferChecked');
  if (!transfer) return null;
  const info = transfer.parsed.info || {};
  return {
    tx: signature,
    at: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
    agent_wallet: info.authority || null,
    to: info.destination || null,
    mint: info.mint || null,
    amount: info.tokenAmount?.uiAmountString ?? null,
  };
}

function createMetaplexPayments({ env = process.env, fetchImpl = globalThis.fetch, cacheMs = 10 * 60 * 1000, maxScan = 500, pauseMs = 120 } = {}) {
  const rpcUrl = env.METAPLEX_COUNT_RPC_URL || env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  const feePayer = env.METAPLEX_COUNT_FEE_PAYER || FEE_PAYER;
  const seen = new Map(); // signature -> payment or null (checked)
  let cache = { at: 0, value: null };
  let running = null;

  async function call(method, params) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15000) });
      const body = await res.json().catch(() => ({}));
      if (body.result !== undefined && !body.error) return body.result;
      await new Promise((ok) => setTimeout(ok, 500 * (attempt + 1))); // public RPCs rate-limit: back off
    }
    throw new Error(`${method} failed`);
  }

  async function refresh() {
    const sigs = await call('getSignaturesForAddress', [feePayer, { limit: Math.min(maxScan, 1000) }]);
    for (const s of sigs) {
      if (seen.has(s.signature)) continue;
      if (s.err) { seen.set(s.signature, null); continue; }
      const tx = await call('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]).catch(() => undefined);
      if (tx === undefined) continue; // not readable now: try again next time
      seen.set(s.signature, agentPaymentOf(s.signature, tx, feePayer));
      if (pauseMs) await new Promise((ok) => setTimeout(ok, pauseMs));
    }
    const payments = [...seen.values()].filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const usdc = payments.filter((p) => p.mint === USDC).reduce((sum, p) => sum + Number(p.amount || 0), 0);
    return {
      payments: payments.length,
      agents: new Set(payments.map((p) => p.agent_wallet)).size,
      usdc: Math.round(usdc * 1e6) / 1e6,
      latest: payments.slice(0, 10),
      fee_payer: feePayer,
      scanned: seen.size,
      read_at: new Date().toISOString(),
    };
  }

  async function summary() {
    if (cache.value && Date.now() - cache.at < cacheMs) return cache.value;
    if (!running) running = refresh().then((v) => { cache = { at: Date.now(), value: v }; return v; }).finally(() => { running = null; });
    return running;
  }

  return { summary };
}

module.exports = { createMetaplexPayments, agentPaymentOf, CORE_PROGRAM, EXECUTE_V1, FEE_PAYER };
