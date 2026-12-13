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
//   node limits.mjs x402     the same payment as an x402 payment settled by Fizzl's Solana facilitator (devnet, with
//                            this program allowed through SOLANA_FACILITATOR_EXTRA_PROGRAMS): the agent's hot key signs,
//                            the facilitator pays the fee and settles; a payment over the limit is refused at verify,
//                            because the chain would refuse it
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
import { findAssociatedTokenPda, mplToolbox, setComputeUnitLimit, setComputeUnitPrice, transferSol } from '@metaplex-foundation/mpl-toolbox';
import {
  delegateExecutionV1, findAgentIdentityV1Pda, findExecutionDelegateRecordV1Pda, findExecutiveProfileV1Pda,
  mplAgentIdentity, mplAgentTools, safeFetchExecutionDelegateRecordV1,
} from '@metaplex-foundation/mpl-agent-registry';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const PROGRAM = publicKey(process.env.LIMITS_PROGRAM || 'HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q');
const TOKEN = publicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const CORE = publicKey('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
const TOOLS = publicKey('TLREGni9ZEyGC3vnPZtqUh95xQ8oPqJSvNjvB7FGK8S');
const SYSTEM = publicKey('11111111111111111111111111111111');
const DIR = path.join(HERE, '.devnet-exec');
// fizzl-limits errors are 0x4c10 + n, apart from token program errors (SPL Token's InsufficientFunds is also 1).
const ERRORS = { 0x4c11: 'over the per-payment limit', 0x4c12: 'over the day limit', 0x4c13: 'seller not on the owner\'s list', 0x4c14: 'wrong token', 0x4c15: 'not the agent\'s key', 0x4c16: 'not the owner', 0x4c17: 'bad account', 0x4c18: 'bad data', 0x4c19: 'policy closed' };
const MAX_PER_PAYMENT = 20_000n; // 0.02 of the 6-decimal test token
const MAX_PER_DAY = 60_000n; // 0.06 a UTC day
const mode = process.argv[2] || 'run';
if (!['run', 'close', 'x402'].includes(mode)) throw new Error('usage: node limits.mjs [run | close | x402]');

const umi = createUmi(RPC).use(mplCore()).use(mplToolbox()).use(mplAgentIdentity()).use(mplAgentTools());
const genesis = await umi.rpc.call('getGenesisHash', []);
if (!String(genesis).startsWith(DEVNET_GENESIS)) throw new Error(`not devnet (genesis ${genesis}); refusing to run`);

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

// A payment the program must refuse: simulate it and read the program's custom error.
async function refused(items, label) {
  const b = items.reduce((t, i) => t.add(i), transactionBuilder());
  const tx = await b.buildAndSign(umi);
  const sim = await umi.rpc.call('simulateTransaction', [Buffer.from(umi.transactions.serialize(tx)).toString('base64'), { encoding: 'base64', sigVerify: true }]);
  const err = sim.value?.err;
  const code = err?.InstructionError?.[1]?.Custom;
  const why = (sim.value?.logs || []).find((l) => l.includes('fizzl-limits:'));
  if (!err) { console.error(`FAIL ${label}: the chain would have accepted it`); process.exitCode = 1; return; }
  console.log(`${label}: refused on chain (error ${code != null ? `0x${Number(code).toString(16)}` : JSON.stringify(err)}: ${ERRORS[code] || 'see logs'})${why ? ` [${why.replace(/^Program log: /, '')}]` : ''}`);
}

// payer: who pays Core's execute fee (the fee payer here; the agent's own key in an x402 payment, where the
// facilitator's fee payer must not appear in any instruction).
const payIx = (amount, destination, signer = agentKey, payer = feePayer) => ix([
  meta(policy, false, true), meta(signer.publicKey, true), meta(executive), meta(CORE), meta(s.asset, false, true),
  meta(s.assetSigner), meta(payer.publicKey, true, true), meta(SYSTEM), meta(TOKEN), meta(record),
  meta(s.signerAta, false, true), meta(s.mint), meta(destination, false, true),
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
if (mode === 'close') {
  await send([ix([meta(policy, false, true), meta(owner.publicKey, true, true)], [3], [owner])], 'owner closes the policy');
  await refused([payIx(10_000n, sellerAtas[0])], 'pay 0.01 after the close');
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
await refused([payIx(30_000n, sellerAtas[0])], 'pay 0.03');
await refused([payIx(10_000n, notListed)], 'pay 0.01 to a seller that is not on the list');
await refused([payIx(10_000n, sellerAtas[0], strangerKey)], 'a stranger\'s key asks for 0.01');
await send([payIx(20_000n, sellerAtas[1])], 'pay 0.02 to seller 2 (day 0.04)');
await send([payIx(20_000n, sellerAtas[1])], 'pay 0.02 to seller 2 (day 0.06)');
await refused([payIx(10_000n, sellerAtas[0])], 'pay 0.01 more today');
