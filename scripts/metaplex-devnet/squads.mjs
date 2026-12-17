// The few Squads v4 instructions the devnet multisig rehearsal needs (multisig.mjs), written by hand from the Squads
// v4 IDL instead of pulling in @sqds/multisig (whose dependency tree brought four high-severity advisories through
// bigint-buffer). Only @solana/web3.js, which the Metaplex packages already bring.
//
// Every encoder here is checked byte for byte against @sqds/multisig 2.1.4's own instruction builders: the fixture
// squads-fixture.json was written by squads-fixture.mjs while the SDK was still installed, and squads.test.mjs
// compares against it.
import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, TransactionInstruction, TransactionMessage } from '@solana/web3.js';

export const SQUADS = new PublicKey('SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf');
export const PERMISSIONS_ALL = 7; // initiate | vote | execute

// Anchor: the first 8 bytes of sha256("global:<snake_case name>") and sha256("account:<Name>").
const disc = (s) => createHash('sha256').update(s).digest().subarray(0, 8);
const ixDisc = (name) => disc(`global:${name}`);
const ACCOUNT_DISC = { Multisig: disc('account:Multisig'), ProgramConfig: disc('account:ProgramConfig') };

const u8 = (n) => Buffer.from([n]);
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const optKey = (k) => (k ? Buffer.concat([u8(1), new PublicKey(k).toBuffer()]) : u8(0));
const optStr = (s) => (s == null ? u8(0) : Buffer.concat([u8(1), u32(Buffer.byteLength(s)), Buffer.from(s)]));
const bytes = (b) => Buffer.concat([u32(b.length), Buffer.from(b)]);
const meta = (pubkey, isWritable, isSigner) => ({ pubkey: new PublicKey(pubkey), isWritable, isSigner });

// PDAs (squads-multisig-program seeds).
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, SQUADS);
const PREFIX = Buffer.from('multisig');
export const programConfigPda = () => pda([PREFIX, Buffer.from('program_config')]);
export const multisigPda = (createKey) => pda([PREFIX, Buffer.from('multisig'), new PublicKey(createKey).toBuffer()]);
export const vaultPda = (multisig, index = 0) => pda([PREFIX, new PublicKey(multisig).toBuffer(), Buffer.from('vault'), u8(index)]);
export const transactionPda = (multisig, index) => pda([PREFIX, new PublicKey(multisig).toBuffer(), Buffer.from('transaction'), u64(index)]);
export const proposalPda = (multisig, index) => pda([PREFIX, new PublicKey(multisig).toBuffer(), Buffer.from('transaction'), u64(index), Buffer.from('proposal')]);

// multisig_create_v2(args: MultisigCreateArgsV2 { config_authority: Option<Pubkey>, threshold: u16,
// members: Vec<Member { key, permissions: { mask: u8 } }>, time_lock: u32, rent_collector: Option<Pubkey>, memo: Option<String> })
export function multisigCreateV2({ treasury, multisig, createKey, creator, configAuthority = null, threshold, members, timeLock, rentCollector = null, memo = null }) {
  const data = Buffer.concat([
    ixDisc('multisig_create_v2'), optKey(configAuthority), u16(threshold),
    u32(members.length), ...members.map((m) => Buffer.concat([new PublicKey(m.key).toBuffer(), u8(m.permissions ?? PERMISSIONS_ALL)])),
    u32(timeLock), optKey(rentCollector), optStr(memo),
  ]);
  return new TransactionInstruction({
    programId: SQUADS,
    data,
    keys: [
      meta(programConfigPda()[0], false, false), meta(treasury, true, false), meta(multisig, true, false),
      meta(createKey, false, true), meta(creator, true, true), meta(SystemProgram.programId, false, false),
    ],
  });
}

