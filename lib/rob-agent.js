'use strict';

// "Rob my agent" (public/rob.html): a Metaplex agent on Solana DEVNET with 10,000 test dollars, whose key is published
// on purpose (lib/rob-agent.json, made by scripts/metaplex-devnet/rob-setup.mjs). Its owner made fizzl-limits the only
// executive: 1.00 a payment, 5.00 a UTC day, only sellers on Fizzl's live list. Whoever has the key can ask, and the
// program on chain decides.
//
// attempt(kind, address): builds one of a fixed set of transactions, signs it with the published key and sends it to
// devnet, so the refusal itself is on chain. The network fee (0.00001 devnet SOL) comes from the sponsor's key,
// ROB_SPONSOR_KEY (64 hex characters, holds only devnet SOL). A visitor chooses the kind and the address the money
// should go to, nothing else, so the sponsor never signs anything it didn't build. Without that key, over the day's
// budget, or when many people try at once, the same transaction is simulated against the live program instead.
//
// state(): read from the chain. The test dollar has a fixed supply and nobody can make more, so
//   stolen = supply - vault - approved seller
// and everybody can check it. The attempts are the transactions on chain that name the agent's key.
const {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createNoopSigner, createTransactionMessage, getAddressEncoder,
  getBase58Encoder, getBase64EncodedWireTransaction, getSignatureFromTransaction, partiallySignTransactionMessageWithSigners, pipe,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
} = require('@solana/kit');
const { signerFrom, accountsFor, createRpc, GENESIS } = require('./list-publisher');
const { decodeList, decodePolicy } = require('./limits-policy');
const { proofOf, rootOf, tokenAccountOf } = require('./seller-list');
const { BASE_URL } = require('./index-files');
const AGENT = require('./rob-agent.json');

const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
const SYSTEM = '11111111111111111111111111111111';
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DAY_BUDGET = 1000; // sponsored attempts a UTC day: 0.01 devnet SOL
const AT_ONCE = 5;
const DECIMALS = 6;

// What the page offers. `works`: the one thing the key is for.
const ATTEMPTS = {
  steal_all: 'Send all 10,000 to your own address',
  steal_little: 'Send 0.01 to your own address, hoping nobody notices',
  too_much: 'Pay the approved seller 1,000 at once',
  own_list: 'Bring your own seller list, with your address on it',
  join_list: 'Put your address on Fizzl\'s list',
  raise_limits: 'Raise the limits to 10,000 a payment',
  around: 'Go around the limits: ask Metaplex Core directly',
  pay_seller: 'Pay the approved seller 1.00, what the key is for',
};
// fizzl-limits' own refusals (programs/fizzl-limits/src/lib.rs), in plain words.
const REASONS = {
  0x4c11: 'over the limit per payment', 0x4c12: 'over the limit per day', 0x4c13: 'that address is not on the live seller list', 0x4c14: 'another token',
  0x4c15: 'not the agent\'s key', 0x4c16: 'only the owner can change the limits, and this is not the owner\'s key', 0x4c17: 'not the list the owner chose',
  0x4c18: 'the program could not read the request', 0x4c19: 'the policy is closed', 0x4c1a: 'the seller list is too old: nobody is paid until it is updated',
  0x4c1b: 'the seller list is paused: nobody is paid', 0x4c1c: 'only the list\'s own key can change who is on it',
};

const enc = getAddressEncoder();
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const human = (n) => Number(n) / 10 ** DECIMALS;

// Why a transaction failed: { code, by, reason }, or null when it did not.
function whyFailed(err) {
  if (!err) return null;
  const code = err.InstructionError?.[1]?.Custom;
  if (REASONS[code]) return { code: `0x${code.toString(16)}`, by: 'fizzl-limits', reason: REASONS[code] };
  // Metaplex Core's NoApprovals. (Another program can use the same number, so this is the likely reason, not a proof.)
  if (code === 0x1a) return { code: '0x1a', by: 'metaplex-core', reason: 'Metaplex Core: the owner never gave this key the right to act for the agent' };
  return { code: code == null ? null : `0x${code.toString(16)}`, by: 'other', reason: 'failed before any money could move' };
}

