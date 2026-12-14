// Devnet rehearsal of the fizzl-limits mainnet plan: the program's upgrade key goes to a Squads v4 multisig with a
// time lock, so no single key can replace the program (and with it the owners' limits), and every upgrade is visible
// on chain for the length of the time lock before it can run.
//
//   node multisig.mjs create     a 2-of-3 Squads multisig (three throwaway devnet member keys, no config authority,
//                                10-minute time lock); then the program's upgrade authority moves to its vault
//   node multisig.mjs upgrade    upgrade the program through the multisig with the local build
//                                (programs/fizzl-limits/target/deploy/fizzl_limits.so): buffer handed to the vault,
//                                proposal, two approvals, execute refused inside the time lock, executed after it
//   node multisig.mjs show       the multisig, its vault and the program's upgrade authority
//
// The multisig address is saved in .devnet-exec/state.json (multisig, multisigVault). Devnet only; keys stay in the
// git-ignored .devnet-exec folder and are never printed. On mainnet the members are Frits's own keys (hardware
// wallets), with a longer time lock; see programs/fizzl-limits/README.md.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction,
  TransactionMessage, sendAndConfirmTransaction,
} from '@solana/web3.js';
import * as multisig from '@sqds/multisig';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, '.devnet-exec');
const RPC = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const PROGRAM = new PublicKey(process.env.LIMITS_PROGRAM || 'HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q');
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const SO = process.env.LIMITS_SO || path.resolve(HERE, '../../programs/fizzl-limits/target/deploy/fizzl_limits.so');
const TIME_LOCK = 600; // seconds
const mode = process.argv[2] || 'show';
if (!['create', 'upgrade', 'show'].includes(mode)) throw new Error('usage: node multisig.mjs [create | upgrade | show]');

const connection = new Connection(RPC, 'confirmed');
if (!(await connection.getGenesisHash()).startsWith(DEVNET_GENESIS)) throw new Error('not devnet; refusing to run');

const keyFile = (name) => path.join(DIR, `${name}.json`);
function loadOrCreate(name) {
  if (!fs.existsSync(keyFile(name))) fs.writeFileSync(keyFile(name), JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyFile(name)))));
}
const stateFile = path.join(DIR, 'state.json');
const state = JSON.parse(fs.readFileSync(stateFile));
const feePayer = loadOrCreate('fee-payer');
const members = [1, 2, 3].map((i) => loadOrCreate(`ms-member-${i}`));
const [programData] = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

