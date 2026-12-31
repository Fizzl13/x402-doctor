'use strict';

// "Is this seller on the live list, and what does my agent need to pay it?" For GET /api/v1/seller-list and the box on
// /limits. The list (lib/seller-list.js) is a public file of the daily scan; on chain is only its Merkle root
// (programs/fizzl-limits). An agent whose policy follows the list has to send a proof with each payment, and this makes it.
//
// A proof is only given when it folds to the root on chain now: the file adds up (lib/list-publisher.js problemWith), its
// scan is not older than yesterday, and its root is the one on chain. A policy can still refuse it, when the list was
// published longer ago than the owner's maximum age; the answer says so (holds). When the list on
// chain is not one read here, or its scan is too old, every answer says so, also "not on the list". Nobody has to trust this: a wrong proof is refused.
const crypto = require('node:crypto');
const { createRpc, placesFor, treeFor, proofsFor, problemWith, isStale } = require('./list-publisher');
const { CLUSTERS, decodeList } = require('./limits-policy');
const { RULE, HOW_BACK, TRUST_STEPS } = require('./seller-list');
const { BASE_URL } = require('./index-files');
const BLOCKED = require('./seller-list-blocked.json');

const FILE_URL = `${BASE_URL}seller-list.json`;
class ListError extends Error { constructor(code, message) { super(message); this.code = code; } }

const WHY_NOT_CURRENT = {
  stale: 'The last scan read here is of before yesterday, so there are no proofs until the next one, and this answer can be out of date.',
  paused: 'The list on chain is paused: nobody on it can be paid now.',
  updating: 'The list on chain is not the last one read here, so there are no proofs until they are the same again, and this answer can be out of date.',
};
const HOLDS = 'As long as on_chain.root stays the same. A policy also refuses a list published (on_chain.published) longer ago than the maximum age its owner set.';

