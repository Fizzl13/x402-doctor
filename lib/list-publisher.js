'use strict';

// The robot that puts the live seller list on chain (programs/fizzl-limits, instruction 8 publish_list).
//
// The daily scan writes seller-list.json (lib/seller-list.js). This module checks that file, works out the Merkle root of
// the accounts that go on chain, and publishes it with the list updater's key when the chain needs it. The key can do one
// thing: say who is on this list. It can't pay and can't change a policy (programs/fizzl-limits/THREAT-MODEL.md).
//
// It refuses rather than guesses, because a list that isn't updated stops paying by itself (the owner's maximum age):
//   - a file whose scan is not of today or yesterday: publishing it would make old tests look fresh, since the chain
//     only knows when a root was published;
//   - a file that doesn't add up: another network or token, a root that isn't the root of its sellers, a token account
//     that isn't its seller's, an empty list;
//   - a cluster other than the one it was told (genesis hash), an account that isn't the program's list, a list with
//     another updater. That last one is also how the admin stops this robot.
const {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromPrivateKeyBytes, createTransactionMessage,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
} = require('@solana/kit');
const { MAX_SELLERS, SOLANA, USDC_MINT, rootOf, tokenAccountOf } = require('./seller-list');
const { decodeList } = require('./limits-policy');
const BLOCKED = require('./seller-list-blocked.json');
const EXTRA = require('./seller-list-extra.json');

const GENESIS = { devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' };
const MAX_AGE_DAYS = 1; // of the scan, in UTC days
const DAY = 86_400_000;
const LOW_LAMPORTS = 10_000_000; // 0.01 SOL: about 2000 more updates

// The key is 32 random bytes as 64 hex characters. An error never repeats what was in the variable.
async function signerFrom(secret) {
  const hex = String(secret || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('the updater key must be 64 hex characters');
  if (/^(..)\1{31}$/.test(hex)) throw new Error('the updater key is not random');
  return createKeyPairSignerFromPrivateKeyBytes(Uint8Array.from(Buffer.from(hex, 'hex')));
}

// The token accounts that go on chain, in the order of the tree: the file's sellers without the ones blocked since it was
// built, and the cluster's own test sellers. Whoever builds a proof has to use the same accounts.
function accountsFor(list, { cluster = 'devnet', extra = EXTRA, blocked = BLOCKED } = {}) {
  const sellers = list.sellers.filter((s) => !Object.hasOwn(blocked, s.pay_to)).map((s) => s.token_account);
  return [...new Set([...sellers, ...(extra[cluster]?.accounts || [])])].sort();
}

// Why this file can't be published, or null.
async function problemWith(list, { now = Date.now() } = {}) {
  if (list?.version !== 1 || list.network !== SOLANA || list.mint !== USDC_MINT) return 'not a seller list for USDC on Solana';
  if (!Array.isArray(list.sellers) || !list.sellers.length || list.total !== list.sellers.length) return 'no sellers in it, or not as many as it says';
  if (list.sellers.length > MAX_SELLERS) return `more than ${MAX_SELLERS} sellers`;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(list.index_day || '') ? Date.parse(list.index_day) : NaN;
  const age = Math.floor(now / DAY) - day / DAY;
  if (!(age >= 0 && age <= MAX_AGE_DAYS)) return `its scan is of ${list.index_day}, not of today or yesterday`;
  if (!(Date.parse(list.built) >= day && Date.parse(list.built) <= now + 600_000)) return `built at ${list.built}, which can't be right`;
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
async function publishList({ file, signer, rpc, program, list, cluster = 'devnet', genesis = GENESIS[cluster], extra, blocked, dryRun = false, now = () => Date.now(), sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), attempts = 4, polls = 20, log = () => {} }) {
  const problem = await problemWith(file, { now: now() });
  if (problem) throw new Error(`this list is not published: ${problem}`);
  if (!genesis) throw new Error(`no genesis hash for ${cluster}`);
  const seen = await rpc('getGenesisHash');
  if (seen !== genesis) throw new Error(`the RPC node is not on ${cluster}`);

  const accounts = accountsFor(file, { cluster, extra, blocked });
  if (accounts.length > MAX_SELLERS) throw new Error(`more than ${MAX_SELLERS} accounts`);
  const root = rootOf(accounts), hex = root.toString('hex');
  const read = async () => {
    const { value } = await rpc('getAccountInfo', [list, { encoding: 'base64', commitment: 'confirmed' }]);
    const l = value?.owner === program ? decodeList(list, value.data[0]) : null;
    if (!l) throw new Error(`${list} is not a seller list of ${program}`);
    if (l.updater !== signer.address) throw new Error(`the list's updater is ${l.updater}, not this robot (${signer.address})`);
    return l;
  };
  // Up to date: the same sellers, published after this file was built. An older one is published again, also when nothing
  // changed, because its age is what the policies look at.
  const done = (l) => l.root === hex && l.total === accounts.length && Date.parse(l.updated_at) >= Date.parse(file.built);

  let error, signature = null, before = null;
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(3000 * i);
    try {
      const l = await read();
      before ||= l;
      const result = { index_day: file.index_day, root: hex, total: accounts.length, list, before };
      if (done(l)) return { ...result, status: signature ? 'published' : 'up_to_date', signature, sequence: l.sequence, updated_at: l.updated_at };
      const lamports = (await rpc('getBalance', [signer.address, { commitment: 'confirmed' }])).value;
      if (lamports < LOW_LAMPORTS) log(`::warning::the robot ${signer.address} has ${lamports / 1e9} SOL left for fees`);
      if (dryRun) return { ...result, status: 'would_publish', signature: null, sequence: l.sequence + 1 };
      const { value: blockhash } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
      const signed = await signTransactionMessageWithSigners(pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash, lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight) }, m),
        (m) => appendTransactionMessageInstructions([publishInstruction({ program, list, updater: signer, sequence: l.sequence + 1, root, total: accounts.length })], m),
      ));
      signature = getSignatureFromTransaction(signed);
      await rpc('sendTransaction', [getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
      for (let k = 0; k < polls; k++) {
        await sleep(1500);
        const s = (await rpc('getSignatureStatuses', [[signature]])).value[0];
        if (s?.err) throw new Error(`the program refused the update: ${JSON.stringify(s.err)}`);
        if (s && s.confirmationStatus !== 'processed') break;
      }
      const after = await read();
      if (done(after)) return { ...result, status: 'published', signature, sequence: after.sequence, updated_at: after.updated_at };
      throw new Error('the update is not on chain yet');
    } catch (err) {
      error = err;
      if (/not this robot|is not a seller list/.test(err.message)) throw err;
      log(`attempt ${i + 1} of ${attempts}: ${err.message}`);
    }
  }
  throw error;
}

module.exports = { signerFrom, accountsFor, problemWith, publishInstruction, createRpc, publishList, GENESIS };
