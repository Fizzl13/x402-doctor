'use strict';

// The live seller list: which Solana sellers a fizzl-limits v3 policy may pay right now (programs/fizzl-limits).
//
// The daily Trust Index scan tests every x402 endpoint. This module turns those tests into a list of payout addresses,
// and the list into one Merkle root. An updater publishes that root on chain; every agent whose owner follows the list
// can then pay a seller only while it is on it, and the program refuses the rest, also when the agent's key is stolen.
//
// The rule, per payout address:
//   on     at least enter_days good days, enter_ratio of all tested days good, and the last test good
//   stays  through one or two failed days: a seller drops only after drop_after failed days in a row
//   back   after a repair the first good test puts it back; no new waiting time (the daily scan does that by itself,
//          `--retest <address>` does it right away)
//   off    not tested for max_unseen_days; at once when the address itself is on the OFAC list
//   new    every address starts from zero, also a new one at a known seller: that is what a hijacked seller looks like
//
// A day, per payout address:
//   - only the Solana option counts: an endpoint that is payable on Base but not on Solana failed, one that stopped
//     offering Solana too, and so did an address that no endpoint in the index pays any more
//   - endpoints count per host, and one good host makes a good day (good: at least good_share of its tested endpoints).
//     Anyone can publish an endpoint that names somebody else's payout address, so a stranger's broken endpoint must
//     not count against a seller. For the same reason only hosts that have worked for enter_days can make a failed day,
//     as long as the seller has one, and none of them was left untested that day
//   - a day without a test (rate limits, an outage on our side) is neither good nor bad
//
// The index keeps 30 days and doesn't say per day which network was payable, so the list file carries its own memory
// (`state`): per address its first day, its days, and whether it was ever admitted. The first list ever (no previous
// file) takes the past days from the endpoints' history, which can't tell a Solana option added last week from an old
// one; `since` says when that was. Everything else is in published files (the trust-data branch).
const crypto = require('node:crypto');
const { address, getAddressEncoder, getProgramDerivedAddress } = require('@solana/kit');
const { burnAddress, isSolanaAddress } = require('./networks');

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

const RULE = { enter_days: 7, enter_ratio: 0.9, drop_after: 3, max_unseen_days: 7, good_share: 0.5, window_days: 30, forget_days: 90 };
const MAX_SELLERS = 65_536; // a proof of 16 steps, the program's longest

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

// One more day for one address. s: { on, been, h } with h its days so far, oldest first ('+' good, 'r' good at a retest,
// '-' failed, ' ' not tested). Whether it was ever admitted (been) is kept, not recomputed: h only holds window_days.
const GOOD = new Set(['+', 'r']);
function step(s, day, rule = RULE) {
  const h = (s.h + day).slice(-rule.window_days);
  const tested = h.replaceAll(' ', '');
  const good = [...tested].filter((c) => GOOD.has(c)).length;
  const failed = tested.length - tested.replace(/-+$/, '').length;
  const untested = h.length - h.trimEnd().length;
  let { on, been } = s;
  if (GOOD.has(day)) { if (been || (good >= rule.enter_days && good / tested.length >= rule.enter_ratio)) { on = true; been = true; } }
  else if (day === '-' ? failed >= rule.drop_after : untested >= rule.max_unseen_days) on = false;
  const reason = on ? null
    : !tested.length ? 'not_tested'
      : untested >= rule.max_unseen_days ? 'not_tested_lately'
        : been ? 'failing'
          : failed ? 'failing_before_entry' : 'too_new';
  return { on, been, h, reason, good_days: good, tested_days: tested.length, failed_in_a_row: failed, untested_days: untested };
}
const standing = (days, rule = RULE) => [...days].reduce((s, d) => step(s, d, rule), { on: false, been: false, h: '', reason: 'not_tested' });

const HOW_BACK = {
  failing: 'Repair the Solana option of the endpoints: the first good test puts the seller back.',
  failing_before_entry: 'Repair the Solana option of the endpoints; the seller joins once it has enough good days.',
  too_new: 'Nothing to repair: it joins once it has enough good days.',
  not_tested: 'The scan has not tested it since this payout address appeared.',
  not_tested_lately: 'The scan could not test it lately: the first good test puts it back.',
  payto_sanctioned: 'The payout address is on the OFAC SDN list.',
  ambiguous_address: 'The index cannot tell this address from another one with the same fingerprint.',
};

