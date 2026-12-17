// Checks the hand-written Squads v4 encoders (squads.mjs) byte for byte against what @sqds/multisig 2.1.4 produced for
// the same inputs (squads-fixture.json, written by squads-fixture.mjs while the SDK was installed). Offline.
//   npm test   (in this folder; not part of the repo's root test run, which has no @solana/web3.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction } from '@solana/web3.js';
import * as sq from './squads.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const F = JSON.parse(fs.readFileSync(path.join(HERE, 'squads-fixture.json')));
const I = F.inputs;
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const ix = (i) => ({ programId: i.programId.toBase58(), keys: i.keys.map((k) => [k.pubkey.toBase58(), k.isWritable, k.isSigner]), data: Buffer.from(i.data).toString('hex') });
const upgradeIx = ({ program, buffer, spill, vault }) => {
  const [programData] = PublicKey.findProgramAddressSync([new PublicKey(program).toBuffer()], LOADER);
  return new TransactionInstruction({
    programId: LOADER, data: u32(3),
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true }, { pubkey: new PublicKey(program), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(buffer), isSigner: false, isWritable: true }, { pubkey: new PublicKey(spill), isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(vault), isSigner: true, isWritable: false },
    ],
  });
};

test('PDAs match the SDK', () => {
  assert.equal(sq.multisigPda(I.createKey)[0].toBase58(), I.multisig);
  assert.equal(sq.vaultPda(I.multisig, 0)[0].toBase58(), I.vault);
  assert.equal(sq.programConfigPda()[0].toBase58(), F.pdas.programConfig);
  assert.equal(sq.transactionPda(I.multisig, 5n)[0].toBase58(), F.pdas.transaction5);
  assert.equal(sq.proposalPda(I.multisig, 5n)[0].toBase58(), F.pdas.proposal5);
});

test('multisig_create_v2 matches the SDK', () => {
  const mine = sq.multisigCreateV2({ treasury: I.treasury, multisig: I.multisig, createKey: I.createKey, creator: I.creator, threshold: 2, timeLock: 600, members: I.members.map((key) => ({ key })) });
  assert.deepEqual(ix(mine), F.multisigCreateV2);
});

test('vault_transaction_create (with the compact message) matches the SDK', () => {
  const mine = sq.vaultTransactionCreate({ multisig: I.multisig, transactionIndex: 5n, creator: I.members[0], rentPayer: I.creator, instructions: [upgradeIx({ program: I.program, buffer: I.buffer, spill: I.creator, vault: I.vault })], memo: 'upgrade fizzl-limits' });
  assert.deepEqual(ix(mine), F.vaultTransactionCreate);
});

test('proposal_create and proposal_approve match the SDK', () => {
  assert.deepEqual(ix(sq.proposalCreate({ multisig: I.multisig, transactionIndex: 5n, creator: I.members[0], rentPayer: I.creator })), F.proposalCreate);
  assert.deepEqual(ix(sq.proposalApprove({ multisig: I.multisig, transactionIndex: 5n, member: I.members[1] })), F.proposalApprove);
});

test('vault_transaction_execute matches the SDK on the real devnet proposal #1', () => {
  const d = F.devnet;
  // The executed proposal #1 upgraded fizzl-limits from a buffer; rebuild that instruction from its stored keys.
  const program = 'HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q';
  const [programData] = PublicKey.findProgramAddressSync([new PublicKey(program).toBuffer()], LOADER);
  const known = new Set([d.vault, programData.toBase58(), program, SYSVAR_RENT_PUBKEY.toBase58(), SYSVAR_CLOCK_PUBKEY.toBase58(), LOADER.toBase58()]);
  const [buffer, spill] = d.messageKeys.filter((k) => !known.has(k));
  const candidates = [[buffer, spill], [spill, buffer]].map(([b, s]) => ix(sq.vaultTransactionExecute({ multisig: d.multisig, transactionIndex: 1n, member: d.member, instructions: [upgradeIx({ program, buffer: b, spill: s, vault: d.vault })] })));
  assert.ok(candidates.some((c) => JSON.stringify(c) === JSON.stringify(d.execute)), 'same accounts, order, writability and signers as the SDK');
});

test('account decoders read the real devnet multisig and program config', () => {
  const m = sq.decodeMultisig(Buffer.from(F.devnet.multisigAccount, 'base64'));
  assert.equal(m.threshold, F.devnet.multisigDecoded.threshold);
  assert.equal(m.timeLock, F.devnet.multisigDecoded.timeLock);
  assert.equal(String(m.transactionIndex), F.devnet.multisigDecoded.transactionIndex);
  assert.deepEqual(m.members.map((x) => [x.key.toBase58(), x.permissions]), F.devnet.multisigDecoded.members);
  assert.equal(m.configAuthority, null, 'no config authority (the SDK shows the default key)');
  assert.equal(sq.decodeProgramConfig(Buffer.from(F.devnet.programConfigAccount, 'base64')).treasury.toBase58(), F.devnet.treasury);
  assert.throws(() => sq.decodeMultisig(Buffer.from(F.devnet.programConfigAccount, 'base64')), /not a Squads v4 Multisig/);
});
