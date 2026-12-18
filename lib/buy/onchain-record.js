// The inkoper's own on-chain record of each seller (BUY_ONCHAIN_RECORD=on): the x402-purchase attestations on the
// Solana Attestation Service that Fizzl's issuer wrote after the inkoper paid a seller on Base, delivered or not
// (SAS_ATTEST_BASE=on: buy-server.js, lib/buy/attest-hook.js basePurchaseOf, each payment read back from Base first),
// read with lib/sas-reputation.js and keyed by the seller's host. Only records of that network count (network, default
// eip155:8453): delivered and failed then come from the same purchases. Records of purchases agents paid Fizzl on
// Solana are about the agent's payment, not the inkoper's, and don't count here.
//
// Before it pays, the inkoper holds back a seller whose record shows at least MIN_FAILED paid purchases without
// delivery and more of those than delivered ones, the last within HOLD_DAYS: it is not paid again. A single failure is
// left to the strikes (lib/buy/strikes.js: six hours, in memory). After HOLD_DAYS without a new failure the seller gets
// another try. Only Fizzl's issuer can write under its credential and schema, so the record is Fizzl's own experience.
//
// The record is advice on top of the other checks, never a reason to pay: when the chain can't be read in time, the
// inkoper goes on without it (strikes and the preflight still apply) and the pick says so. A failed read is remembered
// for FAIL_MS, and reads at the same time share one call, so a slow or limiting RPC doesn't slow every purchase.
'use strict';

const { createReputation } = require('../sas-reputation');

const HOLD_DAYS = 30;
const MIN_FAILED = 2;
const FAIL_MS = 60 * 1000;
const READ_TIMEOUT_MS = 5000;
const MAX_HOST = 100; // the attester clips seller to 100 characters (lib/buy/attest-hook.js)

// Why a seller is held back, or null. rec: { purchases, delivered, last_failed } (last_failed in unix seconds).
function heldReason(rec, { nowMs = Date.now(), holdDays = HOLD_DAYS, minFailed = MIN_FAILED } = {}) {
  if (!rec) return null;
  const failed = rec.purchases - rec.delivered;
  if (failed < minFailed || !(failed > rec.delivered)) return null;
  if (!Number.isFinite(rec.last_failed) || rec.last_failed * 1000 < nowMs - holdDays * 86400 * 1000) return null;
  const day = new Date(rec.last_failed * 1000).toISOString().slice(0, 10);
  return `on-chain record: paid ${failed} times without delivery, delivered ${rec.delivered} (last failure ${day})`;
}

function createOnchainRecord({ env = process.env, reputation = null, now = () => Date.now(), holdDays = HOLD_DAYS, minFailed = MIN_FAILED, failMs = FAIL_MS, timeoutMs = READ_TIMEOUT_MS, log = console } = {}) {
  if (env.BUY_ONCHAIN_RECORD !== 'on') return { enabled: false, load: async () => null };
  // The reader defaults to devnet; a mainnet credential read on devnet finds nothing and would hold nobody without a
  // word. So the cluster must be named.
  if (!env.SAS_CLUSTER) {
    log.warn?.('[buy] BUY_ONCHAIN_RECORD=on needs SAS_CLUSTER (and SAS_RPC_URL, SAS_CREDENTIAL, SAS_SCHEMA for mainnet): left off');
    return { enabled: false, load: async () => null };
  }
  const network = env.BUY_ONCHAIN_NETWORK || 'eip155:8453';
  const rep = reputation || createReputation({ env });
  let inflight = null;
  let failed = null; // { at, error }

  async function read() {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs); });
    try {
      return await Promise.race([rep.sellers(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // One snapshot per pick or purchase: { cluster, network, record(host), held(host) } or { error }.
  async function load() {
    if (failed && now() - failed.at < failMs) return { error: failed.error };
    if (!inflight) inflight = read().finally(() => { inflight = null; });
    let all;
    try {
      all = await inflight;
    } catch (err) {
      const error = String(err.message || err).slice(0, 200);
      failed = { at: now(), error };
      log.warn?.(`[buy] on-chain record not read: ${error}`);
      return { error };
    }
    failed = null;
    if (!all || !all.configured) return { error: 'no SAS credential configured for this cluster' };
    const bySeller = new Map((all.sellers || []).map((s) => [String(s.seller).toLowerCase(), s]));
    const nowMs = now();
    const record = (host) => {
      const s = bySeller.get(String(host || '').toLowerCase().slice(0, MAX_HOST));
      const n = s?.networks?.[network];
      return n ? { purchases: n.purchases, delivered: n.delivered, last_failed: n.last_failed ?? null } : null;
    };
    return {
      cluster: all.cluster,
      network,
      record,
      held: (host) => heldReason(record(host), { nowMs, holdDays, minFailed }),
    };
  }
  return { enabled: true, load };
}

module.exports = { createOnchainRecord, heldReason, HOLD_DAYS, MIN_FAILED, FAIL_MS };
