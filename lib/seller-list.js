'use strict';

// The live seller list: which sellers an agent may pay right now. One list per chain: Solana (programs/fizzl-limits, a v3
// policy) and X Layer (contracts/agent-vault). The rule is the same; `chain` below holds what differs.
//
// The daily Trust Index scan tests every x402 endpoint. This module turns those tests into a list of payout addresses,
// and the list into one Merkle root. An updater publishes that root on chain; every agent whose owner follows the list
// can then pay a seller only while it is on it, and the chain refuses the rest, also when the agent's key is stolen.
//
// The rule, per payout address:
//   on     at least enter_days good days, enter_ratio of all tested days good, and the last test good
//   stays  through one or two failed days: a seller drops only after drop_after failed days in a row
//   back   after a repair the first good test puts it back; no new waiting time (the daily scan does that by itself,
//          `--retest <address>` does it right away)
//   off    max_unseen_days without a good test, whatever the reason; at once when the address is on the OFAC list or in
//          lib/seller-list-blocked.json
//   new    every address starts from zero, also a new one at a known seller: that is what a hijacked seller looks like
//
// A day, per payout address:
//   - only the option on the list's own chain counts. For Solana: an endpoint that is payable on Base but not on Solana
//     failed, one that stopped offering Solana too, and so did an address that no endpoint in the index pays any more
//   - endpoints count per host, and one good host makes a good day (good: at least good_share of its tested endpoints).
//     Anyone can publish an endpoint that names somebody else's payout address, so a stranger's broken endpoint must
//     not count against a seller. For the same reason only hosts that have worked for enter_days can make a failed day,
//     as long as the seller has one, and none of them was left untested that day
//   - on a host with a good endpoint two kinds count for nothing: one that could not be paid in its last drop_after
//     tests (a renamed route stays in catalogues for weeks), and one that works but no longer offers Solana
//   - a day without a test (rate limits, an outage on our side) is neither good nor bad
//
// The index keeps 30 days and doesn't say per day which network was payable, so the list file carries its own memory
// (`state`): per address its first day, its days, and whether it was ever admitted. An address that is not
// on the list and that no endpoint names any more is forgotten: when it turns up again it starts from zero, because an
// old address coming back somewhere else is also what a thief of its key would do. The first list ever took the
// past days from the endpoints' history, which can't tell a Solana option added last week from an old one; its state is
// in lib/seller-list-first.json, and a run that finds no file on the branch starts from that one, so every address
// that came later starts from zero. Everything else is in published files (the trust-data branch).
const crypto = require('node:crypto');
const { address, getAddressEncoder, getProgramDerivedAddress } = require('@solana/kit');
const { burnAddress, isSolanaAddress, isEvmAddress } = require('./networks');
const { fingerprint, OLD_PRINT } = require('./payee-history');
const BLOCKED = require('./seller-list-blocked.json'); // { address: why }
// Is this address blocked by hand? 0x addresses in any mix of capitals.
const isBlocked = (a, blocked = BLOCKED) => Object.hasOwn(blocked, a) || (a.startsWith('0x') && Object.keys(blocked).some((b) => b.toLowerCase() === a.toLowerCase()));

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const XLAYER = 'eip155:196';
const XLAYER_USDT0 = '0x779ded0c9e1022225f8e0630b35a9b54be713736'; // what every x402 seller on X Layer asks for
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

const RULE = { enter_days: 7, enter_ratio: 0.9, drop_after: 3, max_unseen_days: 7, good_share: 0.5, window_days: 30 };
// A proof of 13 steps for a v3 policy (12 and the trust leaf). The program takes 16, but a payment as x402 clients send it
// (compute budget instructions, a 32-byte memo, a separate fee payer) then no longer fits in Solana's 1232 bytes.
const MAX_SELLERS = 4_096;
// The trust steps shown for a list: sellers with fewer good days than the first, than the second, and the rest. An owner
// can choose others in a v4 policy.
const TRUST_STEPS = [14, 28];
// Addresses that were never admitted, remembered at most: anyone can publish endpoints that name new ones.
const MAX_WAITING = 20_000;

const enc = getAddressEncoder();

