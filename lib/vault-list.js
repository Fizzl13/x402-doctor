'use strict';

// The seller list on X Layer (contracts/agent-vault/src/SellerList.sol): what is on chain, the proof an agent needs to pay a seller, and
// the next version, signed. Free, for GET /api/v1/vault/list, /api/v1/vault/list/next and /api/v1/vault/list/key.
//
// The contract takes a new list only with an ML-DSA-65 key of this server that signs nothing else (lib/pq-cosign.js, its own label); who sends the transaction doesn't matter. So
// this server never sends anything and holds no coins: it hands out the signed call, and the robot of vault-list.yml, or anyone, sends it.
//
// Signed is the newest file of the daily scan (lib/seller-list.js, the same rule as Solana's list; whoever can write the trust-data branch
// says who is in it) when it adds up, and its scan is of today or yesterday. Sellers blocked since it was built are left out; that is
// signed on an older scan too, with its true day. A signature is for one sequence number, and the contract takes each once.
const { createHash } = require('node:crypto');
const { encodeAbiParameters, encodeFunctionData, keccak256, sha256, toHex, isAddress } = require('viem');
const { createPqSigner } = require('./pq-cosign');
const { CHAINS, isBlocked, treeOf, proofOf, MAX_SELLERS } = require('./seller-list');
const { burnAddress } = require('./networks');
const { BASE_URL } = require('./index-files');
const BLOCKED = require('./seller-list-blocked.json');

const { network: NETWORK, asset: ASSET, leaf } = CHAINS.xlayer;
const CHAIN_ID = 196;
const FILE_URL = `${BASE_URL}seller-list-xlayer.json`;
const RPC_URLS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
const DAY = 86_400_000;
const TYPE = 'fizzl-seller-list/evm-1';
// Its own key, from a seed of its own (VAULT_LIST_SEED, 64 hex): a signature made for something else can never be one for this list, and the
// receipts' key can be replaced without this one. The contract holds this key: with another seed no list is taken any more, until
// SellerList.changeKey has been sent, signed with the old key and the new one. So: that first, the seed after.
const KEY_LABEL = 'x402-doctor x-layer-seller-list';
const ABI = [{
  type: 'function', name: 'publish', stateMutability: 'nonpayable', outputs: [],
  inputs: [['sequence_', 'uint64'], ['root_', 'bytes32'], ['total_', 'uint32'], ['scanDay_', 'uint32'], ['publicKey', 'bytes'], ['signature', 'bytes']].map(([name, type]) => ({ name, type })),
}];
const READS = Object.fromEntries(['keyHash', 'root', 'total', 'scanDay', 'sequence'].map((name) => [name, keccak256(toHex(`${name}()`)).slice(0, 10)]));

class VaultListError extends Error { constructor(code, message) { super(message); this.code = code; } }

function deployed() {
  try { return require('../contracts/agent-vault/deployments.json').xlayer || {}; } catch { return {}; }
}

// What the ML-DSA-65 key signs (SellerList.listDigest): sha256 of the ABI encoding, 64 hex characters.
const listDigest = ({ list, sequence, root, total, scanDay }) => sha256(encodeAbiParameters(
  ['string', 'uint256', 'address', 'uint64', 'bytes32', 'uint32', 'uint32'].map((type) => ({ type })),
  [TYPE, BigInt(CHAIN_ID), list, BigInt(sequence), root, total, scanDay],
)).slice(2);

const treeFor = (accounts) => { const tree = accounts.length ? treeOf(accounts, leaf) : null; return { root: `0x${(tree ? tree.at(-1)[0] : Buffer.alloc(32)).toString('hex')}`, accounts, tree }; };