async function upgradeAuthority() {
  const info = await connection.getAccountInfo(programData);
  return info.data[12] === 1 ? new PublicKey(info.data.subarray(13, 45)) : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (mode === 'show' || (mode !== 'create' && !state.multisig)) {
  if (!state.multisig) { console.log(`no multisig yet; upgrade authority ${await upgradeAuthority()}`); process.exit(0); }
}
if (mode === 'show') {
  const ms = await multisig.accounts.Multisig.fromAccountAddress(connection, new PublicKey(state.multisig));
  console.log(`multisig ${state.multisig}: ${ms.threshold} of ${ms.members.length}, time lock ${ms.timeLock} s, config authority ${ms.configAuthority}`);
  console.log(`vault ${state.multisigVault}; program ${PROGRAM} upgrade authority ${await upgradeAuthority()}`);
  process.exit(0);
}

if (mode === 'create') {
  if (state.multisig) throw new Error(`a multisig exists already: ${state.multisig}`);
  const current = await upgradeAuthority();
  if (!current?.equals(feePayer.publicKey)) throw new Error(`upgrade authority is ${current}, not our devnet deploy key`);
  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const [vault] = multisig.getVaultPda({ multisigPda, index: 0 });
  const [programConfigPda] = multisig.getProgramConfigPda({});
  const programConfig = await multisig.accounts.ProgramConfig.fromAccountAddress(connection, programConfigPda);
  const { Permissions } = multisig.types;
  const sig = await multisig.rpc.multisigCreateV2({
    connection, createKey, creator: feePayer, multisigPda, configAuthority: null, timeLock: TIME_LOCK, threshold: 2,
    members: members.map((m) => ({ key: m.publicKey, permissions: Permissions.all() })), rentCollector: null,
    treasury: programConfig.treasury, sendOptions: { skipPreflight: false },
  });
  await connection.confirmTransaction(sig, 'confirmed');
  console.log(`multisig ${multisigPda} (2 of 3, time lock ${TIME_LOCK} s, no config authority): ${sig}`);
  Object.assign(state, { multisig: String(multisigPda), multisigVault: String(vault) });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  // BPF upgradeable loader SetAuthority (4): [programdata (w), current authority (s), new authority].
  const setAuthority = new TransactionInstruction({
    programId: LOADER, data: u32(4),
    keys: [{ pubkey: programData, isSigner: false, isWritable: true }, { pubkey: feePayer.publicKey, isSigner: true, isWritable: false }, { pubkey: vault, isSigner: false, isWritable: false }],
  });
  const sig2 = await sendAndConfirmTransaction(connection, new Transaction().add(setAuthority), [feePayer]);
  console.log(`upgrade authority of ${PROGRAM} -> vault ${vault}: ${sig2}`);
  console.log(`now: ${await upgradeAuthority()}`);
  process.exit(0);
}

// upgrade: the local build through the multisig.
const multisigPda = new PublicKey(state.multisig);
const vault = new PublicKey(state.multisigVault);
if (!(await upgradeAuthority())?.equals(vault)) throw new Error('the program\'s upgrade authority is not the multisig vault');
const confirm = async (p, label) => { const s = await p; await connection.confirmTransaction(s, 'confirmed'); console.log(`${label}: ${s}`); return s; };
// Members pay the rent of what they open (proposal accounts): give each a little devnet SOL once.
for (const [i, m] of members.entries()) {
  if ((await connection.getBalance(m.publicKey)) < 5_000_000) {
    await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: feePayer.publicKey, toPubkey: m.publicKey, lamports: 10_000_000 })), [feePayer]);
    console.log(`member ${i + 1} funded with 0.01 devnet SOL`);
  }
}
const exists = async (address) => (await connection.getAccountInfo(address)) !== null;
// A run that stopped half-way picks up its own proposal (state.pendingUpgrade) instead of writing a new buffer.
let transactionIndex;
if (state.pendingUpgrade && await exists(multisig.getTransactionPda({ multisigPda, index: BigInt(state.pendingUpgrade.index) })[0])) {
  transactionIndex = BigInt(state.pendingUpgrade.index);
  console.log(`resuming proposal #${transactionIndex} (buffer ${state.pendingUpgrade.buffer})`);
} else {
  if (!fs.existsSync(SO)) throw new Error(`no build at ${SO} (cargo-build-sbf first)`);
  const solana = (...args) => execFileSync('solana', [...args, '-u', RPC, '-k', keyFile('fee-payer'), '--output', 'json'], { encoding: 'utf8' });
  const buffer = JSON.parse(solana('program', 'write-buffer', SO, '--use-rpc', '--max-sign-attempts', '60', '--with-compute-unit-price', '1000')).buffer;
  solana('program', 'set-buffer-authority', buffer, '--new-buffer-authority', String(vault));
  console.log(`buffer ${buffer}, authority handed to the vault`);
  // Upgrade (3): [programdata (w), program (w), buffer (w), spill (w), rent, clock, authority (s)]; spill = fee payer.
  const upgradeIx = new TransactionInstruction({
    programId: LOADER, data: u32(3),
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true }, { pubkey: PROGRAM, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(buffer), isSigner: false, isWritable: true }, { pubkey: feePayer.publicKey, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: true, isWritable: false },
    ],
  });
  const ms = await multisig.accounts.Multisig.fromAccountAddress(connection, multisigPda);
  transactionIndex = BigInt(Number(ms.transactionIndex) + 1);
  const { blockhash } = await connection.getLatestBlockhash();
  const message = new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: [upgradeIx] });
  await confirm(multisig.rpc.vaultTransactionCreate({ connection, feePayer, multisigPda, transactionIndex, creator: members[0].publicKey, rentPayer: feePayer.publicKey, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: message, memo: 'upgrade fizzl-limits', signers: [members[0]] }), `proposal #${transactionIndex}: upgrade fizzl-limits from buffer`);
  state.pendingUpgrade = { index: String(transactionIndex), buffer };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}
if (!(await exists(multisig.getProposalPda({ multisigPda, transactionIndex })[0]))) {
  await confirm(multisig.rpc.proposalCreate({ connection, feePayer, multisigPda, transactionIndex, creator: members[0] }), 'proposal opened');
}
await confirm(multisig.rpc.proposalApprove({ connection, feePayer, multisigPda, transactionIndex, member: members[0] }), 'member 1 approves');
await confirm(multisig.rpc.proposalApprove({ connection, feePayer, multisigPda, transactionIndex, member: members[1] }), 'member 2 approves (2 of 2 needed)');
const approvedAt = Date.now();
try {
  await multisig.rpc.vaultTransactionExecute({ connection, feePayer, multisigPda, transactionIndex, member: members[0].publicKey, signers: [members[0]] });
  console.error('FAIL: executed inside the time lock'); process.exitCode = 1;
} catch (e) {
  console.log(`execute right away: refused (${String(e.message || e).match(/TimeLockNotReleased|time ?lock/i)?.[0] || String(e.message || e).slice(0, 80)})`);
}
const wait = TIME_LOCK * 1000 - (Date.now() - approvedAt) + 15_000;
console.log(`waiting ${Math.round(wait / 1000)} s for the time lock…`);
await sleep(wait);
await confirm(multisig.rpc.vaultTransactionExecute({ connection, feePayer, multisigPda, transactionIndex, member: members[0].publicKey, signers: [members[0]] }), 'executed after the time lock: program upgraded');
delete state.pendingUpgrade;
fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
console.log(`upgrade authority still ${await upgradeAuthority()}`);
process.exit(process.exitCode || 0);
