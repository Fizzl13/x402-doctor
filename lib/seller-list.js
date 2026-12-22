'use strict';

// The live seller list: which Solana sellers a fizzl-limits v3 policy may pay right now (programs/fizzl-limits).
//
// The daily Trust Index scan tests every x402 endpoint. This module turns those tests into a list of payout addresses,
// and the list into one Merkle root. An updater publishes that root on chain; every agent whose owner follows the list
// can then pay a seller only while it is on it, and the program refuses the rest, also when the agent's key is stolen.
//
// The rule, per payout address (a seller's endpoints that pay the same address count together):
//   on     at least ENTER_DAYS good days, ENTER_RATIO of all tested days good, and the last test good
//   stays  through one or two failed tests: a seller drops only after DROP_AFTER failed days in a row
//   back   after a repair the first good test puts it back; no new waiting time (the daily scan does that by itself,
//          `--retest <address>` does it right away)
//   off    not tested for MAX_UNSEEN days; at once for a sanctioned or burn address
//   new address  a payout address that changed starts from zero (ENTER_DAYS): that is what a hijacked seller looks like
// A day is good when at least half of the address's endpoints tested that day could be paid. Days without a test (rate
// limits, a scan that skipped the seller, an outage on our side) count for nothing, neither good nor bad.
//
// Everything comes from published files (the trust-data branch: the index and paytos-solana.json), so anyone can
// rebuild the list and compare the root. `seen` (the first day an address was seen on a paying endpoint) is carried in
// the list file itself, because the index does not date a network that a seller added later.
const crypto = require('node:crypto');
const { address, getAddressEncoder, getProgramDerivedAddress } = require('@solana/kit');
const { burnAddress, isSolanaAddress } = require('./networks');

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

const RULE = { enter_days: 7, enter_ratio: 0.9, drop_after: 3, max_unseen_days: 7, good_day_share: 0.5 };
const MAX_SELLERS = 65_536; // a proof of 16 steps, the program's longest
const HARD_STOPS = new Set(['payto_sanctioned', 'payto_burn']);

const enc = getAddressEncoder();
const fingerprint = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 10); // as lib/payee-history.js

// --- The program's Merkle rules (lib.rs): leaf sha256(0x00 || token account), node sha256(0x01 || lower || higher),
// an odd node is carried up unchanged. ---
const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
const leafOf = (account) => sha([0], enc.encode(address(account)));
const nodeOf = (a, b) => (Buffer.compare(a, b) <= 0 ? sha([1], a, b) : sha([1], b, a));
const levelUp = (l) => Array.from({ length: Math.ceil(l.length / 2) }, (_, i) => (l[2 * i + 1] ? nodeOf(l[2 * i], l[2 * i + 1]) : l[2 * i]));

function rootOf(accounts) {
  if (!accounts.length) return Buffer.alloc(32); // an empty list is a paused list
  let l = accounts.map(leafOf);
  while (l.length > 1) l = levelUp(l);
  return l[0];
}

function proofOf(accounts, index) {
  if (!(index >= 0 && index < accounts.length)) return null;
  let l = accounts.map(leafOf);
  let i = index;
  const proof = [];
  while (l.length > 1) {
    if ((i ^ 1) < l.length) proof.push(l[i ^ 1]);
    l = levelUp(l);
    i >>= 1;
  }
  return proof;
}

// The seller's token account for the list's token: where x402's exact scheme pays on Solana.
async function tokenAccountOf(owner, mint = USDC_MINT, tokenProgram = TOKEN) {
  const [ata] = await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: [enc.encode(address(owner)), enc.encode(address(tokenProgram)), enc.encode(address(mint))] });
  return String(ata);
}

// One address's days, oldest first ('+' good, '-' failed, ' ' not tested), to where it stands after the last one.
function standing(days, rule = RULE) {
  let good = 0, tested = 0, failedInRow = 0, unseen = 0, on = false, been = false;
  for (const d of days) {
    if (d === ' ') { unseen++; if (unseen >= rule.max_unseen_days) on = false; continue; }
    unseen = 0;
    tested++;
    if (d === '+') {
      good++;
      failedInRow = 0;
      if (been || (good >= rule.enter_days && good / tested >= rule.enter_ratio)) { on = true; been = true; }
    } else {
      failedInRow++;
      if (failedInRow >= rule.drop_after) on = false;
    }
  }
  const reason = on ? null
    : tested === 0 ? 'not_tested'
      : unseen >= rule.max_unseen_days ? 'not_tested_lately'
        : been ? 'failing'
          : failedInRow ? 'failing_before_entry' : 'too_new';
  return { on, reason, good_days: good, tested_days: tested, failed_in_a_row: failedInRow, untested_days: unseen };
}

const HOW_BACK = {
  failing: 'Repair the endpoints: the first good test puts the seller back.',
  failing_before_entry: 'Repair the endpoints; the seller joins once it has enough good days.',
  too_new: 'Nothing to repair: it joins once it has enough good days.',
  not_tested: 'The scan has not tested it since this payout address appeared.',
  not_tested_lately: 'The scan could not test it lately: the first good test puts it back.',
  payto_sanctioned: 'The payout address is on the OFAC SDN list.',
  payto_burn: 'The payout address is a burn address.',
};

