// Devnet test: a Metaplex Core agent pays an x402 price from its own wallet (the asset signer PDA), through
// Fizzl's Solana facilitator (lib/solana-facilitator.js), the same code that serves mainnet.
//
// The agent's owner signs Core ExecuteV1 around one transferChecked; the facilitator is the fee payer and signs last.
// The script runs the real facilitator code against devnet: verify, then settle. It refuses to run on any other
// cluster. Keys are throwaway devnet keys in ./.devnet (git-ignored) and are never printed.
//
//   node pay.mjs            set up on the first run (owner, test mint, Core asset, token accounts), then pay
//   node pay.mjs short      pay 1 unit less than the price: must be refused
//   node pay.mjs thief      pay another recipient: must be refused
//
// First run: it prints the fee payer's address; send it devnet SOL (faucet.solana.com) and run again.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createNoopSigner, createSignerFromKeypair, generateSigner, keypairIdentity, publicKey, sol, transactionBuilder } from '@metaplex-foundation/umi';
import { base58, base64 } from '@metaplex-foundation/umi/serializers';
import { create, execute, fetchAsset, findAssetSignerPda, mplCore } from '@metaplex-foundation/mpl-core';
import {
  createAssociatedToken, createMint, findAssociatedTokenPda, mintTokensTo, mplToolbox,
  setComputeUnitLimit, setComputeUnitPrice, transferSol, transferTokensChecked,
} from '@metaplex-foundation/mpl-toolbox';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createSolanaFacilitator } = require('../../lib/solana-facilitator.js');

const RPC = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const DIR = path.join(HERE, '.devnet');
const PRICE = 20_000n; // 0.02 of a 6-decimal test token
const mode = process.argv[2] || 'good';
if (!['good', 'short', 'thief'].includes(mode)) throw new Error(`unknown mode ${mode} (good | short | thief)`);

const umi = createUmi(RPC).use(mplCore()).use(mplToolbox());

// Devnet only: check the cluster's genesis hash before touching anything.
const genesis = await umi.rpc.call('getGenesisHash', []);
if (!String(genesis).startsWith(DEVNET.slice('solana:'.length))) throw new Error(`not devnet (genesis ${genesis}); refusing to run`);

fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const keyFile = (name) => path.join(DIR, `${name}.json`);
function loadOrCreate(name) {
  if (!fs.existsSync(keyFile(name))) fs.writeFileSync(keyFile(name), JSON.stringify([...generateSigner(umi).secretKey]), { mode: 0o600 });
  return umi.eddsa.createKeypairFromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(keyFile(name)))));
}
const feePayerKp = loadOrCreate('fee-payer');
const ownerKp = loadOrCreate('owner');
const sig58 = (s) => base58.deserialize(s)[0];
const send = async (b, label) => {
  const r = await b.sendAndConfirm(umi, { confirm: { commitment: 'confirmed' } });
  console.log(`${label}: ${sig58(r.signature)}`);
};

const balance = await umi.rpc.getBalance(feePayerKp.publicKey);
if (balance.basisPoints < sol(0.05).basisPoints) {
  console.log(`Fee payer ${feePayerKp.publicKey} has ${Number(balance.basisPoints) / 1e9} SOL on devnet.`);
  console.log('Send it ~0.1 devnet SOL (https://faucet.solana.com) and run again.');
  process.exit(1);
}

// Setup, once: fund the owner, a test mint, a Core asset owned by the owner, tokens in the agent wallet, payTo's account.
const stateFile = path.join(DIR, 'state.json');
if (!fs.existsSync(stateFile)) {
  umi.use(keypairIdentity(feePayerKp));
  const mint = generateSigner(umi);
  const asset = generateSigner(umi);
  const payTo = generateSigner(umi).publicKey;
  await send(transferSol(umi, { destination: ownerKp.publicKey, amount: sol(0.02) }), 'fund owner');
  await send(createMint(umi, { mint, decimals: 6, mintAuthority: umi.identity.publicKey }), 'test mint');
  await send(create(umi, { asset, name: 'Fizzl devnet agent', uri: 'https://fizzl.eu/', owner: ownerKp.publicKey }), 'core asset');
  const [assetSigner] = findAssetSignerPda(umi, { asset: asset.publicKey });
  await send(createAssociatedToken(umi, { mint: mint.publicKey, owner: assetSigner })
    .add(createAssociatedToken(umi, { mint: mint.publicKey, owner: payTo })), 'token accounts');
  const [signerAta] = findAssociatedTokenPda(umi, { mint: mint.publicKey, owner: assetSigner });
  await send(mintTokensTo(umi, { mint: mint.publicKey, token: signerAta, amount: 1_000_000n }), 'mint 1.0 to the agent wallet');
  fs.writeFileSync(stateFile, JSON.stringify({
    feePayer: String(feePayerKp.publicKey), owner: String(ownerKp.publicKey), payTo: String(payTo), mint: String(mint.publicKey),
    asset: String(asset.publicKey), assetSigner: String(assetSigner), signerAta: String(signerAta),
  }, null, 2));
}
const s = JSON.parse(fs.readFileSync(stateFile));

// The payment: ComputeBudget x2, then Core ExecuteV1 around transferChecked from the agent wallet. Only the owner signs.
const owner = createSignerFromKeypair(umi, ownerKp);
const asset = await fetchAsset(umi, publicKey(s.asset));
const recipient = mode === 'thief' ? generateSigner(umi).publicKey : publicKey(s.payTo);
const [destination] = findAssociatedTokenPda(umi, { mint: publicKey(s.mint), owner: recipient });
const inner = transferTokensChecked(umi, {
  source: publicKey(s.signerAta), mint: publicKey(s.mint), destination,
  authority: createNoopSigner(publicKey(s.assetSigner)), amount: mode === 'short' ? PRICE - 1n : PRICE, decimals: 6,
});
const tx = await transactionBuilder()
  .add(setComputeUnitLimit(umi, { units: 60_000 }))
  .add(setComputeUnitPrice(umi, { microLamports: 1 }))
  .add(execute(umi, { asset, instructions: inner, payer: owner, authority: owner }))
  .setFeePayer(createNoopSigner(publicKey(s.feePayer)))
  .buildAndSign(umi);
const transaction = base64.deserialize(umi.transactions.serialize(tx))[0];

// Fizzl's facilitator code, pointed at devnet, with the fee payer key.
const facilitator = createSolanaFacilitator({
  privateKey: sig58(feePayerKp.secretKey), rpcUrl: RPC, network: DEVNET, log: { log() {}, error: console.error },
});
const requirements = { scheme: 'exact', network: DEVNET, asset: s.mint, amount: String(PRICE), payTo: s.payTo, maxTimeoutSeconds: 300, extra: { feePayer: s.feePayer } };
const payload = { x402Version: 2, resource: { url: 'https://x402-doctor.fizzl.eu/devnet-test' }, accepted: requirements, payload: { transaction } };

const verified = await facilitator.verify(payload, requirements);
console.log(`${mode}: verify ${JSON.stringify(verified)}`);
if (mode !== 'good') {
  if (verified.isValid) { console.error('FAIL: this payment should have been refused'); process.exit(1); }
  console.log('refused, as it should be');
  process.exit(0);
}
if (!verified.isValid) process.exit(1);
const settled = await facilitator.settle(payload, requirements);
console.log(`settle ${JSON.stringify(settled)}`);
if (settled.success) console.log(`https://explorer.solana.com/tx/${settled.transaction}?cluster=devnet`);
process.exit(settled.success ? 0 : 1);