// --- The program's Merkle rules (lib.rs): leaf sha256(0x00 || token account), node sha256(0x01 || lower || higher),
// an odd node is carried up unchanged. ---
const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
const leafOf = (account) => sha([0], enc.encode(address(account)));
const evmLeafOf = (a) => sha([0], Buffer.from(a.slice(2), 'hex')); // SellerList.sol: the payout address itself
// On chain a seller's place is the node over its leaf and what the list says about it: sha256(0x02 || account || good days).
// So one root serves a v3 policy (which starts its proof with the trust leaf) and a v4 policy, which sends the days.
const trustLeafOf = (account, days) => sha([2], enc.encode(address(account)), [days]);
const placeOf = ({ account, days }) => nodeOf(leafOf(account), trustLeafOf(account, days));
const nodeOf = (a, b) => (Buffer.compare(a, b) <= 0 ? sha([1], a, b) : sha([1], b, a));
const levelUp = (l) => Array.from({ length: Math.ceil(l.length / 2) }, (_, i) => (l[2 * i + 1] ? nodeOf(l[2 * i], l[2 * i + 1]) : l[2 * i]));

// Every level of the tree, the leaves first. accounts: anything `leaf` takes.
function treeOf(accounts, leaf = leafOf) {
  const levels = [accounts.map((a) => leaf(a))];
  while (levels.at(-1).length > 1) levels.push(levelUp(levels.at(-1)));
  return levels;
}

function rootOf(accounts, leaf = leafOf) {
  return accounts.length ? treeOf(accounts, leaf).at(-1)[0] : Buffer.alloc(32); // an empty list is a paused list
}

// `tree`: the levels when they are known already; making them is the slow part.
function proofOf(accounts, index, tree = null) {
  if (!(index >= 0 && index < accounts.length)) return null;
  const proof = [];
  let i = index;
  for (const l of (tree || treeOf(accounts)).slice(0, -1)) {
    if ((i ^ 1) < l.length) proof.push(l[i ^ 1]);
    i >>= 1;
  }
  return proof;
}

// The seller's token account for the list's token: where x402's exact scheme pays on Solana.
async function tokenAccountOf(owner, mint = USDC_MINT, tokenProgram = TOKEN) {
  const [ata] = await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: [enc.encode(address(owner)), enc.encode(address(tokenProgram)), enc.encode(address(mint))] });
  return String(ata);
}

// What differs per chain: the network's id, how it's called, which payout addresses can be paid at all, where the money of one lands
// (the leaf of the tree), and the token.
const CHAINS = {
  solana: { network: SOLANA, name: 'Solana', asset: USDC_MINT, valid: isSolanaAddress, account: tokenAccountOf, leaf: leafOf },
  xlayer: { network: XLAYER, name: 'X Layer', asset: XLAYER_USDT0, valid: (a) => isEvmAddress(a) && a === a.toLowerCase(), account: async (a) => a, leaf: evmLeafOf },
};

// One more day for one address. s: { on, been, h } with h its days so far, oldest first ('+' good, 'r' good at a retest,
// '-' failed, ' ' not tested). Whether it was ever admitted (been) is kept, not recomputed: h only holds window_days.
const GOOD = new Set(['+', 'r']);
function step(s, day, rule = RULE) {
  const h = (s.h + day).slice(-rule.window_days);
  const tested = h.replaceAll(' ', '');
  const good = [...tested].filter((c) => GOOD.has(c)).length;
  const failed = tested.length - tested.replace(/-+$/, '').length;
  const untested = h.length - h.trimEnd().length;
  const sinceGood = h.length - 1 - Math.max(h.lastIndexOf('+'), h.lastIndexOf('r'));
  let { on, been } = s;
  if (GOOD.has(day)) { if (been || (good >= rule.enter_days && good / tested.length >= rule.enter_ratio)) { on = true; been = true; } }
  else if (failed >= rule.drop_after || sinceGood >= rule.max_unseen_days) on = false;
  const reason = on ? null
    : !tested.length ? 'not_tested'
      : untested >= rule.max_unseen_days || (been && !failed) ? 'not_tested_lately'
        : been ? 'failing'
          : failed ? 'failing_before_entry' : 'too_new';
  return { on, been, h, reason, good_days: good, tested_days: tested.length, failed_in_a_row: failed, untested_days: untested };
}
const standing = (days, rule = RULE) => [...days].reduce((s, d) => step(s, d, rule), { on: false, been: false, h: '', reason: 'not_tested' });

