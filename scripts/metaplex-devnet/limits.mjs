// Devnet test of programs/fizzl-limits: the owner's spending limits enforced ON CHAIN, with no executive key at all.
//
// delegate.mjs (weeks 2-3) gives the agent's execution right to an executive KEY and puts the owner's limits in front
// of that key, in our server (lib/executive-guard.js). Here the executive is a PDA of the fizzl-limits program: nobody
// holds a key for it, so the only way to spend through the delegation is the program's `pay`, which signs only inside
// the policy the owner wrote on chain. The agent's own hot key asks for payments; if it leaks, it can still spend at
// most the day limit, and only to the owner's sellers.
//
//   node limits.mjs          set up once (executive profile of the PDA, the owner's delegation, the policy), then:
//                            pay 0.02 to seller 1 (ok), 0.03 (refused on chain: over the per-payment limit), seller 3
//                            (refused: not on the list), a stranger's key asks (refused), seller 2 twice (ok, the day
//                            is at 0.06), one more (refused: over the day limit)
//   node limits.mjs close    the owner closes the policy: every payment after it is refused
//   node limits.mjs t22      Token-2022 (threat model, open point): the owner points the policy at a Token-2022 test
//                            mint with a 1% transfer fee: 0.02 is counted at 0.02 although the seller receives
//                            0.0198, so a fee never lets more through; over the payment and day limits is still
//                            refused. Then a mint with a transfer hook: the payment fails closed (the program passes
//                            no hook accounts), nothing moves. Finally the original policy is restored.
//   node limits.mjs v2       policy v2 (Merkle root of sellers): the owner swaps the policy for a v2 policy whose seller
//                            root covers 200 token accounts (the two real sellers among them); the agent pays seller 2
//                            with its proof (ok), a stranger's account with a borrowed proof (refused), 0.03 (refused),
//                            a v1-style payment without a proof (refused); then the original v1 policy is restored
//   node limits.mjs agentos  the v2 run with an outside reader: Agent OS Protocol 4.5.0 (AOS_MODULE = path to
//                            @agent-os-protocol/concordium-commerce's dist/fizzl-limits-solana.js) builds the root, the
//                            proofs and the pay data, decodes the on-chain policy and pre-checks each payment; the
//                            program must give the same answer; then the v1 policy is restored byte for byte
//   node limits.mjs x402     the same payment as an x402 payment settled by Fizzl's Solana facilitator (devnet, with
//                            this program allowed through SOLANA_FACILITATOR_EXTRA_PROGRAMS): the agent's hot key signs,
//                            the facilitator pays the fee and settles; a payment over the limit is refused at verify,
//                            because the chain would refuse it
//
//   node limits.mjs live     policy v3 (a live seller list): an updater key publishes the list, the owner's policy follows
//                            it. SELLER_LIST=<file> takes the real sellers of scripts/seller-list.js (their mainnet USDC
//                            accounts, never paid here) next to the two test sellers; without it 200 random ones. The
//                            agent pays seller 2; seller 2 drops off the list and the same payment is refused, while
//                            seller 1 is still paid; seller 2 is repaired, comes back and is paid again; a thief's own
//                            list and a paused list are refused. Its list is number 1 of the same admin (LIST_ID): number 0 is
//                            the real one, which the robot updates (.github/workflows/limits-list.yml).
//   node limits.mjs robot <address>   the admin names this address as the updater of list LIST_ID (0), makes the list first
//                            when there is none, and sends the robot devnet SOL for its fees. A new updater pauses the
//                            list until it publishes: do it when there is a list of today or yesterday to publish.
//   node limits.mjs follow   the owner points the v3 policy at list 0, and the agent pays seller 1 through it with the
//                            proof from SELLER_LIST=<the file the robot published>
//   node limits.mjs trust    policy v4 (trust steps): 20 test dollars a payment, 50 a day, but sellers with fewer than 14
//                            good days get 1 a day, all of them together, and those with fewer than 28 get 5. A thief with
//                            the agent's key and three new shops on the list gets 1 in all; a proven seller is paid 20. Then
//                            one shop reaches 28 good days and is paid 20 too, without the owner signing anything. Its
//                            list is number 3 (LIST_ID), with SELLER_LIST's real sellers next to the test ones.
//                            LIST_ID=0 SELLER_LIST=<the file the robot published> uses the real list: the test sellers of
//                            lib/seller-list-extra.json, without the last step.
//   SEND_REFUSED=1           sends the payments that are refused too, so that they are on the chain as failed transactions
//
// SOLANA_LOCAL=1 with DEVNET_RPC_URL=http://127.0.0.1:8899 runs any mode on a local solana-test-validator (with Core and
// the agent programs loaded) instead of devnet. DEVNET_KEYS_DIR moves the throwaway keys out of this folder.
//
// Uses the agent asset, owner, mint and sellers of delegate.mjs (.devnet-exec/state.json). Devnet only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createNoopSigner, createSignerFromKeypair, generateSigner, keypairIdentity, publicKey, sol, transactionBuilder } from '@metaplex-foundation/umi';
import { base58, base64, string, publicKey as pkSer } from '@metaplex-foundation/umi/serializers';
import { mplCore } from '@metaplex-foundation/mpl-core';
import { createTokenIfMissing, findAssociatedTokenPda, mintTokensTo, mplToolbox, setComputeUnitLimit, setComputeUnitPrice, transferSol } from '@metaplex-foundation/mpl-toolbox';
import {
  delegateExecutionV1, findAgentIdentityV1Pda, findExecutionDelegateRecordV1Pda, findExecutiveProfileV1Pda,
  mplAgentIdentity, mplAgentTools, safeFetchExecutionDelegateRecordV1,
} from '@metaplex-foundation/mpl-agent-registry';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const PROGRAM = publicKey(process.env.LIMITS_PROGRAM || 'HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q');
const TOKEN = publicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022 = publicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const ATA_PROGRAM = publicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const MEMO = publicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const CORE = publicKey('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
const TOOLS = publicKey('TLREGni9ZEyGC3vnPZtqUh95xQ8oPqJSvNjvB7FGK8S');
const SYSTEM = publicKey('11111111111111111111111111111111');
const DIR = process.env.DEVNET_KEYS_DIR || path.join(HERE, '.devnet-exec');
// fizzl-limits errors are 0x4c10 + n, apart from token program errors (SPL Token's InsufficientFunds is also 1).
const ERRORS = { 0x4c11: 'over the per-payment limit', 0x4c12: 'over the day limit', 0x4c13: 'seller not on the owner\'s list', 0x4c14: 'wrong token', 0x4c15: 'not the agent\'s key', 0x4c16: 'not the owner', 0x4c17: 'bad account', 0x4c18: 'bad data', 0x4c19: 'policy closed', 0x4c1a: 'the seller list is too old', 0x4c1b: 'the seller list is paused', 0x4c1c: 'not the list\'s key', 0x4c1d: 'over what sellers with so few good days may get' };
const MAX_PER_PAYMENT = 20_000n; // 0.02 of the 6-decimal test token
const MAX_PER_DAY = 60_000n; // 0.06 a UTC day
const mode = process.argv[2] || 'run';
if (!['run', 'close', 'x402', 't22', 'v2', 'agentos', 'live', 'robot', 'follow', 'trust'].includes(mode)) throw new Error('usage: node limits.mjs [run | close | x402 | t22 | v2 | agentos | live | robot <address> | follow | trust]');

const umi = createUmi(RPC, 'confirmed').use(mplCore()).use(mplToolbox()).use(mplAgentIdentity()).use(mplAgentTools());
const genesis = await umi.rpc.call('getGenesisHash', []);
const local = process.env.SOLANA_LOCAL === '1' && ['127.0.0.1', 'localhost'].includes(new URL(RPC).hostname);
if (!local && !String(genesis).startsWith(DEVNET_GENESIS)) throw new Error(`not devnet (genesis ${genesis}); refusing to run`);

const keyFile = (name) => path.join(DIR, `${name}.json`);
function loadOrCreate(name) {
  if (!fs.existsSync(keyFile(name))) fs.writeFileSync(keyFile(name), JSON.stringify([...generateSigner(umi).secretKey]), { mode: 0o600 });
  return umi.eddsa.createKeypairFromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(keyFile(name)))));
}
const s = JSON.parse(fs.readFileSync(path.join(DIR, 'state.json')));
const feePayer = createSignerFromKeypair(umi, loadOrCreate('fee-payer'));
const owner = createSignerFromKeypair(umi, loadOrCreate('owner'));
const agentKey = createSignerFromKeypair(umi, loadOrCreate('limits-agent')); // the agent runtime's hot key
const strangerKey = createSignerFromKeypair(umi, loadOrCreate('limits-stranger'));
umi.use(keypairIdentity(loadOrCreate('fee-payer')));
const sig58 = (x) => base58.deserialize(x)[0];
const seed = (text) => string({ size: 'variable' }).serialize(text);

