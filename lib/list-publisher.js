'use strict';

// The robot that puts the live seller list on chain (programs/fizzl-limits, instruction 8 publish_list).
//
// The daily scan writes seller-list.json (lib/seller-list.js). This module checks that file, works out the Merkle root of
// the accounts that go on chain, and publishes it with the list updater's key when the chain needs it. The key can do one
// thing: say who is on this list. It can't pay and can't change a policy (programs/fizzl-limits/THREAT-MODEL.md).
//
// Under the root is also how many good days each seller has, for the policies with trust steps (v4). A proof of this list
// therefore doesn't fit the root of the file itself, which holds the accounts alone.
//
// It refuses rather than guesses, because a list that isn't updated stops paying by itself (the owner's maximum age):
//   - a file whose scan is not of today or yesterday: publishing it would make old tests look fresh, since the chain
//     only knows when a root was published;
//   - a file that doesn't add up: another network or token, a root that isn't the root of its sellers, a token account
//     that isn't its seller's, an empty list;
//   - a cluster other than the one it was told (genesis hash), an account that isn't the program's list, a list with
//     another updater. That last one is also how the admin stops this robot.
// One thing doesn't wait for a new scan: a seller that was blocked (lib/seller-list-blocked.json). When the file can't be
// published without it, the robot pauses the list, so nobody is paid until there is a new one. It does that right after
// the blocklist changed (`urgent`) whatever is wrong with the file, and in any later run while the blocked seller is still
// in a file that is too old.
const {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromPrivateKeyBytes, createTransactionMessage,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
} = require('@solana/kit');
const { MAX_SELLERS, RULE, GOOD, SOLANA, USDC_MINT, rootOf, treeOf, proofOf, placeOf, trustLeafOf, tokenAccountOf } = require('./seller-list');
const { decodeList } = require('./limits-policy');
const BLOCKED = require('./seller-list-blocked.json');
const EXTRA = require('./seller-list-extra.json');

