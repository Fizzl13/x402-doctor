// One-off, run while @sqds/multisig was still installed (14 Dec 2026): writes squads-fixture.json with the SDK's own
// instructions for fixed inputs, so squads.test.mjs can check the hand-written encoders in squads.mjs without the SDK.
// The execute case uses the real devnet proposal #1 of the fizzl-limits multisig (read only).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction, TransactionMessage } from '@solana/web3.js';
import * as multisig from '@sqds/multisig';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const key = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) % 256)).publicKey;
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const ix = (i) => ({ programId: i.programId.toBase58(), keys: i.keys.map((k) => [k.pubkey.toBase58(), k.isWritable, k.isSigner]), data: Buffer.from(i.data).toString('hex') });
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

const createKey = key(1);
const creator = key(2);
const members = [key(3), key(4), key(5)];
const treasury = key(6);
const [ms] = multisig.getMultisigPda({ createKey });
const [vault] = multisig.getVaultPda({ multisigPda: ms, index: 0 });
const program = key(7);
const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
const buffer = key(8);
const upgrade = new TransactionInstruction({
  programId: LOADER, data: u32(3),
  keys: [
    { pubkey: programData, isSigner: false, isWritable: true }, { pubkey: program, isSigner: false, isWritable: true },
    { pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: creator, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: vault, isSigner: true, isWritable: false },
  ],
});
const message = new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions: [upgrade] });

const out = {
  inputs: { createKey: createKey.toBase58(), creator: creator.toBase58(), members: members.map(String), treasury: treasury.toBase58(), multisig: ms.toBase58(), vault: vault.toBase58(), program: program.toBase58(), buffer: buffer.toBase58() },
  pdas: {
    programConfig: multisig.getProgramConfigPda({})[0].toBase58(),
    transaction5: multisig.getTransactionPda({ multisigPda: ms, index: 5n })[0].toBase58(),
    proposal5: multisig.getProposalPda({ multisigPda: ms, transactionIndex: 5n })[0].toBase58(),
  },
  multisigCreateV2: ix(multisig.instructions.multisigCreateV2({
    treasury, createKey, creator, multisigPda: ms, configAuthority: null, threshold: 2, timeLock: 600, rentCollector: null,
    members: members.map((k) => ({ key: k, permissions: multisig.types.Permissions.all() })),
  })),
  vaultTransactionCreate: ix(multisig.instructions.vaultTransactionCreate({
    multisigPda: ms, transactionIndex: 5n, creator: members[0], rentPayer: creator, vaultIndex: 0, ephemeralSigners: 0,
    transactionMessage: message, memo: 'upgrade fizzl-limits',
  })),
  proposalCreate: ix(multisig.instructions.proposalCreate({ multisigPda: ms, transactionIndex: 5n, creator: members[0], rentPayer: creator })),
  proposalApprove: ix(multisig.instructions.proposalApprove({ multisigPda: ms, transactionIndex: 5n, member: members[1] })),
};

// Execute and account decoding: the real devnet multisig and its executed proposal #1.
const state = JSON.parse(fs.readFileSync(path.join(HERE, '.devnet-exec/state.json')));
const connection = new Connection(process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com', 'confirmed');
const realMs = new PublicKey(state.multisig);
const vt = await multisig.accounts.VaultTransaction.fromAccountAddress(connection, multisig.getTransactionPda({ multisigPda: realMs, index: 1n })[0]);
const member = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(HERE, '.devnet-exec/ms-member-1.json'))))).publicKey;
const exec = await multisig.instructions.vaultTransactionExecute({ connection, multisigPda: realMs, transactionIndex: 1n, member });
const msInfo = await connection.getAccountInfo(realMs);
const [pcPda] = multisig.getProgramConfigPda({});
const pcInfo = await connection.getAccountInfo(pcPda);
const pc = await multisig.accounts.ProgramConfig.fromAccountAddress(connection, pcPda);
const msAcc = await multisig.accounts.Multisig.fromAccountAddress(connection, realMs);
out.devnet = {
  multisig: realMs.toBase58(), vault: state.multisigVault, member: member.toBase58(),
  messageKeys: vt.message.accountKeys.map(String),
  execute: ix(exec.instruction),
  multisigAccount: msInfo.data.toString('base64'),
  multisigDecoded: { threshold: msAcc.threshold, timeLock: msAcc.timeLock, transactionIndex: String(msAcc.transactionIndex), members: msAcc.members.map((m) => [String(m.key), m.permissions.mask]), configAuthority: String(msAcc.configAuthority) },
  programConfigAccount: pcInfo.data.toString('base64'),
  treasury: String(pc.treasury),
};
fs.writeFileSync(path.join(HERE, 'squads-fixture.json'), JSON.stringify(out, null, 1) + '\n');
console.log('wrote squads-fixture.json');
