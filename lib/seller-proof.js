'use strict';

// "Is this seller on the live list, and what does my agent need to pay it?" For GET /api/v1/seller-list and the box on
// /limits. The list (lib/seller-list.js) is a public file of the daily scan; on chain is only its Merkle root
// (programs/fizzl-limits). An agent whose policy follows the list has to send a proof with each payment, and this makes it.
//
// A proof is only given when it folds to the root on chain now: the file adds up (lib/list-publisher.js problemWith), its
// scan is not older than yesterday, and its root is the one on chain. A policy can still refuse it, when the list was
// published longer ago than the owner's maximum age; the answer says so (holds). When no file read is the list on chain,
// every answer says it may be out of date, also "not on the list". Nobody has to trust this: a wrong proof is refused.
const crypto = require('node:crypto');
const { createRpc, accountsFor, problemWith, isStale } = require('./list-publisher');
const { CLUSTERS, decodeList } = require('./limits-policy');
const { proofOf, treeOf, RULE, HOW_BACK } = require('./seller-list');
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

function createSellerProof({ env = process.env, fetchImpl = globalThis.fetch, rpc = null, now = () => Date.now(), chainMs = 15_000, fileMs = 300_000, retryMs = 60_000, downMs = 5_000, badMs = 3_600_000, extra, blocked = BLOCKED } = {}) {
  const cluster = env.LIMITS_CLUSTER || 'devnet';
  const live = CLUSTERS[cluster]?.v3;
  const call = rpc || createRpc({ url: env.LIMITS_RPC_URL || CLUSTERS[cluster]?.rpcUrl, fetchImpl });
  // { hash, list, accounts, tree, root, rows, on, off }: the last file that added up, and the one before it. A new file is
  // out some minutes before its root is on chain (and longer when it can't be published); until then the one before counts.
  let files = [];
  let bad = null; // { hash, why, at }: the last file that didn't add up. Checking 500 sellers takes most of a second.
  let readAt = -Infinity, nextFile = 0, readingFile = null, chain = null, readingChain = null, downUntil = 0;

  // The file is read again every five minutes; hashing it is done once per file. A file that can't be read, or that doesn't
  // add up, leaves the one before in place: that one goes stale by itself.
  async function checked({ state, ...list }) {
    const wrong = await problemWith(list, { now: now() });
    if (wrong) throw new Error(wrong);
    const accounts = accountsFor({ ...list, state }, { cluster, blocked, ...(extra ? { extra } : {}) });
    const rows = new Map();
    for (const s of list.off || []) rows.set(s.pay_to, s);
    for (const s of list.off || []) if (s.token_account) rows.set(s.token_account, s);
    // In the tree but not a scanned seller (those overwrite this below): a test seller of lib/seller-list-extra.json.
    for (const a of accounts) rows.set(a, { pay_to: null, token_account: a, on: true, test_account: true });
    // In the file but not in the tree: blocked since it was built, or no room next to the test sellers.
    const inTree = new Set(accounts);
    for (const s of list.sellers) {
      const why = Object.hasOwn(blocked, s.pay_to) || Object.hasOwn(blocked, s.token_account) ? 'blocked' : 'list_full';
      const row = inTree.has(s.token_account) ? { ...s, on: true } : { ...s, reason: why, how_back: HOW_BACK[why] };
      rows.set(s.pay_to, row);
      rows.set(s.token_account, row);
    }
    const on = list.sellers.filter((s) => inTree.has(s.token_account)).length;
    const tree = treeOf(accounts);
    return { list, accounts, tree, root: (tree.at(-1)[0] || Buffer.alloc(32)).toString('hex'), rows, on, off: list.sellers.length - on + (list.off || []).length };
  }
  async function readFile() {
    readAt = now();
    try {
      const res = await fetchImpl(FILE_URL, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const hash = crypto.createHash('sha256').update(text).digest('hex');
      if (hash === bad?.hash && now() - bad.at < badMs) throw new Error(bad.why);
      if (hash !== files[0]?.hash) {
        let next;
        try { next = await checked(JSON.parse(text)); } catch (err) { bad = { hash, why: err.message, at: now() }; throw err; }
        const before = files.find((f) => f.root === chain?.root) || files[0];
        files = [{ hash, ...next }, ...(before ? [before] : [])];
      }
      nextFile = now() + fileMs;
    } catch (err) {
      console.error(`[seller-proof] file: ${err.message}`);
      nextFile = now() + retryMs;
    }
  }
  async function theFiles() {
    if (now() >= nextFile) await (readingFile ||= readFile().finally(() => { readingFile = null; }));
    if (!files.length) throw new ListError('list_unavailable', 'The seller list can\'t be read right now.');
  }

  async function readChain() {
    const { value } = await call('getAccountInfo', [live.lists[0], { encoding: 'base64', commitment: 'confirmed' }]);
    const l = value?.owner === live.program ? decodeList(live.lists[0], value.data[0]) : null;
    if (!l) throw new Error('not a seller list');
    chain = { at: now(), ...l };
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
    await theFiles();
    const same = () => files.find((f) => f.root === c.root);
    // The chain is ahead of the files read before: read again, at most once a minute.
    if (!same() && !c.paused && now() - readAt >= retryMs) { nextFile = 0; await theFiles(); }
    const on = same();
    const f = on && !isStale(on.list, now()) ? on : files[0];
    const no = c.paused ? 'paused' : isStale(f.list, now()) ? 'stale' : f.root !== c.root ? 'updating' : null;
    return { c, f, no };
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
      what: 'Solana sellers that keep working in the daily x402 Doctor scan. An agent whose policy follows this list can pay only the sellers on it.',
      ...about, sellers: f.on, off: f.off,
      index_day: f.list.index_day, built: f.list.built, ...state(no),
      on_chain: { ...onChain(c), ...(no !== 'updating' && f.accounts.length > f.on ? { test_accounts: f.accounts.length - f.on } : {}) }, rule: f.list.rule, file: FILE_URL, one_seller: '/api/v1/seller-list?pay_to=<payout address or its USDC token account>',
    };
  }

  // One seller, by its payout address or its USDC token account.
  async function seller(who) {
    const { c, f, no } = await both();
    const s = f.rows.get(who);
    if (!s) {
      return { asked: who, on: false, ...state(no), reason: 'not_known', how_on: `No x402 endpoint in the registries of the daily scan takes USDC on Solana at this address. A seller joins once one of its endpoints is in such a registry (Coinbase's CDP Bazaar, for example) and has worked on ${RULE.enter_days} tested days.`, index_day: f.list.index_day, proof: null, on_chain: onChain(c), ...about };
    }
    const at = s.on && !no ? f.accounts.indexOf(s.token_account) : -1;
    const proof = at < 0 ? null : proofOf(f.accounts, at, f.tree).map((p) => p.toString('hex'));
    return {
      asked: who, pay_to: s.pay_to, token_account: s.token_account ?? null, on: Boolean(s.on), ...state(no),
      ...(s.on ? {} : { reason: s.reason, how_back: s.how_back ?? null }),
      ...(s.test_account ? { test_account: 'Fizzl\'s own test seller, for a test token: not in the scan.' } : {}),
      hosts: s.hosts ?? [], endpoints: s.endpoints ?? null, good_days: s.good_days ?? null, tested_days: s.tested_days ?? null, failed_in_a_row: s.failed_in_a_row ?? null,
      index_day: f.list.index_day, proof, ...(proof ? { holds: HOLDS } : {}), on_chain: onChain(c), ...about,
    };
  }

  return { summary, seller };
}

module.exports = { createSellerProof, ListError, FILE_URL };
