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
//
// Uses the agent asset, owner, mint and sellers of delegate.mjs (.devnet-exec/state.json). Devnet only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createSignerFromKeypair, generateSigner, keypairIdentity, publicKey, transactionBuilder } from '@metaplex-foundation/umi';
import { base58, string, publicKey as pkSer } from '@metaplex-foundation/umi/serializers';
import { mplCore } from '@metaplex-foundation/mpl-core';
import { findAssociatedTokenPda, mplToolbox } from '@metaplex-foundation/mpl-toolbox';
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
const ERRORS = { 1: 'over the per-payment limit', 2: 'over the day limit', 3: 'seller not on the owner\'s list', 4: 'wrong token', 5: 'not the agent\'s key', 6: 'not the owner', 7: 'bad account', 8: 'bad data', 9: 'policy closed' };
const MAX_PER_PAYMENT = 20_000n; // 0.02 of the 6-decimal test token
const MAX_PER_DAY = 60_000n; // 0.06 a UTC day
const mode = process.argv[2] || 'run';
if (!['run', 'close'].includes(mode)) throw new Error('usage: node limits.mjs [run | close]');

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
  console.log(`${label}: refused on chain (error ${code ?? JSON.stringify(err)}: ${ERRORS[code] || 'see logs'})${why ? ` [${why.replace(/^Program log: /, '')}]` : ''}`);
}

const payIx = (amount, destination, signer = agentKey) => ix([
  meta(policy, false, true), meta(signer.publicKey, true), meta(executive), meta(CORE), meta(s.asset, false, true),
  meta(s.assetSigner), meta(feePayer.publicKey, true, true), meta(SYSTEM), meta(TOKEN), meta(record),
  meta(s.signerAta, false, true), meta(s.mint), meta(destination, false, true),
], [4, ...u64(amount)], [signer, feePayer]);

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

await send([payIx(20_000n, sellerAtas[0])], 'pay 0.02 to seller 1, inside the limits');
await refused([payIx(30_000n, sellerAtas[0])], 'pay 0.03');
await refused([payIx(10_000n, notListed)], 'pay 0.01 to a seller that is not on the list');
await refused([payIx(10_000n, sellerAtas[0], strangerKey)], 'a stranger\'s key asks for 0.01');
await send([payIx(20_000n, sellerAtas[1])], 'pay 0.02 to seller 2 (day 0.04)');
await send([payIx(20_000n, sellerAtas[1])], 'pay 0.02 to seller 2 (day 0.06)');
await refused([payIx(10_000n, sellerAtas[0])], 'pay 0.01 more today');