// What today's test says about an endpoint's Solana option: true, false, or null (no test today).
const UNTESTED = new Set(['rate_limited', 'needs_input', 'not_checked']);
function solanaToday(r) {
  if (!r.h || r.h.endsWith('-') || UNTESTED.has(r.last?.verdict)) return null;
  return (r.last?.verdict === 'go' || r.last?.verdict === 'caution') && (r.last.networks || []).includes(SOLANA);
}
// The same for an earlier day, for the first list only. An endpoint that is up today without a payable Solana option
// proves nothing about its past.
function solanaBefore(r, i, day) {
  if (r.pt.c?.includes(SOLANA) && day < r.pt.s) return null;
  const c = String(r.h || '')[i];
  if (c === 'n' || c === 'x') return false;
  if (c !== 'g' && c !== 'c') return null;
  const up = r.last?.verdict === 'go' || r.last?.verdict === 'caution';
  return up && !(r.last.networks || []).includes(SOLANA) ? null : true;
}

const hostOf = (url) => { try { return new URL(url).host; } catch { return ''; } };
const provenHost = (list, rule) => list.some((r) => (String(r.h || '').match(/[gc]/g) || []).length >= rule.enter_days);

// One day of one address, from its endpoints per host. `test` gives true, false or null per endpoint.
function dayOf(hosts, test, rule = RULE) {
  const all = [...hosts.values()].map((list) => {
    const t = list.map(test).filter((x) => x !== null);
    return { proven: provenHost(list, rule), result: t.length ? t.filter(Boolean).length / t.length >= rule.good_share : null };
  });
  if (all.some((h) => h.result === true)) return '+';
  const known = all.some((h) => h.proven) ? all.filter((h) => h.proven) : all;
  return known.length && known.every((h) => h.result === false) ? '-' : ' ';
}

// The index names payout addresses by fingerprint (40 bits). Fingerprint -> address, for the published addresses and the
// ones in the state. Two addresses with one fingerprint can be made on purpose: the one known first keeps it, so nobody
// can push a seller off with a look-alike. Two that turn up on the same day: neither.
function byFingerprint(payTos, state = {}) {
  const map = new Map(), ambiguous = [];
  const all = new Set([...Object.keys(state), ...Object.keys(payTos || {})]);
  for (const a of [...all].sort((x, y) => ((state[x]?.first || '9') < (state[y]?.first || '9') ? -1 : (state[x]?.first || '9') > (state[y]?.first || '9') ? 1 : x < y ? -1 : 1))) {
    if (!isSolanaAddress(a) || burnAddress(a)) continue;
    const f = fingerprint(a), other = map.get(f);
    if (!map.has(f)) map.set(f, a);
    else if (other && (state[other]?.first || '') === (state[a]?.first || '')) { map.set(f, null); ambiguous.push(other, a); }
    else ambiguous.push(a);
  }
  return { map, ambiguous };
}

function endpointsPerAddress(entries, map) {
  const out = new Map();
  for (const r of entries) {
    const a = r?.p === 'mpp' ? null : map.get(r?.pt?.a?.[SOLANA]);
    if (!a) continue;
    if (!out.has(a)) out.set(a, new Map());
    const host = hostOf(r.url);
    const hosts = out.get(a);
    if (!hosts.has(host)) hosts.set(host, []);
    hosts.get(host).push(r);
  }
  return out;
}