const howBack = (name) => ({
  failing: `Repair the ${name} option of the endpoints: the first good test puts the seller back.`,
  failing_before_entry: `Repair the ${name} option of the endpoints; the seller joins once it has enough good days.`,
  too_new: 'Nothing to repair: it joins once it has enough good days.',
  not_tested: 'The scan has not tested it since this payout address appeared.',
  not_tested_lately: 'The scan could not test it lately: the first good test puts it back.',
  payto_sanctioned: 'The payout address is on the OFAC SDN list.',
  blocked: 'Taken off by hand (lib/seller-list-blocked.json), for example because the key of this address was stolen.',
  list_full: 'The list is full; sellers known longer come first.',
  ambiguous_address: 'The index cannot tell this address from another one with the same fingerprint.',
});
const HOW_BACK = howBack('Solana');

// What today's test says about an endpoint's option on this network: true, false, or null (no test today).
const UNTESTED = new Set(['rate_limited', 'needs_input', 'not_checked']);
function payableToday(r, network) {
  if (!r.h || r.h.endsWith('-') || UNTESTED.has(r.last?.verdict)) return null;
  return (r.last?.verdict === 'go' || r.last?.verdict === 'caution') && (r.last.networks || []).includes(network);
}
// The same for an earlier day, for the first list only. An endpoint that is up today without a payable option there
// proves nothing about its past.
function payableBefore(r, i, day, network) {
  if (r.pt.c?.length && day < r.pt.s) return null; // the index keeps only the last change: an earlier one could be hidden
  const c = String(r.h || '')[i];
  if (c === 'n' || c === 'x') return false;
  if (c !== 'g' && c !== 'c') return null;
  const up = r.last?.verdict === 'go' || r.last?.verdict === 'caution';
  return up && !(r.last.networks || []).includes(network) ? null : true;
}

const hostOf = (url) => { try { return new URL(url).host; } catch { return ''; } };
// A host has worked for enter_days when any of its endpoints did on each of those days: on a very large host the scan
// takes turns, so no single endpoint has that many days.
function provenHost(list, rule) {
  const good = new Set();
  for (const r of list) { const h = String(r.h || ''); for (let i = 0; i < h.length; i++) if (h[i] === 'g' || h[i] === 'c') good.add(i); }
  return good.size >= rule.enter_days;
}
const silent = (h, rule) => { const t = h.replaceAll('-', ''); return t.length - t.replace(/[nx]+$/, '').length >= rule.drop_after; };

// Works, but doesn't offer this network (any more); the index keeps the old address of such an endpoint.
const withoutIt = (r, network) => (r.last?.verdict === 'go' || r.last?.verdict === 'caution') && !(r.last.networks || []).includes(network) && !r.last.unpayable?.[network];

// The endpoints of one host that say something about day i, see "A day" above.
function counting(list, test, i, rule, network) {
  const tested = list.filter((r) => test(r) !== null);
  return tested.some((r) => test(r)) ? tested.filter((r) => test(r) || !(withoutIt(r, network) || silent(String(r.h || '').slice(0, i + 1), rule))) : tested;
}

// Day i of one address, from its endpoints per host. `test` gives true, false or null per endpoint.
function dayOf(hosts, test, i, rule, network) {
  const all = [...hosts.values()].map((list) => {
    const t = counting(list, test, i, rule, network);
    return { proven: provenHost(list, rule), result: t.length ? t.filter((r) => test(r)).length / t.length >= rule.good_share : null };
  });
  if (all.some((h) => h.result === true)) return '+';
  const known = all.some((h) => h.proven) ? all.filter((h) => h.proven) : all;
  return known.length && known.every((h) => h.result === false) ? '-' : ' ';
}

// The index names payout addresses by fingerprint (lib/payee-history.js). Fingerprint -> address, for the published
// addresses and the ones in the state, by the fingerprint of today and by the shorter one from before January 2027,
// which an endpoint keeps until a scan can pay it again on that network. Two addresses with one short fingerprint can be made on
// purpose: the one known first keeps it, so nobody can push a seller off with a look-alike. Two that turn up on the same
// day: neither. ambiguous: the addresses that lost their short one.
function byFingerprint(payTos, state = {}, chain = CHAINS.solana) {
  const map = new Map(), ambiguous = [];
  const all = new Set([...Object.keys(state), ...Object.keys(payTos || {})]);
  for (const a of [...all].sort((x, y) => ((state[x]?.first || '9') < (state[y]?.first || '9') ? -1 : (state[x]?.first || '9') > (state[y]?.first || '9') ? 1 : x < y ? -1 : 1))) {
    if (!chain.valid(a) || burnAddress(a) || a === chain.asset) continue;
    map.set(fingerprint(a), a);
    const f = fingerprint(a).slice(0, OLD_PRINT), other = map.get(f);
    if (!map.has(f)) map.set(f, a);
    else if (other && (state[other]?.first || '') === (state[a]?.first || '')) { map.set(f, null); ambiguous.push(other, a); }
    else ambiguous.push(a);
  }
  return { map, ambiguous };
}