const [executive] = umi.eddsa.findPda(PROGRAM, [seed('executive')]);
const [policy] = umi.eddsa.findPda(PROGRAM, [seed('policy'), pkSer().serialize(s.asset)]);
const [profile] = findExecutiveProfileV1Pda(umi, { authority: executive });
const [record] = findExecutionDelegateRecordV1Pda(umi, { executiveProfile: profile, agentAsset: publicKey(s.asset) });
const ata = (owner_) => findAssociatedTokenPda(umi, { mint: publicKey(s.mint), owner: publicKey(owner_) })[0];
const sellerAtas = [ata(s.sellers[0]), ata(s.sellers[1])];
const notListed = ata(s.stranger); // a real token account of the test token, not on the owner's list
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey: publicKey(pubkey), isSigner, isWritable });
const ix = (keys, data, signers) => ({ instruction: { programId: PROGRAM, keys, data: Uint8Array.from(data) }, signers, bytesCreatedOnChain: 0 });
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return [...b]; };
const limitsData = () => [...u64(MAX_PER_PAYMENT), ...u64(MAX_PER_DAY), sellerAtas.length, ...sellerAtas.flatMap((k) => [...pkSer().serialize(k)])];

async function send(items, label) {
  const b = items.reduce((t, i) => t.add(i), transactionBuilder());
  const r = await b.sendAndConfirm(umi, { confirm: { commitment: 'confirmed' } });
  console.log(`${label}: ${sig58(r.signature)}`);
  return sig58(r.signature);
}

// A payment the program must refuse: simulate it and read the program's custom error. Only the error we expect counts as
// a refusal (`expected`, a fizzl-limits code; 'other' for a refusal by another program): a node that lost the blockhash
// also answers with an error, and that says nothing about the limits.
async function refused(items, label, expected) {
  const b = items.reduce((t, i) => t.add(i), transactionBuilder());
  const tx = await b.buildAndSign(umi);
  const sim = await umi.rpc.call('simulateTransaction', [Buffer.from(umi.transactions.serialize(tx)).toString('base64'), { encoding: 'base64', sigVerify: true, commitment: 'confirmed' }]);
  const err = sim.value?.err;
  const code = err?.InstructionError?.[1]?.Custom;
  const why = (sim.value?.logs || []).find((l) => l.includes('fizzl-limits:'));
  if (!err) { console.error(`FAIL ${label}: the chain would have accepted it`); process.exitCode = 1; return; }
  if (expected === 'other' ? ERRORS[code] || !err.InstructionError : code !== expected) {
    console.error(`FAIL ${label}: expected ${expected === 'other' ? 'a refusal by another program' : `0x${expected?.toString(16)}`}, got ${JSON.stringify(err)}`);
    process.exitCode = 1;
    return;
  }
  let sent = '';
  if (process.env.SEND_REFUSED === '1') {
    const signature = await umi.rpc.sendTransaction(tx, { skipPreflight: true });
    const { value } = await umi.rpc.confirmTransaction(signature, { strategy: { type: 'blockhash', ...(await umi.rpc.getLatestBlockhash()) }, commitment: 'confirmed' });
    if (value.err?.InstructionError?.[1]?.Custom !== code) { console.error(`FAIL ${label}: on chain ${JSON.stringify(value.err)}`); process.exitCode = 1; }
    sent = ` ${sig58(signature)}`;
  }
  console.log(`${label}:${sent} refused on chain (error ${code != null ? `0x${Number(code).toString(16)}` : JSON.stringify(err)}: ${ERRORS[code] || 'see logs'})${why ? ` [${why.replace(/^Program log: /, '')}]` : ''}`);
}