// entries: iterable of the index's resources; days: the index's days; payTos: paytos-solana.json's pay_tos; previous:
// yesterday's list file (null only for the first list ever); retested: addresses that passed a test after today's scan;
// screen(address): true when it is on the sanctions list. Returns the list file's content; the same input always gives
// the same root, also when a day is built twice.
async function buildSellerList({ entries, days, payTos, previous = null, retested = [], screen, mint = USDC_MINT, rule = RULE, now = new Date() }) {
  if (typeof screen !== 'function') throw new Error('no sanctions check: no list');
  if (previous && !previous.state) throw new Error('the previous list has no state');
  const today = days[days.length - 1];
  if (previous && previous.index_day > today) throw new Error(`the previous list is of ${previous.index_day}, newer than the index (${today})`);
  const old = previous?.state || {};
  const again = previous?.index_day === today; // built before today: start from the state before today
  const missed = previous ? days.filter((d) => d > previous.index_day && d < today).length : 0;
  const { map, ambiguous } = byFingerprint(payTos, old);
  const sellers = endpointsPerAddress(entries, map);
  const good = new Set(retested);

  const on = [], off = [], state = {};
  for (const a of [...new Set([...sellers.keys(), ...Object.keys(old).filter((x) => map.get(fingerprint(x)) === x)])].sort()) {
    const hosts = sellers.get(a) || new Map();
    const was = old[a];
    let before;
    if (was) {
      before = again ? { on: was.before[0], been: was.before[1], h: was.h.slice(0, -1) } : { on: was.on, been: was.been, h: was.h };
      for (let i = 0; i < missed; i++) before = step(before, ' ', rule);
    } else {
      before = { on: false, been: false, h: '' };
      if (!previous) for (let i = 0; i < days.length - 1; i++) before = step(before, dayOf(hosts, (r) => solanaBefore(r, i, days[i]), rule), rule);
    }
    const kept = again && was?.h.endsWith('r');
    const line = good.has(a) || kept ? 'r' : hosts.size ? dayOf(hosts, solanaToday, rule) : '-';
    const st = step(before, line, rule);
    const last = GOOD.has(line) ? today : was?.good || null;
    const first = was?.first || (previous ? today : days[0]);
    if (!hosts.size && Date.parse(today) - Date.parse(last || first) > rule.forget_days * 86_400_000) continue;
    state[a] = { first, good: last, h: st.h, on: st.on, been: st.been, before: [before.on, before.been] };
    const names = [...hosts].sort((x, y) => y[1].length - x[1].length || (x[0] < y[0] ? -1 : 1)).slice(0, 3).map(([h]) => h);
    const row = { pay_to: a, token_account: await tokenAccountOf(a, mint), hosts: names, endpoints: [...hosts.values()].reduce((n, l) => n + l.length, 0),
      good_days: st.good_days, tested_days: st.tested_days, failed_in_a_row: st.failed_in_a_row, untested_days: st.untested_days };
    const stop = screen(a) ? 'payto_sanctioned' : null;
    if (st.on && !stop) on.push(row);
    else { const why = stop || st.reason; off.push({ ...row, reason: why, how_back: HOW_BACK[why] }); }
  }
  for (const a of ambiguous.sort()) off.push({ pay_to: a, reason: 'ambiguous_address', how_back: HOW_BACK.ambiguous_address });
  on.sort((x, y) => (x.token_account < y.token_account ? -1 : 1));
  if (on.length > MAX_SELLERS) throw new Error(`${on.length} sellers: more than the program's proofs can hold (${MAX_SELLERS})`);
  return {
    version: 1, network: SOLANA, mint, index_day: today, since: previous?.since || today, built: now.toISOString(), rule,
    root: rootOf(on.map((r) => r.token_account)).toString('hex'), total: on.length, sellers: on, off, state,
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
function endpointsOf(entries, payTos, payTo, { state = {}, max = 20 } = {}) {
  const { map } = byFingerprint(payTos, state);
  const hosts = endpointsPerAddress(entries, map).get(payTo);
  const failed = (r) => (solanaToday(r) === false ? 0 : 1);
  return [...(hosts?.values() || [])].flat().sort((a, b) => failed(a) - failed(b) || (a.url < b.url ? -1 : 1)).slice(0, max);
}

// A retest's results to one answer, by the rule of a day: on at least one host, at least good_share of the endpoints
// that could be tested can be paid on Solana, to this address.
function retestVerdict(results, payTo, rule = RULE) {
  const hosts = new Map();
  let good = 0, tested = 0;
  for (const r of results) {
    if (!r || UNTESTED.has(r.verdict)) continue;
    const ok = (r.verdict === 'go' || r.verdict === 'caution') && (r.networks || []).includes(SOLANA) && r.sol_pay_tos?.length === 1 && r.sol_pay_tos[0] === payTo;
    tested++;
    if (ok) good++;
    const h = hostOf(r.url), n = hosts.get(h) || [0, 0];
    hosts.set(h, [n[0] + ok, n[1] + 1]);
  }
  return { good, tested, ok: [...hosts.values()].some(([g, t]) => g / t >= rule.good_share) };
}

module.exports = { step, byFingerprint, endpointsOf, retestVerdict, buildSellerList, proofFor, standing, tokenAccountOf, rootOf, proofOf, leafOf, nodeOf, RULE, MAX_SELLERS, SOLANA, USDC_MINT };