function endpointsPerAddress(entries, map, network = SOLANA) {
  const out = new Map();
  for (const r of entries) {
    const a = r?.p === 'mpp' ? null : map.get(r?.pt?.a?.[network]);
    if (!a) continue;
    if (!out.has(a)) out.set(a, new Map());
    const host = hostOf(r.url);
    const hosts = out.get(a);
    if (!hosts.has(host)) hosts.set(host, []);
    hosts.get(host).push(r);
  }
  return out;
}

// chain: CHAINS.solana or CHAINS.xlayer; entries: iterable of the index's resources; days: the index's days; payTos: the pay_tos of
// paytos-solana.json or paytos-xlayer.json; previous:
// yesterday's list file (null only for the first list ever); retested: addresses that passed a test after today's scan;
// screen(address): true when it is on the sanctions list. Returns the list file's content; the same input always gives
// the same root, also when a day is built twice.
async function buildSellerList({ entries, days, payTos, previous = null, retested = [], screen, chain = CHAINS.solana, mint = chain.asset, rule = RULE, max = MAX_SELLERS, maxWaiting = MAX_WAITING, blocked = BLOCKED, now = new Date() }) {
  if (typeof screen !== 'function') throw new Error('no sanctions check: no list');
  if (previous && !previous.state) throw new Error('the previous list has no state');
  const today = days[days.length - 1];
  if (previous && previous.index_day > today) throw new Error(`the previous list is of ${previous.index_day}, newer than the index (${today})`);
  if (previous?.network && previous.network !== chain.network) throw new Error(`the previous list is of ${previous.network}, not ${chain.network}`);
  const old = previous?.state || {}, { network } = chain, HOW = howBack(chain.name);
  const again = previous?.index_day === today; // built before today: start from the state before today
  // Days without a list in between, by the calendar: nothing is known about them.
  const missed = previous ? Math.min(rule.window_days, Math.max(0, (Date.parse(today) - Date.parse(previous.index_day)) / 86_400_000 - 1)) : 0;
  const { map, ambiguous } = byFingerprint(payTos, old, chain);
  const sellers = endpointsPerAddress(entries, map, network);
  const good = new Set(retested);

  const on = [], off = [], state = {};
  const all = [...new Set([...sellers.keys(), ...Object.keys(old).filter((x) => map.get(fingerprint(x)) === x)])].sort();
  const waiting = all.filter((a) => !old[a]?.been);
  if (previous && waiting.length > maxWaiting) {
    const kept = new Set(waiting.sort((x, y) => { const p = old[x]?.first || '9', q = old[y]?.first || '9'; return p < q ? -1 : p > q ? 1 : x < y ? -1 : 1; }).slice(0, maxWaiting));
    all.splice(0, all.length, ...all.filter((a) => old[a]?.been || kept.has(a)));
  }
  for (const a of all) {
    const hosts = sellers.get(a) || new Map();
    const was = old[a];
    let before;
    if (was) {
      before = again ? { on: was.before[0], been: was.before[1], h: was.h.slice(0, -1) } : { on: was.on, been: was.been, h: was.h };
      for (let i = 0; i < missed; i++) before = step(before, ' ', rule);
    } else {
      before = { on: false, been: false, h: '' };
      if (!previous) for (let i = 0; i < days.length - 1; i++) before = step(before, dayOf(hosts, (r) => payableBefore(r, i, days[i], network), i, rule, network), rule);
    }
    const kept = again && was?.h.endsWith('r');
    const line = good.has(a) || kept ? 'r' : hosts.size ? dayOf(hosts, (r) => payableToday(r, network), days.length - 1, rule, network) : '-';
    const st = step(before, line, rule);
    const first = was?.first || (previous ? today : days[0]);
    if (!hosts.size && !st.on) continue;
    state[a] = { first, h: st.h, on: st.on, been: st.been, before: [before.on, before.been] };
    const names = [...hosts].sort((x, y) => y[1].length - x[1].length || (x[0] < y[0] ? -1 : 1)).slice(0, 3).map(([h]) => h);
    const row = { pay_to: a, token_account: await chain.account(a, mint), hosts: names, endpoints: [...hosts.values()].reduce((n, l) => n + l.length, 0),
      good_days: st.good_days, tested_days: st.tested_days, failed_in_a_row: st.failed_in_a_row, untested_days: st.untested_days };
    const stop = screen(a) ? 'payto_sanctioned' : isBlocked(a, blocked) ? 'blocked' : null;
    if (st.on && !stop) on.push(row);
    else { const why = stop || st.reason; off.push({ ...row, reason: why, how_back: HOW[why] }); }
  }
  // Only where an endpoint still has that short fingerprint: with today's one there is nothing to confuse.
  const short = new Set();
  if (ambiguous.length) for (const r of entries) if (r?.p !== 'mpp') short.add(r?.pt?.a?.[network]);
  for (const a of ambiguous.sort()) if (!state[a] && short.has(fingerprint(a).slice(0, OLD_PRINT))) off.push({ pay_to: a, reason: 'ambiguous_address', how_back: HOW.ambiguous_address });
  // Full: the ones known longest stay, so nobody can push sellers off by adding their own.
  if (on.length > max) {
    on.sort((x, y) => (state[x.pay_to].first < state[y.pay_to].first ? -1 : state[x.pay_to].first > state[y.pay_to].first ? 1 : x.pay_to < y.pay_to ? -1 : 1));
    for (const row of on.splice(max)) off.push({ ...row, reason: 'list_full', how_back: HOW.list_full });
  }
  on.sort((x, y) => (x.token_account < y.token_account ? -1 : 1));
  return {
    version: 1, network, mint, index_day: today, since: previous?.since || today, built: now.toISOString(), rule,
    root: rootOf(on.map((r) => r.token_account), chain.leaf).toString('hex'), total: on.length, sellers: on, off, state,
  };
}