// The file as a list that can be published: { root, total, scanDay, accounts, tree, sellers, off }, without the addresses that are blocked
// or can't be a seller's (`never`). built_as: the same with them, as another version may have it on chain. Throws when it can't be used.
function check(file, { now, blocked = BLOCKED, never = [] }) {
  if (file?.version !== 1 || file.network !== NETWORK || file.mint !== ASSET) throw new Error('not a seller list for USD₮0 on X Layer');
  if (!Array.isArray(file.sellers) || file.total !== file.sellers.length || file.sellers.length > MAX_SELLERS) throw new Error('not as many sellers as it says');
  if (!file.sellers.length) throw new Error('no sellers at all: that is a fault, not a list');
  if (!file.sellers.every((s) => CHAINS.xlayer.valid(s?.pay_to) && s.token_account === s.pay_to)) throw new Error('a seller with a strange address');
  const all = file.sellers.map((s) => s.pay_to);
  if (new Set(all).size !== all.length) throw new Error('the same seller twice');
  const full = treeFor(all);
  if (full.root !== `0x${file.root}`) throw new Error('its root is not the root of its sellers');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(file.index_day || '') ? Date.parse(file.index_day) : NaN;
  if (!(day <= now)) throw new Error(`its scan is of ${file.index_day}, which can't be right`);
  const nobody = [ASSET, ...never].map((a) => a.toLowerCase());
  const why = (a) => (isBlocked(a, blocked) ? 'blocked' : burnAddress(a) || nobody.includes(a) ? 'not_a_wallet' : null);
  const sellers = file.sellers.filter((s) => !why(s.pay_to)), taken = file.sellers.filter((s) => why(s.pay_to));
  return {
    index_day: file.index_day, scanDay: day / DAY, built: Date.parse(file.built) || 0, ...treeFor(sellers.map((s) => s.pay_to)), total: sellers.length, sellers,
    built_as: full, taken: taken.length, off: [...(file.off || []), ...taken.map((s) => ({ ...s, reason: why(s.pay_to) }))],
  };
}