function createSellerProof({ env = process.env, fetchImpl = globalThis.fetch, rpc = null, now = () => Date.now(), chainMs = 15_000, fileMs = 300_000, retryMs = 60_000, downMs = 5_000, badMs = 3_600_000, signMs = 10_000, extra, blocked = BLOCKED } = {}) {
  const cluster = env.LIMITS_CLUSTER || 'devnet';
  const live = CLUSTERS[cluster]?.v3;
  const call = rpc || createRpc({ url: env.LIMITS_RPC_URL || CLUSTERS[cluster]?.rpcUrl, fetchImpl, timeoutMs: 8_000 });
  // { hash, list, places, tree, root, rows, on, off }: the last file that added up, and the one before it. A new file is
  // out some minutes before its root is on chain (and longer when it can't be published); until then the one before counts.
  let files = [];
  let bad = null; // { hash, why, at }: the last file that didn't add up. Checking 500 sellers takes most of a second.
  let readAt = -Infinity, nextFile = 0, readOk = false, readingFile = null, chain = null, readingChain = null, downUntil = 0;

  // The file is read again every five minutes; hashing it is done once per file. A file that can't be read, or that doesn't
  // add up, leaves the one before in place: that one goes stale by itself.
  async function checked({ state, ...list }) {
    const wrong = await problemWith(list, { now: now() });
    if (wrong) throw new Error(wrong);
    const places = placesFor({ ...list, state }, { cluster, blocked, ...(extra ? { extra } : {}) });
    // In the file but not in the tree: blocked since it was built, or no room next to the test sellers.
    const inTree = new Set(places.map((p) => p.account));
    const isBlocked = (s) => Object.hasOwn(blocked, s.pay_to) || Object.hasOwn(blocked, s.token_account);
    const offFor = (s, why) => ({ ...s, reason: why, how_back: HOW_BACK[why] });
    const off = (list.off || []).map((s) => (isBlocked(s) ? offFor(s, 'blocked') : s));
    const listed = list.sellers.map((s) => (inTree.has(s.token_account) ? { ...s, on: true } : offFor(s, isBlocked(s) ? 'blocked' : 'list_full')));
    const tests = places.map((p) => ({ pay_to: null, token_account: p.account, on: true, test_account: true })); // but for the listed ones
    // Token accounts last: they can't be chosen, a payout address can. So a seller that names another seller's token
    // account as its payout address doesn't get that seller's place.
    const rows = new Map();
    for (const s of [...off, ...listed]) rows.set(s.pay_to, s);
    for (const s of [...off, ...tests, ...listed]) if (s.token_account) rows.set(s.token_account, s);
    const real = list.sellers.filter((s) => inTree.has(s.token_account)), on = real.length;
    // How many sellers under each trust step, and above them.
    const trust = [0, ...TRUST_STEPS].map((from, i) => real.filter((s) => s.good_days >= from && s.good_days < (TRUST_STEPS[i] ?? Infinity)).length);
    const tree = treeFor(places);
    return { list, places, tree, trust, root: (tree.at(-1)[0] || Buffer.alloc(32)).toString('hex'), rows, on, off: list.sellers.length - on + off.length };
  }
  async function readFile() {
    readAt = now();
    try {
      const res = await fetchImpl(FILE_URL, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const hash = crypto.createHash('sha256').update(text).digest('hex');
      if (hash === bad?.hash && now() - bad.at < badMs) throw new Error(bad.why);
      if (!files.some((f) => f.hash === hash)) {
        let next;
        try { next = await checked(JSON.parse(text)); } catch (err) { bad = { hash, why: err.message, at: now() }; throw err; }
        // The newest, and the one on chain. GitHub can serve an older file after a newer one.
        const all = [{ hash, ...next }, ...files].sort((a, b) => Date.parse(b.list.built) - Date.parse(a.list.built));
        const onChainNow = all.find((f) => f.root === chain?.root);
        files = [all[0], onChainNow && onChainNow !== all[0] ? onChainNow : all[1]].filter(Boolean);
      }
      nextFile = now() + fileMs;
      readOk = true;
    } catch (err) {
      console.error(`[seller-proof] file: ${err.message}`);
      nextFile = now() + retryMs;
      readOk = false;
    }
  }

  async function readChain() {
    const { value } = await call('getAccountInfo', [live.lists[0], { encoding: 'base64', commitment: 'confirmed' }]);
    const l = value?.owner === live.program ? decodeList(live.lists[0], value.data[0]) : null;
    if (!l) throw new Error('not a seller list');
    // A node that is behind: the sequence only goes up.
    chain = chain && l.sequence < chain.sequence ? { ...chain, at: now() } : { ...l, at: now() };
  }
  async function theChain() {
    if (!live) throw new ListError('not_on_this_network', `There is no live seller list on ${cluster} yet.`);
    if (!chain || now() - chain.at >= chainMs) {
      const down = () => new ListError('chain_unreachable', `Solana ${cluster} did not answer. Try again in a minute.`);
      if (now() < downUntil) throw down();
      try { await (readingChain ||= readChain().finally(() => { readingChain = null; })); } catch (err) {
        console.error(`[seller-proof] chain: ${err.message}`);
        downUntil = now() + downMs;
        throw down();
      }
    }
    return chain;
  }

  // The chain, the file that goes with it, and why the answer is not that of the list on chain now (null: it is).
  async function both() {
    const c = await theChain();
    const pick = () => {
      if (!files.length) return null;
      const same = files.find((f) => f.root === c.root);
      const f = same && !isStale(same.list, now()) ? same : files[0];
      return { c, f, no: c.paused ? 'paused' : isStale(f.list, now()) ? 'stale' : f.root !== c.root ? 'updating' : null };
    };
    // Reading the file again only keeps somebody waiting when it can change the answer. With the chain ahead of the files
    // read before it is read again sooner, at most once a minute.
    const p = pick();
    if (readingFile || now() >= nextFile || (p?.no === 'updating' && now() - readAt >= retryMs)) {
      const reading = (readingFile ||= readFile().finally(() => { readingFile = null; }));
      if (!p || (p.no && !c.paused)) { await reading; }
    }
    const answer = pick();
    if (!answer) throw new ListError('list_unavailable', 'The seller list can\'t be read right now.');
    return answer;
  }
  const state = (no) => ({ current: no === null, ...(no ? { why_not_current: WHY_NOT_CURRENT[no] } : {}) });

  const onChain = (c) => ({ cluster, program: live.program, list: c.list, root: c.root, total: c.total, paused: c.paused, sequence: c.sequence, published: c.updated_at });
  const about = {
    network: 'Payout addresses on Solana mainnet, for USDC.',
    ...(cluster === 'devnet' ? { devnet: 'The program that follows this list runs on devnet only, until it has been audited.' } : {}),
  };

  // Everything but the sellers.
  async function summary() {
    const { c, f, no } = await both();
    return {
      trust: { good_days: [`under ${TRUST_STEPS[0]}`, `${TRUST_STEPS[0]} to ${TRUST_STEPS[1] - 1}`, `${TRUST_STEPS[1]} or more`], sellers: f.trust, what: `Good days in the last ${RULE.window_days} days. The number is under the root on chain, so a policy with trust steps (v4) can give sellers with few good days a small limit, all of them together.` },
      what: 'Solana sellers that keep working in the daily x402 Doctor scan. An agent whose policy follows this list can pay only the sellers on it.',
      ...about, sellers: f.on, off: f.off,
      index_day: f.list.index_day, built: f.list.built, ...state(no),
      on_chain: { ...onChain(c), ...(f.root === c.root && f.places.length > f.on ? { test_accounts: f.places.length - f.on } : {}) }, rule: f.list.rule, file: FILE_URL, one_seller: '/api/v1/seller-list?pay_to=<payout address or its USDC token account>',
      post_quantum_signature: '/api/v1/seller-list/signature',
    };
  }

  // One seller, by its payout address or its USDC token account.
  async function seller(who) {
    const { c, f, no } = await both();
    const s = f.rows.get(who);
    if (!s) {
      return { asked: who, on: false, ...state(no), reason: 'not_known', how_on: `No x402 endpoint in the registries of the daily scan takes USDC on Solana at this address. A seller joins once one of its endpoints is in such a registry (Coinbase's CDP Bazaar, for example) and has worked on ${RULE.enter_days} tested days, and on at least ${RULE.enter_ratio * 100}% of its tested days.`, index_day: f.list.index_day, proof: null, on_chain: onChain(c), ...about };
    }
    const at = s.on && !no ? f.places.findIndex((p) => p.account === s.token_account) : -1;
    const hex = (proof) => proof.map((p) => p.toString('hex'));
    const p = at < 0 ? null : proofsFor(f.places, at, f.tree), proof = p && hex(p.v3);
    return {
      asked: who, pay_to: s.pay_to, token_account: s.token_account ?? null, on: Boolean(s.on), ...state(no),
      ...(s.on ? {} : { reason: s.reason, how_back: s.how_back ?? null }),
      ...(s.test_account ? { test_account: 'Fizzl\'s own test seller, for a test token: not in the scan, and its number of good days is made up.' } : {}),
      hosts: s.hosts ?? [], endpoints: s.endpoints ?? null, good_days: s.good_days ?? null, tested_days: s.tested_days ?? null, failed_in_a_row: s.failed_in_a_row ?? null,
      index_day: f.list.index_day, proof, ...(p ? { trust: { good_days: p.days, proof: hex(p.v4), what: 'For a policy with trust steps (v4): pay sends the good days and this proof. `proof` is for a v3 policy.' }, holds: HOLDS } : {}), on_chain: onChain(c), ...about,
    };
  }

  // The version on chain, for the signature under it (lib/seller-list-pq.js).
  async function version() {
    const { c, no } = await both();
    return { ...onChain(c), ...state(no) };
  }
  // The version on chain as it may be signed, or why not. More than a proof asks: the file is read again first, and the list
  // is that of the newest scan (a thief with the robot's key can put an older list back), with the right number of sellers.
  async function toSign() {
    await theChain();
    if (readingFile || now() - readAt >= signMs) await (readingFile ||= readFile().finally(() => { readingFile = null; }));
    const { c, f, no } = await both();
    const why = no ? WHY_NOT_CURRENT[no]
      : !readOk ? 'The list of the last scan can\'t be read right now.'
        : f !== files[0] ? 'There is a newer scan, and its list is not on chain yet.'
          : c.total !== f.places.length ? 'The number of sellers on chain is not that of this list.' : null;
    return { ...onChain(c), why };
  }
  const where = () => { if (!live) throw new ListError('not_on_this_network', `There is no live seller list on ${cluster} yet.`); return { cluster, program: live.program, list: live.lists[0] }; };

  return { summary, seller, version, toSign, where, idle: () => readingFile }; // idle: the read going on in the background, for the tests
}

module.exports = { createSellerProof, ListError, FILE_URL };
