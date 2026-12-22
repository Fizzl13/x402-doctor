// "Rob my agent" (public/rob.html, lib/rob-agent.js): makes the demo agent on Solana DEVNET, once.
//
// A Metaplex Core agent with a vault of 10,000 test dollars, whose owner made the fizzl-limits program its executive:
// 1.00 a payment, 5.00 a UTC day, only sellers on Fizzl's live list. The key that may ask for payments (agent_key) is
// PUBLISHED ON PURPOSE in lib/rob-agent.json: the page dares anybody to take the money with it.
//
// The test dollar has a fixed supply: all of it goes into the vault and the mint's authority is removed. So the money
// that left can be counted by anybody: supply - vault - approved seller = stolen.
//
//   node rob-setup.mjs        makes what is not there yet, writes lib/rob-agent.json
//
// Keys as in limits.mjs (DEVNET_KEYS_DIR): fee-payer, and rob-owner for the agent's owner. The approved seller is an
// address whose key nobody kept. After it, add that seller's token account to lib/seller-list-extra.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createSignerFromKeypair, generateSigner, keypairIdentity, publicKey, sol, transactionBuilder } from '@metaplex-foundation/umi';
import { base58, publicKey as pkSer, string } from '@metaplex-foundation/umi/serializers';
import { create, findAssetSignerPda, mplCore } from '@metaplex-foundation/mpl-core';
import { AuthorityType, createAssociatedToken, createMint, findAssociatedTokenPda, mintTokensTo, mplToolbox, setAuthority, transferSol } from '@metaplex-foundation/mpl-toolbox';
import { delegateExecutionV1, findAgentIdentityV1Pda, findExecutionDelegateRecordV1Pda, findExecutiveProfileV1Pda, mplAgentIdentity, mplAgentTools, registerIdentityV1 } from '@metaplex-foundation/mpl-agent-registry';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.env.DEVNET_KEYS_DIR || path.join(HERE, '.devnet-exec');
const OUT = path.join(HERE, '../../lib/rob-agent.json');
const PROGRAM = publicKey('3pBgMkEnMMeH7qj3nJbM6uzWyR3sDQwJDoMieLxXGU3D'); // fizzl-limits with live lists
const LIST = publicKey('CYVBHKk4FKWuZQHAxqCVPKPNB5YpYNq1xRwnkccwtync'); // Fizzl's list
const SYSTEM = publicKey('11111111111111111111111111111111');
const SUPPLY = 10_000_000_000n, PER_PAYMENT = 1_000_000n, PER_DAY = 5_000_000n, MAX_AGE = 2n * 86_400n; // 6 decimals

const umi = createUmi(process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com', 'confirmed').use(mplCore()).use(mplToolbox()).use(mplAgentIdentity()).use(mplAgentTools());
if (!String(await umi.rpc.call('getGenesisHash', [])).startsWith('EtWTRABZaYq6iMfeYKouRu166VU2xqa1')) throw new Error('not devnet; refusing to run');

const signer = (name) => {
  const f = path.join(DIR, `${name}.json`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify([...generateSigner(umi).secretKey]), { mode: 0o600 });
  return createSignerFromKeypair(umi, umi.eddsa.createKeypairFromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(f)))));
};
const feePayer = signer('fee-payer'), owner = signer('rob-owner');
umi.use(keypairIdentity(feePayer));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return [...b]; };
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey: publicKey(pubkey), isSigner, isWritable });
const send = async (b, label) => console.log(`${label}: ${base58.deserialize((await b.sendAndConfirm(umi, { confirm: { commitment: 'confirmed' } })).signature)[0]}`);
const exists = async (a) => (await umi.rpc.getAccount(publicKey(a))).exists;

// Public addresses of the run so far, so a run that stopped half way goes on where it was.
const doneFile = path.join(DIR, 'rob-state.json');
const st = fs.existsSync(doneFile) ? JSON.parse(fs.readFileSync(doneFile)) : { seller: String(generateSigner(umi).publicKey) };
const keep = () => fs.writeFileSync(doneFile, JSON.stringify(st, null, 2));
const agent = signer('rob-agent');