function createVaultList({ env = process.env, pq = createPqSigner(env, { label: KEY_LABEL, seedName: 'VAULT_LIST_SEED' }), fetchImpl = globalThis.fetch, now = () => Date.now(), blocked = BLOCKED, where = deployed(), fileMs = 300_000, retryMs = 60_000, chainMs = 10_000 } = {}) {
  const publicKey = pq && toHex(Buffer.from(pq.publicKeyBase64Url, 'base64url')), keyHash = pq && keccak256(publicKey);
  const list = isAddress(env.VAULT_SELLER_LIST || '') ? env.VAULT_SELLER_LIST : where.list || null;
  const urls = [env.XLAYER_RPC_URL, ...RPC_URLS].filter(Boolean);
  const blocklist = createHash('sha256').update(JSON.stringify(Object.keys(blocked).sort())).digest('hex'); // publish-list.mjs waits for the one of its commit
  const isRoot = (f, root) => f.root === root || f.built_as.root === root;
  let files = [], nextFile = 0, reading = null, chain = null, readingChain = null;

  async function rpc(body) {
    let last;
    for (const url of urls) {
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const answer = await res.json();
        if (answer.error || answer.result == null) throw new Error(answer.error?.message || 'no result');
        return answer;
      } catch (err) { last = err; }
    }
    throw new VaultListError('chain_unreachable', `X Layer can't be read now (${last.message})`);
  }
  // All five numbers of one block, so that a publish in between can't mix them.
  async function readChain() {
    if (chain && now() - chain.at < chainMs) return chain;
    readingChain ??= (async () => {
      const block = (await rpc({ jsonrpc: '2.0', id: 0, method: 'eth_blockNumber', params: [] })).result;
      const got = {};
      for (const name of Object.keys(READS)) {
        const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: list, data: READS[name] }, block] });
        if (!/^0x[0-9a-f]{64}$/i.test(r?.result || '')) throw new VaultListError('chain_unreachable', `X Layer gave no answer for ${name}`);
        got[name] = r.result.toLowerCase();
      }
      chain = { at: now(), keyHash: got.keyHash, root: got.root, total: Number(got.total), scanDay: Number(got.scanDay), sequence: Number(got.sequence) };
      return chain;
    })().finally(() => { readingChain = null; });
    return readingChain;
  }
  // The newest file and the one whose root is on chain: a new file is out some minutes before its root is.
  async function readFiles() {
    if (now() < nextFile && files.length) return files;
    reading ??= (async () => {
      try {
        const res = await fetchImpl(FILE_URL, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const f = check(await res.json(), { now: now(), blocked, never: [list].filter(Boolean) });
        const all = [f, ...files.filter((x) => x.root !== f.root || x.scanDay !== f.scanDay)].sort((a, b) => b.built - a.built);
        const there = all.find((x) => isRoot(x, chain?.root));
        files = [all[0], there && there !== all[0] ? there : all[1]].filter(Boolean);
        nextFile = now() + fileMs;
      } catch (err) {
        console.error(`[vault-list] file: ${err.message}`);
        nextFile = now() + retryMs;
      }
      return files;
    })().finally(() => { reading = null; });
    return reading;
  }
  const isoDay = (n) => new Date(n * DAY).toISOString().slice(0, 10);
  const onChain = (c) => ({ network: NETWORK, list, sequence: c.sequence, root: c.root, total: c.total, tested: c.scanDay ? isoDay(c.scanDay) : null, key_hash: c.keyHash });

  // The list on chain with every seller's proof, as long as this server knows whose root it is.
  async function summary() {
    if (!list) throw new VaultListError('not_deployed', 'There is no seller list on X Layer yet.');
    const c = await readChain(), all = await readFiles(), f = all.find((x) => isRoot(x, c.root));
    const { accounts, tree } = f?.root === c.root ? f : f?.built_as || {}; // a blocked seller can still be in the list on chain: no proof for it, the others keep theirs
    const seller = (s, on) => ({ pay_to: s.pay_to, hosts: s.hosts, good_days: s.good_days, tested_days: s.tested_days, ...(!on ? { reason: s.reason, how_back: s.how_back } : { proof: proofOf(accounts, accounts.indexOf(s.pay_to), tree).map((p) => `0x${p.toString('hex')}`) }) });
    return {
      on_chain: onChain(c), token: ASSET, known: Boolean(f),
      factory: where.factory || null, vault_code: where.code || null, // for making a vault: contracts/agent-vault/wallet.mjs
      ...(where.block ? { since_block: where.block } : {}), // the factory was not there before it
      ...(where.badge ? { vault_badge: where.badge } : {}), // src/VaultBadge.sol
      ...(where.demo ? { demo: where.demo } : {}), // { vault, agent_key }: a small vault whose agent key is public on purpose (/vault)
      ...(f ? { sellers: f.sellers.map((s) => seller(s, true)), off: f.off.map((s) => seller(s, false)) } : { why: Number(c.root) === 0 ? 'The list on chain is empty or paused: nobody can be paid now.' : 'The list on chain is not the last one read here: no proofs until they are the same again.' }),
      rule: 'A vault asks for the proof at the moment of payment, and refuses a list that rests on tests older than its owner allows.',
    };
  }

  // The next version, signed and ready to send: { current: true } when the chain has it already.
  async function next() {
    if (!list) throw new VaultListError('not_deployed', 'There is no seller list on X Layer yet.');
    if (!pq) throw new VaultListError('not_configured', 'This server has no post-quantum key.');
    const c = await readChain(), [f] = await readFiles();
    if (keyHash !== c.keyHash) throw new VaultListError('other_key', 'The list on chain has another key than this server.');
    if (!f) throw new VaultListError('no_file', 'The list of the last scan can\'t be read now.');
    const same = f.root === c.root && f.scanDay === c.scanDay, stale = Math.floor(now() / DAY) - f.scanDay > 1; // by the clock of now: the file can have been read days ago
    if (stale && (same || !f.taken)) throw new VaultListError('stale', `The last scan is of ${f.index_day}, not of today or yesterday: not signed.`);
    if (f.scanDay < c.scanDay) throw new VaultListError('older', 'The list on chain rests on a newer scan.');
    if (same) return { current: true, blocklist, on_chain: onChain(c) };
    const v = { list, sequence: c.sequence + 1, root: f.root, total: f.total, scanDay: f.scanDay };
    const signature = toHex(Buffer.from(pq.cosign(listDigest(v)).signatureBase64Url, 'base64url'));
    return {
      current: false, blocklist, on_chain: onChain(c), next: { sequence: v.sequence, root: v.root, total: v.total, tested: f.index_day },
      transaction: { chainId: CHAIN_ID, to: list, value: '0', data: encodeFunctionData({ abi: ABI, functionName: 'publish', args: [BigInt(v.sequence), v.root, v.total, v.scanDay, publicKey, signature] }) },
      note: 'Anyone may send this: the ML-DSA-65 signature in it decides, and the contract takes each sequence number once.',
    };
  }
  // What a list contract is deployed with.
  async function key() {
    if (!pq) throw new VaultListError('not_configured', 'This server has no post-quantum key.');
    return { algorithm: pq.algorithm, key_hash: keyHash, key_hash_is: 'keccak256 of the public key', public_key: publicKey, signs: 'only the seller list on X Layer' };
  }

  // Where the page finds the contracts, also when X Layer or the list can't be read here.
  const contracts = list && where.factory && where.code ? { list, factory: where.factory, vault_code: where.code, ...(where.block ? { since_block: where.block } : {}), ...(where.badge ? { vault_badge: where.badge } : {}) } : null;
  return { address: list, contracts, summary, next, key };
}

module.exports = { createVaultList, VaultListError, listDigest, check, ABI, KEY_LABEL };