// What an agent needs to pay one seller: its token account and the proof against the list's root. null when the seller
// is not on the list.
function proofFor(list, payTo) {
  // Its token account first: another seller can have named that one as its payout address.
  const own = list.sellers.findIndex((s) => s.token_account === payTo);
  const i = own < 0 ? list.sellers.findIndex((s) => s.pay_to === payTo) : own;
  if (i < 0) return null;
  const accounts = list.sellers.map((s) => s.token_account);
  const proof = proofOf(accounts, i, list.network === XLAYER ? treeOf(accounts, evmLeafOf) : null);
  return { pay_to: list.sellers[i].pay_to, token_account: list.sellers[i].token_account, root: list.root, proof: proof.map((p) => p.toString('hex')) };
}

const onSolana = (r) => payableToday(r, SOLANA);
// The endpoints that pay one address on Solana, at most `max`, the ones that failed last first and without the retired routes: what
// a retest asks.
function endpointsOf(entries, payTos, payTo, { state = {}, max = 20, rule = RULE } = {}) {
  const { map } = byFingerprint(payTos, state);
  const hosts = endpointsPerAddress(entries, map).get(payTo);
  const skip = new Set();
  for (const list of hosts?.values() || []) {
    const count = new Set(counting(list, onSolana, Infinity, rule, SOLANA));
    for (const r of list) if (onSolana(r) === false && !count.has(r)) skip.add(r);
  }
  const failed = (r) => (onSolana(r) === false ? 0 : 1);
  return [...(hosts?.values() || [])].flat().filter((r) => !skip.has(r)).sort((a, b) => failed(a) - failed(b) || (a.url < b.url ? -1 : 1)).slice(0, max);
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

module.exports = { isBlocked, step, byFingerprint, endpointsOf, retestVerdict, buildSellerList, proofFor, standing, tokenAccountOf, treeOf, rootOf, proofOf, leafOf, nodeOf, RULE, HOW_BACK, MAX_SELLERS, GOOD, TRUST_STEPS, trustLeafOf, placeOf, SOLANA, USDC_MINT, CHAINS };