// The vault transaction message in Squads' compact form: u8 counts, u8-length key and instruction lists, u16-length
// instruction data, u8-length lookup lists. Compiled the way a v0 message is, with the vault as payer.
export function vaultTransactionMessageBytes({ vault, instructions }) {
  const m = new TransactionMessage({ payerKey: new PublicKey(vault), recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message();
  const h = m.header;
  const keys = m.staticAccountKeys;
  return Buffer.concat([
    u8(h.numRequiredSignatures),
    u8(h.numRequiredSignatures - h.numReadonlySignedAccounts),
    u8(keys.length - h.numRequiredSignatures - h.numReadonlyUnsignedAccounts),
    u8(keys.length), ...keys.map((k) => k.toBuffer()),
    u8(m.compiledInstructions.length),
    ...m.compiledInstructions.map((ix) => Buffer.concat([u8(ix.programIdIndex), u8(ix.accountKeyIndexes.length), Buffer.from(ix.accountKeyIndexes), u16(ix.data.length), Buffer.from(ix.data)])),
    u8(m.addressTableLookups.length),
    ...m.addressTableLookups.map((l) => Buffer.concat([l.accountKey.toBuffer(), u8(l.writableIndexes.length), Buffer.from(l.writableIndexes), u8(l.readonlyIndexes.length), Buffer.from(l.readonlyIndexes)])),
  ]);
}

// vault_transaction_create(args: { vault_index: u8, ephemeral_signers: u8, transaction_message: bytes, memo: Option<String> })
export function vaultTransactionCreate({ multisig, transactionIndex, creator, rentPayer, vaultIndex = 0, instructions, memo = null }) {
  const [vault] = vaultPda(multisig, vaultIndex);
  const data = Buffer.concat([ixDisc('vault_transaction_create'), u8(vaultIndex), u8(0), bytes(vaultTransactionMessageBytes({ vault, instructions })), optStr(memo)]);
  return new TransactionInstruction({
    programId: SQUADS,
    data,
    keys: [
      meta(multisig, true, false), meta(transactionPda(multisig, transactionIndex)[0], true, false),
      meta(creator, false, true), meta(rentPayer, true, true), meta(SystemProgram.programId, false, false),
    ],
  });
}

// proposal_create(args: { transaction_index: u64, draft: bool })
export function proposalCreate({ multisig, transactionIndex, creator, rentPayer, draft = false }) {
  return new TransactionInstruction({
    programId: SQUADS,
    data: Buffer.concat([ixDisc('proposal_create'), u64(transactionIndex), u8(draft ? 1 : 0)]),
    keys: [
      meta(multisig, false, false), meta(proposalPda(multisig, transactionIndex)[0], true, false),
      meta(creator, false, true), meta(rentPayer, true, true), meta(SystemProgram.programId, false, false),
    ],
  });
}

// proposal_approve(args: { memo: Option<String> })
export function proposalApprove({ multisig, transactionIndex, member, memo = null }) {
  return new TransactionInstruction({
    programId: SQUADS,
    data: Buffer.concat([ixDisc('proposal_approve'), optStr(memo)]),
    keys: [meta(multisig, false, false), meta(member, true, true), meta(proposalPda(multisig, transactionIndex)[0], true, false)],
  });
}

// vault_transaction_execute: the four accounts, then every static key of the stored message with its writability
// (the vault never as a signer: the program signs for it). No lookup tables in our messages.
export function vaultTransactionExecute({ multisig, transactionIndex, member, vaultIndex = 0, instructions }) {
  const [vault] = vaultPda(multisig, vaultIndex);
  const m = new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message();
  const h = m.header;
  const n = m.staticAccountKeys.length;
  const writable = (i) => (i < h.numRequiredSignatures ? i < h.numRequiredSignatures - h.numReadonlySignedAccounts : i - h.numRequiredSignatures < n - h.numRequiredSignatures - h.numReadonlyUnsignedAccounts);
  return new TransactionInstruction({
    programId: SQUADS,
    data: ixDisc('vault_transaction_execute'),
    keys: [
      meta(multisig, false, false), meta(proposalPda(multisig, transactionIndex)[0], true, false),
      meta(transactionPda(multisig, transactionIndex)[0], false, false), meta(member, false, true),
      ...m.staticAccountKeys.map((k, i) => meta(k, writable(i), i < h.numRequiredSignatures && !k.equals(vault))),
    ],
  });
}

// Accounts: the fields we read. Multisig: create_key, config_authority, threshold u16, time_lock u32,
// transaction_index u64, stale_transaction_index u64, rent_collector Option<Pubkey>, bump u8, members Vec<Member>.
export function decodeMultisig(data) {
  const b = Buffer.from(data);
  if (!b.subarray(0, 8).equals(ACCOUNT_DISC.Multisig)) throw new Error('not a Squads v4 Multisig account');
  let o = 8;
  const key = () => { const k = new PublicKey(b.subarray(o, o + 32)); o += 32; return k; };
  const createKey = key();
  const configAuthority = key();
  const threshold = b.readUInt16LE(o); o += 2;
  const timeLock = b.readUInt32LE(o); o += 4;
  const transactionIndex = b.readBigUInt64LE(o); o += 8;
  const staleTransactionIndex = b.readBigUInt64LE(o); o += 8;
  const rentCollector = b[o++] ? key() : null;
  const bump = b[o++];
  const count = b.readUInt32LE(o); o += 4;
  const members = Array.from({ length: count }, () => { const k = key(); const mask = b[o++]; return { key: k, permissions: mask }; });
  return { createKey, configAuthority: configAuthority.equals(PublicKey.default) ? null : configAuthority, threshold, timeLock, transactionIndex, staleTransactionIndex, rentCollector, bump, members };
}

// ProgramConfig: authority, multisig_creation_fee u64, treasury.
export function decodeProgramConfig(data) {
  const b = Buffer.from(data);
  if (!b.subarray(0, 8).equals(ACCOUNT_DISC.ProgramConfig)) throw new Error('not the Squads v4 ProgramConfig account');
  return { authority: new PublicKey(b.subarray(8, 40)), multisigCreationFee: b.readBigUInt64LE(40), treasury: new PublicKey(b.subarray(48, 80)) };
}