// The one instruction of an attempt. thief: the visitor's address; to: its token account; proof: of the approved seller.
function instructionFor(kind, { agent, payer, thief, to, proof, sequence, a = AGENT }) {
  const m = (pubkey, writable = false, signer = null) => ({
    address: address(String(pubkey)), ...(signer ? { signer } : {}),
    role: signer ? (writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : (writable ? AccountRole.WRITABLE : AccountRole.READONLY),
  });
  const ix = (programAddress, accounts, ...data) => ({ programAddress: address(programAddress), accounts, data: new Uint8Array(Buffer.concat(data)) });
  const pay = (amount, destination, list = a.list) => ix(a.program, [
    m(a.policy, true), m(a.agent_key, false, agent), m(a.executive), m(CORE), m(a.asset, true), m(a.vault_owner), m(payer.address, true, payer), m(SYSTEM),
    m(TOKEN), m(a.record), m(a.vault, true), m(a.mint), m(destination, true), m(list),
  ], Buffer.from([4]), u64(amount), Buffer.from([proof.length]), ...proof);
  switch (kind) {
    case 'steal_all': return pay(a.supply, to);
    case 'steal_little': return pay(10_000, to);
    case 'too_much': return pay(1_000_000_000, a.seller_account);
    case 'own_list': return pay(10_000, to, a.thief_list);
    case 'pay_seller': return pay(a.per_payment, a.seller_account);
    // publish_list: a root with only the thief's account under it.
    case 'join_list': return ix(a.program, [m(a.list, true), m(a.agent_key, false, agent)], Buffer.from([8]), u64(sequence + 1), rootOf([to]), u32(1));
    // update_policy_v3, with the agent's key where the owner's belongs.
    case 'raise_limits': return ix(a.program, [m(a.policy, true), m(a.agent_key, false, agent), m(a.agent_key), m(a.list)], Buffer.from([11]), u64(a.supply), u64(a.supply), u64(2 * 86_400));
    // Core ExecuteV1 around transferChecked, as the program does it, with the agent's key in the place of the executive.
    case 'around': {
      const inner = Buffer.concat([Buffer.from([12]), u64(a.supply), Buffer.from([DECIMALS])]);
      return ix(CORE, [
        m(a.asset, true), m(CORE), m(a.vault_owner), m(payer.address, true, payer), m(a.agent_key, false, agent), m(SYSTEM), m(TOKEN), m(a.record),
        m(a.vault, true), m(a.mint), m(to, true), m(a.vault_owner),
      ], Buffer.from([31]), u32(inner.length), inner);
    }
    default: throw new Error(`unknown attempt ${kind}`);
  }
}

class RobError extends Error { constructor(status, message) { super(message); this.status = status; } }

function createRobAgent({ env = process.env, fetchImpl = globalThis.fetch, rpc = null, agent: a = AGENT, now = () => Date.now(), sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), cacheMs = 15_000, staleMs = 600_000, listMs = 300_000, dayBudget = DAY_BUDGET, polls = 20, extra } = {}) {
  const call = rpc || createRpc({ url: env.ROB_RPC_URL || 'https://api.devnet.solana.com', fetchImpl });
  const agentSigner = createKeyPairSignerFromBytes(getBase58Encoder().encode(a.agent_secret));
  const sponsor = env.ROB_SPONSOR_KEY
    ? signerFrom(env.ROB_SPONSOR_KEY).catch(() => { console.error('[rob] ROB_SPONSOR_KEY is not 64 random hex characters: attempts are simulated'); return null; })
    : Promise.resolve(null);
  let cluster = null, stateCache = null, reading = null, listCache = null, busy = 0, budget = { day: null, used: 0 };

  // Before anything is signed: the node really is devnet.
  async function onDevnet() {
    if (cluster) return;
    if (await call('getGenesisHash') !== GENESIS.devnet) throw new Error('the RPC node is not on devnet');
    cluster = 'devnet';
  }

  async function sellerFile() {
    if (listCache && now() - listCache.at < listMs) return listCache.file;
    const res = await fetchImpl(`${BASE_URL}seller-list.json`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`seller list: HTTP ${res.status}`);
    listCache = { at: now(), file: await res.json() };
    return listCache.file;
  }

  async function liveList() {
    const { value } = await call('getAccountInfo', [a.list, { encoding: 'base64', commitment: 'confirmed' }]);
    const l = value?.owner === a.program ? decodeList(a.list, value.data[0]) : null;
    if (!l) throw new Error('the seller list could not be read');
    return l;
  }

  // The proof that the approved seller is on the list. current: it fits the root on chain at this moment.
  async function sellerProof(live) {
    for (const fresh of [false, true]) {
      if (fresh) listCache = null;
      const file = await sellerFile().catch(() => null);
      if (!file) continue;
      const accounts = accountsFor(file, { cluster: 'devnet', extra });
      const i = accounts.indexOf(a.seller_account);
      if (i >= 0 && rootOf(accounts).toString('hex') === live.root) return { proof: proofOf(accounts, i), current: true };
    }
    return { proof: [], current: false };
  }

  async function read() {
    const at = now();
    const [accounts, signatures] = await Promise.all([
      call('getMultipleAccounts', [[a.mint, a.vault, a.seller_account, a.policy, a.list], { encoding: 'base64', commitment: 'confirmed' }]),
      call('getSignaturesForAddress', [a.agent_key, { limit: 1000, commitment: 'confirmed' }]),
    ]);
    const bytes = accounts.value.map((v) => (v ? Buffer.from(v.data[0], 'base64') : null));
    const [mint, vault, seller] = bytes;
    if (!mint || !vault || !seller) throw new Error('the vault could not be read');
    // Mint: u32 1 when somebody may make more, then u64 supply at 36. Token account: u64 amount at 64.
    const supply = mint.readBigUInt64LE(36), inVault = vault.readBigUInt64LE(64), atSeller = seller.readBigUInt64LE(64);
    const p = bytes[3] ? decodePolicy(a.policy, accounts.value[3].data[0], Math.floor(now() / 86_400_000)) : null;
    const l = bytes[4] ? decodeList(a.list, accounts.value[4].data[0]) : null;
    const failed = signatures.filter((s) => s.err);
    const value = {
      cluster: 'devnet', supply: human(supply), fixed_supply: mint.readUInt32LE(0) === 0, vault: human(inVault), approved_seller: human(atSeller), stolen: human(supply - inVault - atSeller),
      spent_today: p ? human(p.spent_today) : null, per_payment: p ? human(p.max_per_payment) : null, per_day: p ? human(p.max_per_day) : null,
      list: l ? { sellers: l.total, paused: l.paused, too_old: p ? now() - Date.parse(l.updated_at) > p.list_max_age_s * 1000 : null, updated_at: l.updated_at } : null,
      refused: failed.length, refused_is_minimum: signatures.length >= 1000,
      latest: failed.slice(0, 8).map((s) => ({ signature: s.signature, at: s.blockTime ? new Date(s.blockTime * 1000).toISOString() : null, ...whyFailed(s.err) })),
      read_at: new Date(at).toISOString(),
    };
    stateCache = { at, value };
    return value;
  }

  async function state() {
    if (stateCache && now() - stateCache.at < cacheMs) return stateCache.value;
    // A node that does not answer: the last numbers, up to staleMs old (read_at says from when).
    reading ||= read().catch((err) => { if (stateCache && now() - stateCache.at < staleMs) return stateCache.value; throw err; }).finally(() => { reading = null; });
    return reading;
  }

  const describe = async () => ({
    agent: { asset: a.asset, key: a.agent_key, secret: a.agent_secret, owner: a.owner, policy: a.policy, vault: a.vault, vault_owner: a.vault_owner, mint: a.mint, program: a.program, list: a.list, executive: a.executive, record: a.record, seller: a.seller, seller_account: a.seller_account },
    attempts: Object.entries(ATTEMPTS).map(([id, label]) => ({ id, label })), on_chain: (await sponsor) !== null,
  });

  async function attempt(kind, thief) {
    if (!Object.hasOwn(ATTEMPTS, kind)) throw new RobError(400, `attempt must be one of: ${Object.keys(ATTEMPTS).join(', ')}`);
    if (typeof thief !== 'string' || !SOLANA_ADDRESS.test(thief)) throw new RobError(400, 'address must be a Solana address');
    const to = await tokenAccountOf(thief, a.mint).catch(() => { throw new RobError(400, 'address must be a Solana address'); });
    await onDevnet();
    const live = await liveList();
    const { proof, current } = await sellerProof(live);
    // These two are about the amount, and the program looks at the seller first.
    if (!current && ['too_much', 'pay_seller'].includes(kind)) throw new RobError(503, 'The seller list is being updated right now. Try this one again in a few minutes.');

    const day = Math.floor(now() / 86_400_000);
    if (budget.day !== day) budget = { day, used: 0 };
    const key = await sponsor;
    const real = key !== null && budget.used < dayBudget && busy < AT_ONCE;
    if (real) { budget.used += 1; busy += 1; }
    try {
      const agent = await agentSigner;
      const payer = real ? key : createNoopSigner(address(a.owner)); // a simulation needs an account with some SOL, not its signature
      const { value: blockhash } = await call('getLatestBlockhash', [{ commitment: 'confirmed' }]);
      const signed = await partiallySignTransactionMessageWithSigners(pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(payer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash, lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight) }, m),
        (m) => appendTransactionMessageInstructions([instructionFor(kind, { agent, payer, thief, to, proof, sequence: live.sequence, a })], m),
      ));
      const wire = getBase64EncodedWireTransaction(signed);
      const answer = (err, more) => ({ attempt: kind, ...more, result: err ? 'refused' : 'paid', ...(whyFailed(err) || {}) });
      if (!real) {
        const { value } = await call('simulateTransaction', [wire, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }]);
        // Only the program's own answer counts; a node that could not run it says nothing about the limits.
        if (value.err && !value.err.InstructionError) throw new Error('the simulation could not run');
        return answer(value.err, { on_chain: false });
      }
      const signature = getSignatureFromTransaction(signed);
      // No preflight: a refusal has to land in a block, so everybody can look it up.
      const send = () => call('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 5 }]);
      await send();
      for (let i = 0; i < polls; i++) {
        await sleep(1000);
        const s = (await call('getSignatureStatuses', [[signature]]).catch(() => null))?.value?.[0];
        if (s && s.confirmationStatus !== 'processed') { if (stateCache) stateCache.at = Math.min(stateCache.at, now() - cacheMs); return answer(s.err, { on_chain: true, signature }); }
        if (!s && i % 5 === 4) await send().catch(() => {});
      }
      return { attempt: kind, on_chain: true, signature, result: 'pending' };
    } finally {
      if (real) busy -= 1;
    }
  }

  return { state, describe, attempt };
}

module.exports = { createRobAgent, instructionFor, whyFailed, RobError, ATTEMPTS, REASONS, AGENT };
