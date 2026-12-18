// The inkoper's own on-chain record of each seller (BUY_ONCHAIN_RECORD=on): the x402-purchase attestations on the
// Solana Attestation Service that Fizzl's issuer wrote after earlier purchases (lib/sas-attester.js, read with
// lib/sas-reputation.js), keyed by the seller's host. Before it pays, the inkoper holds back a seller whose record
// shows more paid purchases without delivery than with, the last of them within HOLD_DAYS: it does not pay that
// seller again. After HOLD_DAYS without a new failure the seller gets one more try.
//
// Strikes (lib/buy/strikes.js) do the same for six hours, in memory; this record survives restarts and anyone can
// read it on chain. Only Fizzl's issuer can write under its credential and schema, so the record is Fizzl's own
// experience with the seller, not what others claim.
//
// The record is advice on top of the other checks, never a reason to pay: when the chain can't be read, the inkoper
// goes on without it (strikes and the preflight still apply) and the pick says so.
'use strict';

const { createReputation } = require('../sas-reputation');

const HOLD_DAYS = 30;

// Why a seller is held back, or null. rec: { purchases, delivered, last_failed } (last_failed in unix seconds).
function heldReason(rec, { nowMs = Date.now(), holdDays = HOLD_DAYS } = {}) {
  if (!rec) return null;
  const failed = rec.purchases - rec.delivered;
  if (!(failed > rec.delivered)) return null;
  if (!Number.isFinite(rec.last_failed) || rec.last_failed * 1000 < nowMs - holdDays * 86400 * 1000) return null;
  const day = new Date(rec.last_failed * 1000).toISOString().slice(0, 10);
  return `on-chain record: paid ${failed} time${failed === 1 ? '' : 's'} without delivery, delivered ${rec.delivered} (last failure ${day})`;
}

function createOnchainRecord({ env = process.env, reputation = null, now = () => Date.now(), holdDays = HOLD_DAYS, log = console } = {}) {
  if (env.BUY_ONCHAIN_RECORD !== 'on') return { enabled: false, load: async () => null };
  const rep = reputation || createReputation({ env });
  // One snapshot per pick or purchase: { record(host), held(host), source } or { error } when the chain can't be read.
  async function load() {
    let all;
    try {
      all = await rep.sellers();
    } catch (err) {
      log.warn?.(`[buy] on-chain record not read: ${err.message}`);
      return { error: String(err.message || err).slice(0, 200) };
    }
    if (!all || !all.configured) return { error: 'no SAS credential configured for this cluster' };
    const bySeller = new Map((all.sellers || []).map((s) => [String(s.seller).toLowerCase(), s]));
    const nowMs = now();
    const record = (host) => {
      const s = bySeller.get(String(host || '').toLowerCase());
      return s ? { purchases: s.purchases, delivered: s.delivered, last_failed: s.last_failed ?? null } : null;
    };
    return {
      cluster: all.cluster,
      record,
      held: (host) => heldReason(record(host), { nowMs, holdDays }),
    };
  }
  return { enabled: true, load };
}

module.exports = { createOnchainRecord, heldReason, HOLD_DAYS };
