'use strict';

// "Is this seller on the live list, and what does my agent need to pay it?" For GET /api/v1/seller-list and the box on
// /limits. The list (lib/seller-list.js) is a public file of the daily scan; on chain is only its Merkle root
// (programs/fizzl-limits). An agent whose policy follows the list has to send a proof with each payment, and this makes it.
//
// A proof is only given when it will hold: the file adds up (lib/list-publisher.js problemWith), its scan is not older
// than yesterday, and its root is the one on chain. Nobody has to trust this answer: a wrong proof is refused on chain.
const { createRpc, accountsFor, problemWith, isStale } = require('./list-publisher');
const { CLUSTERS, decodeList } = require('./limits-policy');
const { proofOf, treeOf, RULE, HOW_BACK } = require('./seller-list');
const { BASE_URL } = require('./index-files');
const BLOCKED = require('./seller-list-blocked.json');

const FILE_URL = `${BASE_URL}seller-list.json`;
class ListError extends Error { constructor(code, message) { super(message); this.code = code; } }

const WHY_NO_PROOF = {
  stale: 'The last scan is too old, so there are no proofs until the next one.',
  paused: 'The list on chain is paused: nobody on it can be paid now.',
  updating: 'The list on chain is being updated. Try again in a few minutes.',
};

function createSellerProof({ env = process.env, fetchImpl = globalThis.fetch, rpc = null, now = () => Date.now(), chainMs = 15_000, fileMs = 300_000, retryMs = 60_000, extra, blocked = BLOCKED } = {}) {
  const cluster = env.LIMITS_CLUSTER || 'devnet';
  const live = CLUSTERS[cluster]?.v3;
  const call = rpc || createRpc({ url: env.LIMITS_RPC_URL || CLUSTERS[cluster]?.rpcUrl, fetchImpl });
  let file = null; // { text, list, accounts, tree, root, rows, on, off }: the last file that added up
  let readAt = -Infinity, nextFile = 0, readingFile = null, chain = null, readingChain = null;

  // The file is read again every five minutes; hashing it is done once per file. A file that can't be read, or that doesn't
  // add up, leaves the one before in place: that one goes stale by itself.
  async function readFile() {
    readAt = now();
    try {
      const res = await fetchImpl(FILE_URL, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text !== file?.text) {
        const list = JSON.parse(text);
        const wrong = await problemWith(list, { now: now() });
        if (wrong) throw new Error(wrong);
        const accounts = accountsFor(list, { cluster, blocked, ...(extra ? { extra } : {}) });
        const rows = new Map();
        for (const s of list.off || []) rows.set(s.pay_to, s);
        for (const s of list.off || []) if (s.token_account) rows.set(s.token_account, s);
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
        file = { text, list, accounts, tree, root: (tree.at(-1)[0] || Buffer.alloc(32)).toString('hex'), rows, on, off: list.sellers.length - on + (list.off || []).length };
      }
      nextFile = now() + fileMs;
    } catch (err) {
      console.error(`[seller-proof] file: ${err.message}`);
      nextFile = now() + retryMs;
    }
  }
  async function theFile() {
    if (now() >= nextFile) await (readingFile ||= readFile().finally(() => { readingFile = null; }));
    if (!file) throw new ListError('list_unavailable', 'The seller list can\'t be read right now.');
    return file;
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
      try { await (readingChain ||= readChain().finally(() => { readingChain = null; })); } catch (err) {
        console.error(`[seller-proof] chain: ${err.message}`);
        throw new ListError('chain_unreachable', `Solana ${cluster} did not answer. Try again in a minute.`);
      }
    }
    return chain;
  }

  // The file and the chain together, and why there would be no proof now (null: there is).
  async function both() {
    const c = await theChain();
    let f = await theFile();
    // The chain is ahead of the file read before: read it again, at most once a minute.
    if (f.root !== c.root && !c.paused && now() - readAt >= retryMs) { nextFile = 0; f = await theFile(); }
    const no = c.paused ? 'paused' : isStale(f.list, now()) ? 'stale' : f.root !== c.root ? 'updating' : null;
    return { c, f, no };
  }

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
      index_day: f.list.index_day, built: f.list.built, proofs: no === null, ...(no ? { why_no_proofs: WHY_NO_PROOF[no] } : {}),
      on_chain: { ...onChain(c), ...(no !== 'updating' && f.accounts.length > f.on ? { test_accounts: f.accounts.length - f.on } : {}) }, rule: f.list.rule, file: FILE_URL, one_seller: '/api/v1/seller-list?pay_to=<payout address or its USDC token account>',
    };
  }

  // One seller, by its payout address or its USDC token account.
  async function seller(who) {
    const { c, f, no } = await both();
    const s = f.rows.get(who);
    if (!s) {
      return { asked: who, on: false, reason: 'not_known', how_on: `An x402 endpoint that takes USDC on Solana at this address has to be in the Trust Index and work for ${RULE.enter_days} days. Add one at https://x402-doctor.fizzl.eu/trust.`, index_day: f.list.index_day, proof: null, ...about };
    }
    const at = s.on && !no ? f.accounts.indexOf(s.token_account) : -1;
    const proof = at < 0 ? null : proofOf(f.accounts, at, f.tree).map((p) => p.toString('hex'));
    return {
      asked: who, pay_to: s.pay_to, token_account: s.token_account ?? null, on: Boolean(s.on),
      ...(s.on ? {} : { reason: s.reason, how_back: s.how_back ?? null }),
      hosts: s.hosts ?? [], endpoints: s.endpoints ?? null, good_days: s.good_days ?? null, tested_days: s.tested_days ?? null, failed_in_a_row: s.failed_in_a_row ?? null,
      index_day: f.list.index_day, proof, ...(s.on && no ? { why_no_proof: WHY_NO_PROOF[no] } : {}), on_chain: onChain(c), ...about,
    };
  }

  return { summary, seller };
}

module.exports = { createSellerProof, ListError, FILE_URL };