// entries: iterable of the index's resources; days: the index's days; payTos: paytos-solana.json's pay_tos;
// seen: { address: first day } from the previous list file; retests: { address: true | false }, a test after the last
// day. Returns the list file's content; the same input always gives the same root.
async function buildSellerList({ entries, days, payTos, seen = null, retests = {}, mint = USDC_MINT, rule = RULE, now = new Date() }) {
  // Fingerprint -> address. Two known addresses with one fingerprint (nobody can tell which is meant): neither.
  const byPrint = new Map();
  for (const a of Object.keys(payTos || {})) {
    if (!isSolanaAddress(a) || burnAddress(a)) continue;
    const f = fingerprint(a);
    byPrint.set(f, byPrint.has(f) ? null : a);
  }
  const today = days[days.length - 1];
  const sellers = new Map();
  for (const r of entries) {
    const a = byPrint.get(r?.pt?.a?.[SOLANA]);
    if (!a) continue;
    let s = sellers.get(a);
    if (!s) sellers.set(a, s = { endpoints: 0, hosts: new Map(), ok: new Uint32Array(days.length), bad: new Uint32Array(days.length), stop: null });
    s.endpoints++;
    try { const h = new URL(r.url).host; s.hosts.set(h, (s.hosts.get(h) || 0) + 1); } catch { /* no host to show */ }
    for (const c of r.last?.codes || []) if (HARD_STOPS.has(c)) s.stop = c;
    // Only days on which this address was the one being paid. pt.s is the day the payout addresses last changed (any
    // network: the index keeps one date, so a later change elsewhere also restarts the count, which errs on the safe
    // side); seen covers a seller that started offering Solana later.
    const from = [r.pt.c?.length ? r.pt.s : null, seen ? seen[a] || today : null].filter(Boolean).sort().pop() || '';
    const h = String(r.h || '');
    for (let i = 0; i < days.length; i++) {
      if (days[i] < from) continue;
      if (h[i] === 'g' || h[i] === 'c') s.ok[i]++;
      else if (h[i] === 'n' || h[i] === 'x') s.bad[i]++;
    }
  }
  const on = [], off = [], nextSeen = {};
  for (const a of [...sellers.keys()].sort()) {
    const s = sellers.get(a);
    nextSeen[a] = seen ? seen[a] || today : days[0];
    const line = Array.from(days, (_, i) => { const n = s.ok[i] + s.bad[i]; return n === 0 ? ' ' : s.ok[i] / n >= rule.good_day_share ? '+' : '-'; });
    if (typeof retests[a] === 'boolean') line.push(retests[a] ? '+' : '-');
    const st = standing(line, rule);
    const hosts = [...s.hosts].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 3).map(([h]) => h);
    const { on: listed, reason, ...numbers } = st;
    const row = { pay_to: a, token_account: await tokenAccountOf(a, mint), hosts, endpoints: s.endpoints, ...numbers };
    if (listed && !s.stop) on.push(row);
    else { const why = s.stop || reason; off.push({ ...row, reason: why, how_back: HOW_BACK[why] }); }
  }
  on.sort((x, y) => (x.token_account < y.token_account ? -1 : 1));
  if (on.length > MAX_SELLERS) throw new Error(`${on.length} sellers: more than the program's proofs can hold (${MAX_SELLERS})`);
  return {
    version: 1, network: SOLANA, mint, index_day: today, built: now.toISOString(), rule,
    root: rootOf(on.map((r) => r.token_account)).toString('hex'), total: on.length, sellers: on, off, seen: nextSeen,
  };
}

// What an agent needs to pay one seller: its token account and the proof against the list's root. null when the seller
// is not on the list.
function proofFor(list, payTo) {
  const i = list.sellers.findIndex((s) => s.pay_to === payTo || s.token_account === payTo);
  if (i < 0) return null;
  const proof = proofOf(list.sellers.map((s) => s.token_account), i);
  return { pay_to: list.sellers[i].pay_to, token_account: list.sellers[i].token_account, root: list.root, proof: proof.map((p) => p.toString('hex')) };
}

// The endpoints that pay one address, the ones that failed last first, at most `max`: what a retest asks.
function endpointsOf(entries, payTos, payTo, max = 20) {
  if (!payTos?.[payTo]) return [];
  const f = fingerprint(payTo);
  if (Object.keys(payTos).filter((a) => fingerprint(a) === f).length !== 1) return [];
  const failed = (r) => (/[nx]-*$/.test(String(r.h || '')) ? 0 : 1);
  return entries.filter((r) => r?.pt?.a?.[SOLANA] === f && r.p !== 'mpp').sort((a, b) => failed(a) - failed(b) || (a.url < b.url ? -1 : 1)).slice(0, max);
}

// A retest's results to one answer, by the rule of a scan day: at least half of the endpoints that could be tested can
// be paid, and still pay this address. An endpoint that now pays someone else failed. ok null: nothing could be tested.
function retestVerdict(results, payTo, rule = RULE) {
  let good = 0, tested = 0;
  for (const r of results) {
    if (!r || ['rate_limited', 'needs_input', 'not_checked'].includes(r.verdict)) continue;
    tested++;
    if ((r.verdict === 'go' || r.verdict === 'caution') && r.sol_pay_tos?.length === 1 && r.sol_pay_tos[0] === payTo) good++;
  }
  return { good, tested, ok: tested ? good / tested >= rule.good_day_share : null };
}

module.exports = { endpointsOf, retestVerdict, buildSellerList, proofFor, standing, tokenAccountOf, rootOf, proofOf, leafOf, nodeOf, RULE, MAX_SELLERS, SOLANA, USDC_MINT };