if ((await umi.rpc.getBalance(owner.publicKey)).basisPoints < sol(0.02).basisPoints) await send(transferSol(umi, { destination: owner.publicKey, amount: sol(0.05) }), 'devnet SOL for the owner');
if (!st.asset) {
  const asset = generateSigner(umi);
  await send(create(umi, { asset, name: 'Rob me (Fizzl devnet agent)', uri: 'https://x402-doctor.fizzl.eu/rob', owner: owner.publicKey, updateAuthority: owner.publicKey }), 'the agent (Core asset)');
  st.asset = String(asset.publicKey); keep();
}
const asset = publicKey(st.asset), [vaultOwner] = findAssetSignerPda(umi, { asset });
if (!st.identity) {
  await send(registerIdentityV1(umi, { asset, payer: owner, authority: owner, agentRegistrationUri: 'https://x402-doctor.fizzl.eu/rob' }), 'its Metaplex identity');
  st.identity = true; keep();
}
if (!st.mint) {
  const mint = generateSigner(umi);
  const vault = findAssociatedTokenPda(umi, { mint: mint.publicKey, owner: vaultOwner })[0];
  await send(createMint(umi, { mint, decimals: 6, mintAuthority: feePayer.publicKey, freezeAuthority: null })
    .add(createAssociatedToken(umi, { mint: mint.publicKey, owner: vaultOwner }))
    .add(createAssociatedToken(umi, { mint: mint.publicKey, owner: publicKey(st.seller) }))
    .add(mintTokensTo(umi, { mint: mint.publicKey, token: vault, amount: SUPPLY }))
    .add(setAuthority(umi, { owned: mint.publicKey, owner: feePayer, authorityType: AuthorityType.MintTokens, newAuthority: null })), 'test dollar: 10,000 in the vault, no more can be made');
  st.mint = String(mint.publicKey); keep();
}
const mint = publicKey(st.mint);
const ata = (o) => String(findAssociatedTokenPda(umi, { mint, owner: publicKey(o) })[0]);
const pda = (...seeds) => umi.eddsa.findPda(PROGRAM, seeds)[0];
const executive = pda(string({ size: 'variable' }).serialize('executive'));
const policy = pda(string({ size: 'variable' }).serialize('policy'), pkSer().serialize(asset));
const [profile] = findExecutiveProfileV1Pda(umi, { authority: executive });
const [record] = findExecutionDelegateRecordV1Pda(umi, { executiveProfile: profile, agentAsset: asset });
if (!(await exists(record))) await send(delegateExecutionV1(umi, { executiveProfile: profile, agentAsset: asset, agentIdentity: findAgentIdentityV1Pda(umi, { asset }), payer: feePayer, authority: owner }), 'the owner makes the program its executive');
if (!(await exists(policy))) {
  await send(transactionBuilder().add({ instruction: { programId: PROGRAM, data: Uint8Array.from([10, ...u64(PER_PAYMENT), ...u64(PER_DAY), ...u64(MAX_AGE)]),
    keys: [meta(policy, false, true), meta(owner.publicKey, true, true), meta(asset), meta(agent.publicKey), meta(mint), meta(SYSTEM), meta(LIST)] }, signers: [owner], bytesCreatedOnChain: 0 }), 'the policy: 1.00 a payment, 5.00 a day, sellers on the live list');
}
// A list the thief controls, for "bring your own list". Any key can make one; this one names the agent's key itself.
const thiefList = pda(string({ size: 'variable' }).serialize('list'), pkSer().serialize(feePayer.publicKey), Uint8Array.from([66]));
if (!(await exists(thiefList))) {
  await send(transactionBuilder().add({ instruction: { programId: PROGRAM, data: Uint8Array.from([7, 66, ...new Uint8Array(32).fill(7), 1, 0, 0, 0]),
    keys: [meta(thiefList, false, true), meta(feePayer.publicKey, true, true), meta(agent.publicKey), meta(SYSTEM)] }, signers: [feePayer], bytesCreatedOnChain: 0 }), 'a list of the thief\'s own');
}
fs.writeFileSync(OUT, `${JSON.stringify({
  why: 'PUBLISHED ON PURPOSE. A Solana DEVNET demo ("Rob my agent"): agent_secret is the agent\'s hot key, and the page dares anybody to steal the test money with it. It never held anything of value; never send anything to it.',
  cluster: 'devnet', program: String(PROGRAM), list: String(LIST), policy: String(policy), executive: String(executive), record: String(record),
  asset: String(asset), owner: String(owner.publicKey), vault_owner: String(vaultOwner), vault: ata(vaultOwner), mint: String(mint), supply: Number(SUPPLY),
  seller: st.seller, seller_account: ata(st.seller), thief_list: String(thiefList), per_payment: Number(PER_PAYMENT), per_day: Number(PER_DAY),
  agent_key: String(agent.publicKey), agent_secret: base58.deserialize(agent.secretKey)[0],
}, null, 2)}\n`);
console.log(`written ${path.relative(process.cwd(), OUT)}; approved seller's token account ${ata(st.seller)}`);