// payer: who pays Core's execute fee (the fee payer here; the agent's own key in an x402 payment, where the
// facilitator's fee payer must not appear in any instruction).
// coin: { token program, mint, source } of the policy's token (default: the SPL test token of delegate.mjs).
const payIx = (amount, destination, signer = agentKey, payer = feePayer, coin = { token: TOKEN, mint: s.mint, source: s.signerAta }) => ix([
  meta(policy, false, true), meta(signer.publicKey, true), meta(executive), meta(CORE), meta(s.asset, false, true),
  meta(s.assetSigner), meta(payer.publicKey, true, true), meta(SYSTEM), meta(coin.token), meta(record),
  meta(coin.source, false, true), meta(coin.mint), meta(destination, false, true),
], [4, ...u64(amount)], [signer, payer]);

const exists = async (address) => (await umi.rpc.getAccount(publicKey(address))).exists;

// Setup, once: the PDA's executive profile, the owner's delegation to it, the policy.
if (!(await exists(profile))) {
  await send([ix([meta(executive), meta(profile, false, true), meta(feePayer.publicKey, true, true), meta(TOOLS), meta(SYSTEM)], [0], [feePayer])],
    'executive profile of the program PDA');
}
if (!(await safeFetchExecutionDelegateRecordV1(umi, record))) {
  await send([delegateExecutionV1(umi, {
    executiveProfile: profile, agentAsset: publicKey(s.asset), agentIdentity: findAgentIdentityV1Pda(umi, { asset: publicKey(s.asset) }),
    payer: feePayer, authority: owner,
  })], 'owner delegates execution to the program PDA');
}
if (mode === 't22') {
  const raw = (programId, keys, data, signers) => ({ instruction: { programId, keys, data: Uint8Array.from(data) }, signers, bytesCreatedOnChain: 0 });
  const ata22 = (owner_, mint) => umi.eddsa.findPda(ATA_PROGRAM, [pkSer().serialize(owner_), pkSer().serialize(TOKEN_2022), pkSer().serialize(mint)])[0];
  const u16 = (n) => [n & 0xff, n >> 8];
  const policyBytes = async () => (await umi.rpc.getAccount(policy)).data;
  const spentToday = async () => new DataView((await policyBytes()).buffer).getBigUint64(154, true);
  const balance = async (a) => BigInt((await umi.rpc.call('getTokenAccountBalance', [String(a), { commitment: 'confirmed' }])).value.amount);
  const setPolicy = async (mint, sellers, perDay, label) => {
    if (await exists(policy)) await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the policy');
    const data = [...u64(MAX_PER_PAYMENT), ...u64(perDay), sellers.length, ...sellers.flatMap((k) => [...pkSer().serialize(k)])];
    await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(mint), meta(SYSTEM)], [1, ...data], [owner])], label);
  };
  // A Token-2022 test mint with one extension (6 decimals, the fee payer mints), the agent's and the sellers' token
  // accounts, and 0.20 minted to the agent's wallet (its asset signer).
  async function makeMint(kind) {
    const mint = generateSigner(umi);
    const space = kind === 'fee' ? 278 : 234; // 165 + account type + TLV: TransferFeeConfig 108 / TransferHook 64
    const ext = kind === 'fee'
      ? [26, 0, 1, ...pkSer().serialize(feePayer.publicKey), 1, ...pkSer().serialize(feePayer.publicKey), ...u16(100), ...u64(1_000_000n)] // 1%, max 1.0
      : [36, 0, ...pkSer().serialize(feePayer.publicKey), ...pkSer().serialize(MEMO)]; // hook program: any program; no extra accounts set up
    const { createAccount } = await import('@metaplex-foundation/mpl-toolbox');
    const lamports = await umi.rpc.getRent(space);
    const holders = [s.assetSigner, ...s.sellers];
    const accounts = holders.map((h) => ata22(h, mint.publicKey));
    await send([
      createAccount(umi, { newAccount: mint, payer: feePayer, lamports, space, programId: TOKEN_2022 }),
      raw(TOKEN_2022, [meta(mint.publicKey, false, true)], ext, []),
      raw(TOKEN_2022, [meta(mint.publicKey, false, true)], [20, 6, ...pkSer().serialize(feePayer.publicKey), 0], []),
      ...holders.map((h, i) => raw(ATA_PROGRAM, [meta(feePayer.publicKey, true, true), meta(accounts[i], false, true), meta(h), meta(mint.publicKey), meta(SYSTEM), meta(TOKEN_2022)], [1], [feePayer])),
      raw(TOKEN_2022, [meta(mint.publicKey, false, true), meta(accounts[0], false, true), meta(feePayer.publicKey, true)], [14, ...u64(200_000n), 6], [feePayer]),
    ], `Token-2022 test mint with a transfer ${kind === 'fee' ? 'fee (1%)' : 'hook'}: ${mint.publicKey}`);
    return { token: TOKEN_2022, mint: mint.publicKey, source: accounts[0], sellers: accounts.slice(1) };
  }

  const fee = await makeMint('fee');
  await setPolicy(fee.mint, fee.sellers, MAX_PER_DAY, 'owner points the policy at it (0.02 a payment, 0.06 a day)');
  const before = await balance(fee.sellers[0]);
  await send([payIx(20_000n, fee.sellers[0], agentKey, feePayer, fee)], 'pay 0.02 to seller 1');
  const got = (await balance(fee.sellers[0])) - before;
  const counted = await spentToday();
  console.log(`  seller received ${Number(got) / 1e6} (fee ${Number(20_000n - got) / 1e6} withheld), policy counted ${Number(counted) / 1e6}`);
  if (got !== 19_800n || counted !== 20_000n) { console.error('FAIL: expected 0.0198 received and 0.02 counted'); process.exitCode = 1; }
  await refused([payIx(30_000n, fee.sellers[0], agentKey, feePayer, fee)], 'pay 0.03', 0x4c11);
  await send([payIx(20_000n, fee.sellers[1], agentKey, feePayer, fee)], 'pay 0.02 to seller 2 (day 0.04)');
  await send([payIx(20_000n, fee.sellers[1], agentKey, feePayer, fee)], 'pay 0.02 to seller 2 (day 0.06)');
  await refused([payIx(1n, fee.sellers[0], agentKey, feePayer, fee)], 'pay 0.000001 more today (the fees did not free any room)', 0x4c12);
  await refused([payIx(10_000n, sellerAtas[0], agentKey, feePayer, fee)], 'pay to the seller\'s account of the OTHER token', 0x4c13);

  const hook = await makeMint('hook');
  await setPolicy(hook.mint, hook.sellers, MAX_PER_DAY, 'owner points the policy at the hook mint');
  const hookBefore = await balance(hook.source);
  await refused([payIx(10_000n, hook.sellers[0], agentKey, feePayer, hook)], 'pay 0.01 in a token with a transfer hook', 'other');
  if ((await balance(hook.source)) !== hookBefore) { console.error('FAIL: tokens moved'); process.exitCode = 1; }

  await setPolicy(s.mint, sellerAtas, 100_000n, 'restore: the original policy (test token, 0.02 a payment, 0.10 a day)');
  process.exit(process.exitCode || 0);
}
if (mode === 'v2') {
  const { createHash, randomBytes } = await import('node:crypto');
  const sha = (...parts) => createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
  // The program's Merkle rules (lib.rs): leaf sha256(0x00 || account), node sha256(0x01 || lower || higher).
  const leaf = (k) => sha([0], pkSer().serialize(k));
  const node = (a, b) => (Buffer.compare(a, b) <= 0 ? sha([1], a, b) : sha([1], b, a));
  const up = (level) => Array.from({ length: Math.ceil(level.length / 2) }, (_, i) => (level[2 * i + 1] ? node(level[2 * i], level[2 * i + 1]) : level[2 * i]));
  const rootOf = (keys) => { let l = keys.map(leaf); while (l.length > 1) l = up(l); return l[0]; };
  const proofOf = (keys, index) => { let l = keys.map(leaf); let i = index; const p = []; while (l.length > 1) { if ((i ^ 1) < l.length) p.push(l[i ^ 1]); l = up(l); i >>= 1; } return p; };
  // 200 sellers: the two real seller accounts at 17 and 143, the rest random addresses (never paid).
  const sellers = Array.from({ length: 200 }, () => publicKey(randomBytes(32)));
  sellers[17] = sellerAtas[0];
  sellers[143] = sellerAtas[1];
  const root = rootOf(sellers);
  const v2Limits = [...u64(MAX_PER_PAYMENT), ...u64(100_000n), ...root, ...[200, 0, 0, 0]];
  const pay2 = (amount, destination, proof) => { const p = payIx(amount, destination); p.instruction.data = Uint8Array.from([4, ...u64(amount), proof.length, ...proof.flatMap((x) => [...x])]); return p; };
  if (await exists(policy)) await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the v1 policy');
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(s.mint), meta(SYSTEM)], [5, ...v2Limits], [owner])],
    `owner writes a v2 policy: 0.02 a payment, 0.10 a day, 200 sellers under root ${root.toString('hex').slice(0, 16)}…`);
  const acct = await umi.rpc.getAccount(policy);
  console.log(`  policy is now ${acct.data.length} bytes, version ${acct.data[0]} (a v1 reader refuses it: size and version)`);
  await send([pay2(20_000n, sellerAtas[1], proofOf(sellers, 143))], `pay 0.02 to seller 2 with its ${proofOf(sellers, 143).length}-step proof`);
  await refused([pay2(10_000n, notListed, proofOf(sellers, 143))], 'pay 0.01 to a stranger\'s account with seller 2\'s proof', 0x4c13);
  await refused([pay2(30_000n, sellerAtas[0], proofOf(sellers, 17))], 'pay 0.03 to seller 1 (proof ok, over the per-payment limit)', 0x4c11);
  await refused([payIx(10_000n, sellerAtas[0])], 'pay 0.01 the v1 way (no proof) to a v2 policy', 0x4c18);
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the v2 policy');
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(s.mint), meta(SYSTEM)],
    [1, ...u64(MAX_PER_PAYMENT), ...u64(100_000n), sellerAtas.length, ...sellerAtas.flatMap((k) => [...pkSer().serialize(k)])], [owner])],
    'restore: the original v1 policy (0.02 a payment, 0.10 a day, 2 sellers)');
  process.exit(process.exitCode || 0);
}
if (['live', 'robot', 'follow', 'trust'].includes(mode)) {
  const require = createRequire(import.meta.url);
  const { rootOf, proofOf } = require('../../lib/seller-list.js'); // the same code that builds the real list
  const { placesFor, treeFor, rootFor, proofsFor } = require('../../lib/list-publisher.js');
  const { randomBytes } = await import('node:crypto');
  const admin = createSignerFromKeypair(umi, loadOrCreate('list-admin')); // a cold key: names the updater, nothing else
  const updater = createSignerFromKeypair(umi, loadOrCreate('list-updater')); // the robot's hot key: publishes roots
  const thief = strangerKey;
  const listOf = (who, id = 0) => umi.eddsa.findPda(PROGRAM, [seed('list'), pkSer().serialize(who), Uint8Array.from([id])])[0];
  const listId = Number(process.env.LIST_ID ?? ({ live: 1, trust: 3 }[mode] ?? 0));
  const list = listOf(admin.publicKey, listId);
  for (const k of [admin, thief]) {
    if ((await umi.rpc.getBalance(k.publicKey)).basisPoints < sol(0.003).basisPoints) await send([transferSol(umi, { destination: k.publicKey, amount: sol(0.005) })], 'devnet SOL for a list account');
  }
  const u32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
  const rootData = (accounts) => [...rootOf(accounts.map(String)), ...u32(accounts.length)];
  const file = process.env.SELLER_LIST ? JSON.parse(fs.readFileSync(process.env.SELLER_LIST)) : null;
  const others = file ? file.sellers.map((x) => x.token_account) : Array.from({ length: 200 }, () => String(publicKey(randomBytes(32))));
  const everyone = [...others, ...sellerAtas.map(String)].sort();
  const without2 = everyone.filter((a) => a !== String(sellerAtas[1]));
  const sequence = async () => { const a = await umi.rpc.getAccount(list); return a.exists ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(103, true) : 0n; };
  const publish = async (accounts, label) => {
    const next = (await sequence()) + 1n;
    if (next === 1n) return send([ix([meta(list, false, true), meta(admin.publicKey, true, true), meta(updater.publicKey), meta(SYSTEM)], [7, listId, ...rootData(accounts)], [admin])], `${label} (list ${list} created, update 1)`);
    return send([ix([meta(list, false, true), meta(updater.publicKey, true)], [8, ...u64(next), ...rootData(accounts)], [updater])], `${label} (update ${next})`);
  };
  const payLive = (amount, to, accounts, { follow = list } = {}) => {
    const i = accounts.indexOf(String(to));
    const proof = i < 0 ? proofOf(accounts, 0) : proofOf(accounts, i); // not on it: borrow someone else's proof
    const p = payIx(amount, to);
    p.instruction.data = Uint8Array.from([4, ...u64(amount), proof.length, ...proof.flatMap((x) => [...x])]);
    p.instruction.keys.push(meta(follow));
    return p;
  };
  const balance = async (a) => BigInt((await umi.rpc.call('getTokenAccountBalance', [String(a), { commitment: 'confirmed' }])).value.amount);

  if (mode === 'robot') {
    const robot = publicKey(process.argv[3]);
    if (!(await exists(list))) await send([ix([meta(list, false, true), meta(admin.publicKey, true, true), meta(robot), meta(SYSTEM)], [7, listId, ...rootData([])], [admin])], `list ${list} made, paused, updater ${robot}`);
    else if (String(pkSer().deserialize((await umi.rpc.getAccount(list)).data.slice(35, 67))[0]) === String(robot)) console.log(`${robot} already is the updater of list ${list}`);
    else await send([ix([meta(list, false, true), meta(admin.publicKey, true), meta(robot)], [9], [admin])], `updater of list ${list} is now ${robot}; paused until it publishes`);
    if ((await umi.rpc.getBalance(robot)).basisPoints < sol(0.05).basisPoints) await send([transferSol(umi, { destination: robot, amount: sol(0.1) })], 'devnet SOL for the robot\'s fees');
    process.exit(0);
  }
  if (mode === 'follow') {
    if (!file) throw new Error('SELLER_LIST=<the published file> is needed for the proof');
    const places = placesFor(file);
    const payReal = (amount, to) => { // a stranger borrows the first seller's proof
      const { v3 } = proofsFor(places, Math.max(0, places.findIndex((x) => x.account === String(to)))), p = payLive(amount, to, [String(to)]);
      p.instruction.data = Uint8Array.from([4, ...u64(amount), v3.length, ...v3.flatMap((x) => [...x])]);
      return p;
    };
    await send([ix([meta(policy, false, true), meta(owner.publicKey, true), meta(agentKey.publicKey), meta(list)],
      [11, ...u64(MAX_PER_PAYMENT), ...u64(100_000n), ...u64(2 * 86_400)], [owner])], `owner follows list ${list}, at most 2 days old`);
    await send([payReal(10_000n, sellerAtas[0])], 'pay 0.01 to seller 1 through the list the robot published');
    await refused([payReal(10_000n, notListed)], 'pay 0.01 to a stranger', 0x4c13);
    process.exit(process.exitCode || 0);
  }
  if (mode === 'trust') {
    const $ = (n) => BigInt(Math.round(n * 1e6)); // test dollars
    // Three new shops of one thief: token accounts of addresses whose keys nobody kept, made once.
    const shopFile = path.join(DIR, 'trust-shops.json');
    const owners = fs.existsSync(shopFile) ? JSON.parse(fs.readFileSync(shopFile)) : Array.from({ length: 3 }, () => String(generateSigner(umi).publicKey));
    if (!fs.existsSync(shopFile)) fs.writeFileSync(shopFile, JSON.stringify(owners));
    const shops = owners.map((o) => ata(o));
    const missing = [];
    for (const o of owners) if (!(await exists(ata(o)))) missing.push(createTokenIfMissing(umi, { mint: publicKey(s.mint), owner: publicKey(o) }));
    if (missing.length) await send(missing, `token accounts of the three new shops: ${shops.join(', ')}`);
    const [known, proven] = sellerAtas;
    if (await balance(s.signerAta) < $(60)) await send([mintTokensTo(umi, { mint: publicKey(s.mint), token: publicKey(s.signerAta), amount: $(1_000) })], '1,000 test dollars for the agent');

    const own = [{ account: String(known), days: 20 }, { account: String(proven), days: 30 }, ...shops.map((a, i) => ({ account: String(a), days: 7 + i }))];
    const placesWith = (days = {}) => (listId === 0 ? placesFor(file)
      : [...(file ? placesFor(file, { extra: {} }) : others.map((account) => ({ account, days: 30 }))), ...own.map((p) => ({ ...p, days: days[p.account] ?? p.days }))].sort((a, b) => (a.account < b.account ? -1 : 1)));
    const publishPlaces = async (places, label) => {
      const next = (await sequence()) + 1n, root = [...rootFor(places), ...u32(places.length)];
      if (next === 1n) return send([ix([meta(list, false, true), meta(admin.publicKey, true, true), meta(updater.publicKey), meta(SYSTEM)], [7, listId, ...root], [admin])], `${label} (list ${list} created, update 1)`);
      return send([ix([meta(list, false, true), meta(updater.publicKey, true)], [8, ...u64(next), ...root], [updater])], `${label} (update ${next})`);
    };
    let places = placesWith(), tree = treeFor(places);
    const payTrust = (amount, to, claimed) => {
      const { days, v4 } = proofsFor(places, places.findIndex((x) => x.account === String(to)), tree), p = payIx(amount, to);
      p.instruction.data = Uint8Array.from([4, ...u64(amount), claimed ?? days, v4.length, ...v4.flatMap((x) => [...x])]);
      p.instruction.keys.push(meta(list));
      return p;
    };
    if (listId === 0) {
      const live = (await umi.rpc.getAccount(list)).data.slice(67, 99);
      if (Buffer.compare(Buffer.from(live), rootFor(places))) throw new Error('the list on chain is not the one of SELLER_LIST');
    } else await publishPlaces(places, `the updater publishes ${places.length} sellers with their good days`);
    if (await exists(policy)) await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the old policy');
    await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(s.mint), meta(SYSTEM), meta(list)],
      [12, ...u64($(20)), ...u64($(50)), ...u64(2 * 86_400), 14, 28, ...u64($(1)), ...u64($(5))], [owner])], 'owner writes a v4 policy: 20 a payment, 50 a day; under 14 good days 1 a day in all, under 28 good days 5 a day in all');
    const before = await Promise.all([...shops, known, proven].map(balance));
    await refused([payTrust($(20), shops[0])], 'the stolen agent key pays 20.00 to the thief\'s new shop', 0x4c1d);
    await send([payTrust($(1), shops[0])], 'it gets 1.00 there, the most that new sellers get in a day');
    await refused([payTrust($(0.01), shops[0])], '0.01 more to the same shop', 0x4c1d);
    await refused([payTrust($(0.01), shops[1])], '0.01 to the thief\'s second shop', 0x4c1d);
    await refused([payTrust($(0.01), shops[2])], '0.01 to the thief\'s third shop', 0x4c1d);
    await refused([payTrust($(20), shops[1], 30)], '20.00 to the second shop, saying it has 30 good days', 0x4c13);
    await send([payTrust($(4), known)], '4.00 to a seller with 20 good days');
    await refused([payTrust($(0.01), known)], '0.01 more to it', 0x4c1d);
    await send([payTrust($(20), proven)], '20.00 to a seller with 30 good days');
    await refused([payTrust($(20.01), proven)], '20.01 to it', 0x4c11);
    const want = [1, 0, 0, 4, 20].map($);
    if (listId !== 0) {
      places = placesWith({ [shops[1]]: 28 }); tree = treeFor(places);
      await publishPlaces(places, 'three weeks later in the tests: the second shop has 28 good days');
      await send([payTrust($(20), shops[1])], '20.00 to it, and the owner signed nothing');
      want[1] = $(20);
    }
    const got = (await Promise.all([...shops, known, proven].map(balance))).map((b, i) => b - before[i]);
    if (got.some((g, i) => g !== want[i])) { console.error(`FAIL: received ${got}, expected ${want}`); process.exitCode = 1; }
    const d = Buffer.from((await umi.rpc.getAccount(policy)).data);
    console.log(`policy ${policy}: ${d.length} bytes, version ${d[0]}, spent ${d.readBigUInt64LE(154)}, under 14 good days ${d.readBigUInt64LE(220)}, under 28 ${d.readBigUInt64LE(228)}`);
    console.log(`program ${PROGRAM}  list ${list}`);
    process.exit(process.exitCode || 0);
  }

  await publish(everyone, `the updater publishes ${everyone.length} sellers${file ? ` (${others.length} real ones of ${file.index_day} and 2 test sellers)` : ''}`);
  if (await exists(policy)) await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the old policy');
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(s.mint), meta(SYSTEM), meta(list)],
    [10, ...u64(MAX_PER_PAYMENT), ...u64(100_000n), ...u64(2 * 86_400)], [owner])], 'owner writes a v3 policy: 0.02 a payment, 0.10 a day, only sellers on the live list, at most 2 days old');
  const start = await balance(sellerAtas[1]);
  await send([payLive(20_000n, sellerAtas[1], everyone)], 'pay 0.02 to seller 2');
  await publish(without2, 'seller 2 fails its tests and drops off');
  await refused([payLive(20_000n, sellerAtas[1], everyone)], 'the same payment, with its old proof', 0x4c13);
  await refused([payLive(10_000n, sellerAtas[1], without2)], 'pay 0.01 to seller 2 with another seller\'s proof', 0x4c13);
  await send([payLive(20_000n, sellerAtas[0], without2)], 'pay 0.02 to seller 1, still on the list');
  await publish(everyone, 'seller 2 is repaired, passes and comes back');
  await send([payLive(20_000n, sellerAtas[1], everyone)], 'pay 0.02 to seller 2 again (the owner signed nothing)');
  // The agent's key is stolen and the thief brings a list of their own, with their account on it.
  const own = listOf(thief.publicKey);
  if (!(await exists(own))) await send([ix([meta(own, false, true), meta(thief.publicKey, true, true), meta(thief.publicKey), meta(SYSTEM)], [7, 0, ...rootData([notListed])], [thief])], 'a thief makes a list with their own account on it');
  await refused([payLive(10_000n, notListed, [String(notListed)], { follow: own })], 'the stolen agent key pays the thief through the thief\'s list', 0x4c17);
  await refused([payLive(10_000n, notListed, everyone)], 'the stolen agent key pays the thief on the real list', 0x4c13);
  await refused([payLive(30_000n, sellerAtas[0], everyone)], 'pay 0.03 to seller 1 (over the per-payment limit)', 0x4c11);
  await publish([], 'the updater pauses the list');
  await refused([payLive(10_000n, sellerAtas[0], everyone)], 'pay 0.01 to seller 1 while the list is paused', 0x4c1b);
  await publish(everyone, 'the updater opens the list again');
  await send([ix([meta(list, false, true), meta(admin.publicKey, true), meta(updater.publicKey)], [9], [admin])], 'the admin names the updater anew (what it does after a leak): the list pauses');
  await refused([payLive(10_000n, sellerAtas[0], everyone)], 'pay 0.01 to seller 1 before the new updater has published', 0x4c1b);
  await publish(everyone, 'the new updater publishes');
  const got = (await balance(sellerAtas[1])) - start;
  if (got !== 40_000n) { console.error(`FAIL: seller 2 received ${got}, expected 40000`); process.exitCode = 1; }
  console.log(`program ${PROGRAM}  policy ${policy}  list ${list}`);
  process.exit(process.exitCode || 0);
}
if (mode === 'agentos') {
  // Agent OS Protocol 4.5.0 (@agent-os-protocol/concordium-commerce, src/fizzl-limits-solana.ts) against the live program:
  // root, proof and pay data built by Agent OS, the on-chain v2 policy decoded and the spend pre-checked by Agent OS.
  const { createHash, randomBytes } = await import('node:crypto');
    if (!process.env.AOS_MODULE) throw new Error('set AOS_MODULE to the path of Agent OS dist/fizzl-limits-solana.js');
  const AOS = await import(process.env.AOS_MODULE);
  const shaHex = (b) => createHash('sha256').update(b).digest('hex');
  const before = await umi.rpc.getAccount(policy);
  if (!before.exists || before.data.length !== 291) throw new Error('expected the v1 policy to restore afterwards');
  const v1Sha = shaHex(Buffer.from(before.data));
  console.log(`v1 policy ${policy}: 291 bytes, sha256 ${v1Sha.slice(0, 8)}…${v1Sha.slice(-4)}`);
  const v1Args = Buffer.from(before.data).subarray(130, 146); // max per payment + max per day, as signed by the owner
  const sellers = Array.from({ length: 300 }, () => publicKey(randomBytes(32)));
  sellers[5] = sellerAtas[0]; sellers[290] = sellerAtas[1];
  const root = AOS.computeFizzlLimitsSellersRoot(sellers.map(String));
  const total = [300 & 255, 300 >> 8, 0, 0];
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the v1 policy');
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(s.mint), meta(SYSTEM)], [5, ...u64(MAX_PER_PAYMENT), ...u64(100_000n), ...root, ...total], [owner])],
    `owner writes a v2 policy: 300 sellers under the Agent OS root ${root.toString('hex').slice(0, 16)}…`);
  const decode = async () => { const a = await umi.rpc.getAccount(policy); return AOS.decodeFizzlLimitsV2Policy({ data: Buffer.from(a.data), ownerProgram: String(a.owner), expectedProgram: String(PROGRAM), expectedAsset: String(s.asset), expectedAgentKey: String(agentKey.publicKey), policyAddress: String(policy) }); };
  let d = await decode();
  if (!d.ok) throw new Error(`Agent OS decoder refused our v2 policy: ${d.code} ${d.reason}`);
  console.log(`Agent OS decodes it: v${d.policy.version}, root ${d.policy.sellersRootHex === root.toString('hex') ? 'matches' : 'DIFFERS'}, ${d.policy.sellerTotal} sellers, PDA bound to the asset and agent key`);
  const proof2 = AOS.buildFizzlLimitsSellerProof(sellers.map(String), 290);
  const proof1 = AOS.buildFizzlLimitsSellerProof(sellers.map(String), 5);
  const check = (amountRaw, seller, proof) => AOS.evaluateFizzlLimitsSpend({ policy: d.policy, expectedAsset: String(s.asset), agentKey: String(agentKey.publicKey), amountRaw, sellerTokenAccount: String(seller), sellerMerkleProofHex: proof });
  const aosPay = (amount, destination, proof) => { const p = payIx(amount, destination); p.instruction.data = Uint8Array.from(AOS.encodeFizzlLimitsV2PayInstructionData(amount, proof)); return p; };
  let e = check(20_000n, sellerAtas[1], proof2);
  console.log(`Agent OS pre-check, 0.02 to seller 2 with its ${proof2.length}-step proof: ${e.allowed ? 'allowed' : `refused ${e.code}`}`);
  if (e.allowed) await send([aosPay(20_000n, sellerAtas[1], proof2)], '  paid on chain with the pay data Agent OS encoded');
  e = check(30_000n, sellerAtas[0], proof1);
  console.log(`Agent OS pre-check, 0.03 to seller 1: ${e.allowed ? 'ALLOWED (wrong)' : `refused ${e.code}`}`);
  await refused([aosPay(30_000n, sellerAtas[0], proof1)], '  the same payment on chain', 0x4c11);
  e = check(10_000n, notListed, proof2);
  console.log(`Agent OS pre-check, 0.01 to a stranger's account with seller 2's proof: ${e.allowed ? 'ALLOWED (wrong)' : `refused ${e.code}`}`);
  await refused([aosPay(10_000n, notListed, proof2)], '  the same payment on chain', 0x4c13);
  d = await decode();
  console.log(`Agent OS reads the policy again: spent today ${d.policy.spent} (0.02 = 20000)`);
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the v2 policy');
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(s.mint), meta(SYSTEM)],
    [1, ...v1Args, sellerAtas.length, ...sellerAtas.flatMap((k) => [...pkSer().serialize(k)])], [owner])], 'restore the v1 policy');
  const after = await umi.rpc.getAccount(policy);
  const v1After = shaHex(Buffer.from(after.data));
  console.log(`v1 policy restored: ${v1After === v1Sha ? 'byte for byte' : `DIFFERS (${v1After})`}`);
  process.exit(process.exitCode || 0);
}
if (mode === 'close') {
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the policy');
  await refused([payIx(10_000n, sellerAtas[0])], 'pay 0.01 after the close', 0x4c17);
  process.exit(process.exitCode || 0);
}
if (!(await exists(policy))) {
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true), meta(s.asset), meta(agentKey.publicKey), meta(s.mint), meta(SYSTEM)],
    [1, ...limitsData()], [owner])], 'owner writes the policy (0.02 a payment, 0.06 a day, 2 sellers)');
}
console.log(`program ${PROGRAM}  executive PDA ${executive} (no key exists)  policy ${policy}`);