const GENESIS = { devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' };
const MAX_AGE_DAYS = 1; // of the scan, in UTC days
const DAY = 86_400_000;
class Final extends Error {} // no use trying again
const LOW_LAMPORTS = 10_000_000; // 0.01 SOL: about 2000 more updates

// The key is 32 random bytes as 64 hex characters. An error never repeats what was in the variable.
async function signerFrom(secret) {
  const hex = String(secret || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('the updater key must be 64 hex characters');
  if (/^(..)\1{31}$/.test(hex)) throw new Error('the updater key is not random');
  return createKeyPairSignerFromPrivateKeyBytes(Uint8Array.from(Buffer.from(hex, 'hex')));
}

// Blocked by its payout address, or by its token account (what an explorer shows next to a payment).
const isBlocked = (s, blocked = BLOCKED) => Object.hasOwn(blocked, s.pay_to) || Object.hasOwn(blocked, s.token_account);
// Blocked addresses that this file knows nothing about: a typo, or another kind of address.
const unknownBlocked = (list, blocked = BLOCKED) => Object.keys(blocked).filter((a) => !list?.sellers?.some((s) => s?.pay_to === a || s?.token_account === a)
  && !list?.off?.some((s) => s?.pay_to === a) && !Object.hasOwn(list?.state || {}, a));

// What goes on chain, in the order of the tree: { account, days } of the file's sellers without the ones blocked since it
// was built, and of the cluster's own test sellers (their days are made up, in the same file; none: 0). Whoever builds a
// proof has to use the same ones. When the test sellers don't fit any more, the sellers known shortest make room, as in
// lib/seller-list.js.
function placesFor(list, { cluster = 'devnet', extra = EXTRA, blocked = BLOCKED, max = MAX_SELLERS } = {}) {
  const own = extra[cluster]?.accounts || [], ownDays = extra[cluster]?.days || {};
  const since = (s) => list.state?.[s.pay_to]?.first || '9';
  let sellers = list.sellers.filter((s) => !isBlocked(s, blocked) && !own.includes(s.token_account));
  if (sellers.length + own.length > max) sellers = sellers.sort((a, b) => (since(a) < since(b) ? -1 : since(a) > since(b) ? 1 : a.pay_to < b.pay_to ? -1 : 1)).slice(0, max - own.length);
  return [...sellers.map((s) => ({ account: s.token_account, days: s.good_days })), ...own.map((account) => ({ account, days: ownDays[account] ?? 0 }))].sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
}
const treeFor = (places) => treeOf(places, placeOf);
const rootFor = (places) => rootOf(places, placeOf);
// What a payment to places[i] carries: the good days and the proof for a v4 policy; a v3 policy takes the longer one.
function proofsFor(places, i, tree = treeFor(places)) {
  const { account, days } = places[i], v4 = proofOf(places, i, tree);
  return { days, v4, v3: [trustLeafOf(account, days), ...v4] };
}

// A scan of before yesterday (UTC).
const isStale = (list, now = Date.now()) => Math.floor(now / DAY) - Date.parse(list.index_day) / DAY > MAX_AGE_DAYS;

// Why this file can't be used at all, or null.
async function problemWith(list, { now = Date.now() } = {}) {
  if (list?.version !== 1 || list.network !== SOLANA || list.mint !== USDC_MINT) return 'not a seller list for USDC on Solana';
  if (!Array.isArray(list.sellers) || !list.sellers.length || list.total !== list.sellers.length) return 'no sellers in it, or not as many as it says';
  if (list.sellers.length > MAX_SELLERS) return `more than ${MAX_SELLERS} sellers`;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(list.index_day || '') ? Date.parse(list.index_day) : NaN;
  if (!(day <= now)) return `its scan is of ${list.index_day}, which can't be right`;
  if (!(Date.parse(list.built) >= day && Date.parse(list.built) <= now + 600_000)) return `built at ${list.built}, which can't be right`;
  // The good days decide how much a seller may get (trust steps), so they have to be the ones of its own history in the file.
  for (const s of list.sellers) {
    if (!(Number.isInteger(s.good_days) && s.good_days >= 0 && s.good_days <= RULE.window_days)) return `a seller without a number of good days from 0 to ${RULE.window_days}`;
    const h = list.state?.[s.pay_to]?.h;
    if (h !== undefined && [...String(h)].filter((c) => GOOD.has(c)).length !== s.good_days) return `the good days of ${s.pay_to} are not those of its history`;
  }
  const accounts = list.sellers.map((s) => s.token_account);
  if (new Set(accounts).size !== accounts.length) return 'the same token account twice';
  for (const s of list.sellers) if (await tokenAccountOf(s.pay_to).catch(() => null) !== s.token_account) return `the token account of ${s.pay_to} is not its own`;
  if (rootOf(accounts).toString('hex') !== list.root) return 'its root is not the root of its sellers';
  return null;
}

// publish_list: u8 8, u64 sequence, root, u32 total.
function publishInstruction({ program, list, updater, sequence, root, total }) {
  const data = Buffer.alloc(45);
  data[0] = 8;
  data.writeBigUInt64LE(BigInt(sequence), 1);
  Buffer.from(root).copy(data, 9);
  data.writeUInt32LE(total, 41);
  return {
    programAddress: address(program),
    accounts: [{ address: address(list), role: AccountRole.WRITABLE }, { address: updater.address, role: AccountRole.READONLY_SIGNER, signer: updater }],
    data: new Uint8Array(data),
  };
}

function createRpc({ url, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
  return async (method, params = []) => {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`RPC ${method}: HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
    return j.result;
  };
}

// Publish `file` when the chain doesn't have it yet. The state is read again before every attempt, and the program takes
// each sequence number once, so a retry after a lost answer can't publish twice.
async function publishList({ file, signer, rpc, program, list, cluster = 'devnet', genesis = GENESIS[cluster], extra, blocked = BLOCKED, dryRun = false, urgent = false, now = () => Date.now(), sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), attempts = 8, polls = 20, log = () => {} }) {
  if (!genesis) throw new Error(`no genesis hash for ${cluster}`);
  const broken = await problemWith(file, { now: now() }).catch((err) => `it can't be read (${err.message})`);
  const old = !broken && isStale(file, now());
  const why = broken || old ? `this list is not published: ${broken || `its scan is of ${file.index_day}, not of today or yesterday`}` : null;
  if (why && !urgent && !(old && file.sellers.some((s) => isBlocked(s, blocked)))) throw new Error(why);

  const places = broken ? null : placesFor(file, { cluster, extra, blocked });
  const wanted = places && { root: rootFor(places).toString('hex'), total: places.length };
  const goal = why ? { root: '00'.repeat(32), total: 0 } : wanted;
  const same = (l, x) => l.root === x.root && l.total === x.total;
  const read = async () => {
    const { value } = await rpc('getAccountInfo', [list, { encoding: 'base64', commitment: 'confirmed' }]);
    const l = value?.owner === program ? decodeList(list, value.data[0]) : null;
    if (!l) throw new Final(`${list} is not a seller list of ${program}`);
    if (l.updater !== signer.address) throw new Final(`the list's updater is ${l.updater}, not this robot (${signer.address})`);
    return l;
  };
  const sent = [];
  // Which of our transactions did it: an earlier one can land after its attempt was given up.
  const landed = async () => {
    const { value } = await rpc('getSignatureStatuses', [sent]).catch(() => ({ value: [] }));
    return sent.find((_, i) => value[i] && !value[i].err) || null;
  };

  let error, before = null, known = false;
  const result = (at, status, signature) => ({ index_day: file?.index_day, why, ...goal, list, before, status, signature, sequence: at.sequence, updated_at: at.updated_at });
  const done = async (l) => (sent.length && l.sequence > before.sequence && same(l, goal) ? result(l, why ? 'paused' : 'published', await landed()) : null);
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(Math.min(3000 * 2 ** (i - 1), 120_000)); // waits about five minutes in all: a public node can be busy for a while
    try {
      if (!known && await rpc('getGenesisHash') !== genesis) throw new Final(`the RPC node is not on ${cluster}`);
      known = true;
      const l = await read();
      before ||= l;
      const earlier = await done(l);
      if (earlier) return earlier;
      if (why && (l.paused || (wanted && same(l, wanted)))) throw new Final(why); // nobody blocked is on it
      // Up to date: the same sellers, published after this file was built. An older one is published again, also when
      // nothing changed, because its age is what the policies look at.
      if (!why && same(l, goal) && Date.parse(l.updated_at) >= Date.parse(file.built)) return result(l, 'up_to_date', null);
      const lamports = (await rpc('getBalance', [signer.address, { commitment: 'confirmed' }])).value;
      if (lamports < LOW_LAMPORTS) log(`::warning::the robot ${signer.address} has ${lamports / 1e9} SOL left for fees`);
      const sequence = l.sequence + 1;
      if (dryRun) return { ...result(l, why ? 'would_pause' : 'would_publish', null), sequence };
      const { value: blockhash } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
      const signed = await signTransactionMessageWithSigners(pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash, lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight) }, m),
        (m) => appendTransactionMessageInstructions([publishInstruction({ program, list, updater: signer, sequence, root: Buffer.from(goal.root, 'hex'), total: goal.total })], m),
      ));
      const signature = getSignatureFromTransaction(signed);
      sent.push(signature);
      await rpc('sendTransaction', [getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
      let status = null;
      for (let k = 0; k < polls && !status; k++) {
        await sleep(1500);
        const s = (await rpc('getSignatureStatuses', [[signature]])).value[0];
        if (s?.err) throw new Error(`the program refused the update: ${JSON.stringify(s.err)}`);
        if (s && s.confirmationStatus !== 'processed') status = s;
      }
      if (!status) throw new Error('the update is not confirmed yet');
      const after = await read();
      if (after.sequence >= sequence && same(after, goal)) return result(after, why ? 'paused' : 'published', signature);
      throw new Error('the update is not on chain yet');
    } catch (err) {
      error = err;
      if (err instanceof Final) throw err;
      log(`attempt ${i + 1} of ${attempts}: ${err.message}`);
    }
  }
  // The last one can land late too.
  if (sent.length) {
    await sleep(15_000);
    const late = await read().then(done).catch(() => null);
    if (late) return late;
  }
  throw error;
}

module.exports = { signerFrom, placesFor, treeFor, rootFor, proofsFor, unknownBlocked, problemWith, isStale, publishInstruction, createRpc, publishList, GENESIS };