if (mode === 'x402') {
  const require = createRequire(import.meta.url);
  const { createSolanaFacilitator } = require('../../lib/solana-facilitator.js');
  const DEVNET = `solana:${DEVNET_GENESIS}`;
  const facilitator = createSolanaFacilitator({
    privateKey: sig58(loadOrCreate('fee-payer').secretKey), rpcUrl: RPC, network: DEVNET,
    log: { log() {}, error: console.error }, extraPrograms: [PROGRAM],
  });
  // The agent's key pays Core's small execute fee itself: give it a little devnet SOL once.
  if ((await umi.rpc.getBalance(agentKey.publicKey)).basisPoints < sol(0.005).basisPoints) {
    await send([transferSol(umi, { destination: agentKey.publicKey, amount: sol(0.01) })], 'fund the agent key with 0.01 devnet SOL');
  }
  // The owner raises the day limit to 0.10 (the run above spent 0.06 today); spending so far is kept.
  const dayData = [...u64(MAX_PER_PAYMENT), ...u64(100_000n), sellerAtas.length, ...sellerAtas.flatMap((k) => [...pkSer().serialize(k)])];
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true), meta(agentKey.publicKey)], [2, ...dayData], [owner])], 'owner updates the policy: 0.10 a day');
  const requirementsFor = (amount) => ({
    scheme: 'exact', network: DEVNET, asset: s.mint, amount: String(amount), payTo: s.sellers[1], maxTimeoutSeconds: 300,
    extra: { feePayer: String(feePayer.publicKey) },
  });
  async function x402Pay(amount) {
    const requirements = requirementsFor(amount);
    const tx = await transactionBuilder()
      .add(setComputeUnitLimit(umi, { units: 120_000 }))
      .add(setComputeUnitPrice(umi, { microLamports: 1 }))
      .add(payIx(amount, sellerAtas[1], agentKey, agentKey))
      .setFeePayer(createNoopSigner(feePayer.publicKey))
      .buildAndSign(umi);
    const transaction = base64.deserialize(umi.transactions.serialize(tx))[0];
    const payload = { x402Version: 2, resource: { url: 'https://x402-doctor.fizzl.eu/devnet-test' }, accepted: requirements, payload: { transaction } };
    const verified = await facilitator.verify(payload, requirements);
    if (!verified.isValid) return { verified };
    return { verified, settled: await facilitator.settle(payload, requirements) };
  }
  const ok = await x402Pay(20_000n);
  console.log(`x402 pay 0.02 to seller 2: verify ${ok.verified.isValid}${ok.verified.invalidReason ? ` (${ok.verified.invalidReason})` : ''}, settle ${ok.settled?.success} ${ok.settled?.transaction || ok.settled?.errorReason || ''}`);
  if (!ok.settled?.success) process.exitCode = 1;
  const over = await x402Pay(30_000n);
  console.log(`x402 pay 0.03: verify ${over.verified.isValid} (${over.verified.invalidReason || 'accepted'})`);
  if (over.verified.isValid) process.exitCode = 1;
  process.exit(process.exitCode || 0);
}

await send([payIx(20_000n, sellerAtas[0])], 'pay 0.02 to seller 1, inside the limits');
await refused([payIx(30_000n, sellerAtas[0])], 'pay 0.03', 0x4c11);
await refused([payIx(10_000n, notListed)], 'pay 0.01 to a seller that is not on the list', 0x4c13);
await refused([payIx(10_000n, sellerAtas[0], strangerKey)], 'a stranger\'s key asks for 0.01', 0x4c15);
await send([payIx(20_000n, sellerAtas[1])], 'pay 0.02 to seller 2 (day 0.04)');
await send([payIx(20_000n, sellerAtas[1])], 'pay 0.02 to seller 2 (day 0.06)');
await refused([payIx(10_000n, sellerAtas[0])], 'pay 0.01 more today', 0x4c12);
