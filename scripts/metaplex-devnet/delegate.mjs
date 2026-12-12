// Devnet test: a Metaplex agent pays through Fizzl's Solana facilitator, signed by a delegated executive instead of
// its owner, within limits the owner set.
//
// Metaplex's agent tools (mpl-agent-tools) let an owner hand an executive the right to run Core ExecuteV1 for one
// agent asset (RegisterExecutiveV1 + DelegateExecutionV1). That right has no amount or seller limit on chain, so the
// owner's limits sit in front of the executive's key (lib/executive-guard.js): the executive signs a payment only
// when the guard allows it. On chain the owner keeps two backstops: the agent wallet holds a small float, and
// RevokeExecutionV1 ends the delegation.
//
// The facilitator code is lib/solana-facilitator.js, the same that serves mainnet. The script refuses to run on any
// cluster but devnet. Keys are throwaway devnet keys in ./.devnet-exec (git-ignored) and are never printed.
//
//   node delegate.mjs                set up on the first run (owner, executive, identity, delegation), then pay
//   node delegate.mjs over-limit     a price above the per-payment limit: the guard refuses, nothing is signed
//   node delegate.mjs wrong-seller   a seller that is not on the owner's list: the guard refuses, nothing is signed
//   node delegate.mjs day-limit      pay until the day limit is reached: the last one is refused by the guard
//   node delegate.mjs stranger       a key without a delegation signs: the facilitator refuses it (simulation fails)
//   node delegate.mjs server         the same payment, built and signed by the Doctor's executive signer
//                                    (lib/executive-signer.js) under a policy the owner signed; then over the limit
//   node delegate.mjs revoke         the owner revokes the delegation: the executive's next payment is refused;
//                                    then the owner delegates again, so the other modes keep working
//
// First run: it prints the fee payer's address if it has too little devnet SOL; send it some and run again.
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
import {
  delegateExecutionV1, fetchExecutionDelegateRecordV1, revokeExecutionV1, safeFetchExecutionDelegateRecordV1, findAgentIdentityV1Pda, findExecutionDelegateRecordV1Pda,
  findExecutiveProfileV1Pda, mplAgentIdentity, mplAgentTools, registerExecutiveV1, registerIdentityV1,
} from '@metaplex-foundation/mpl-agent-registry';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createSolanaFacilitator } = require('../../lib/solana-facilitator.js');
const { createPolicy, checkPayment, recordPayment } = require('../../lib/executive-guard.js');
const { createExecutiveSigner } = require('../../lib/executive-signer.js');

const RPC = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const DIR = path.join(HERE, '.devnet-exec');
const PRICE = 20_000n; // 0.02 of a 6-decimal test token (stands in for USDC)
const MODES = ['ok', 'over-limit', 'wrong-seller', 'day-limit', 'stranger', 'server', 'revoke'];
const mode = process.argv[2] || 'ok';
if (!MODES.includes(mode)) throw new Error(`unknown mode ${mode} (${MODES.join(' | ')})`);

const umi = createUmi(RPC).use(mplCore()).use(mplToolbox()).use(mplAgentIdentity()).use(mplAgentTools());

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
const executiveKp = loadOrCreate('executive');
const sig58 = (s) => base58.deserialize(s)[0];
const send = async (b, label) => {
  const r = await b.sendAndConfirm(umi, { confirm: { commitment: 'confirmed' } });
  console.log(`${label}: ${sig58(r.signature)}`);
};

const balance = await umi.rpc.getBalance(feePayerKp.publicKey);
if (balance.basisPoints < sol(0.1).basisPoints) {
  console.log(`Fee payer ${feePayerKp.publicKey} has ${Number(balance.basisPoints) / 1e9} SOL on devnet.`);
  console.log('Send it ~0.2 devnet SOL (https://faucet.solana.com) and run again.');
  process.exit(1);
}

// Setup, once. The owner owns the agent asset and is its update authority; it registers the agent identity, and
// delegates execution to the executive. Two sellers stand in for Ichimoku Signal and x402 Doctor.
const stateFile = path.join(DIR, 'state.json');
if (!fs.existsSync(stateFile)) {
  const feePayer = createSignerFromKeypair(umi, feePayerKp);
  const owner = createSignerFromKeypair(umi, ownerKp);
  const executive = createSignerFromKeypair(umi, executiveKp);
  umi.use(keypairIdentity(feePayerKp));
  const mint = generateSigner(umi);
  const asset = generateSigner(umi);
  const sellers = [generateSigner(umi).publicKey, generateSigner(umi).publicKey];
  const stranger = generateSigner(umi).publicKey;
  await send(transferSol(umi, { destination: ownerKp.publicKey, amount: sol(0.03) })
    .add(transferSol(umi, { destination: executiveKp.publicKey, amount: sol(0.03) })), 'fund owner and executive');
  await send(createMint(umi, { mint, decimals: 6, mintAuthority: feePayer.publicKey }), 'test mint');
  await send(create(umi, { asset, name: 'Fizzl devnet agent (executive)', uri: 'https://fizzl.eu/', owner: owner.publicKey, updateAuthority: owner.publicKey }), 'core asset');
  await send(registerIdentityV1(umi, { asset: asset.publicKey, payer: owner, authority: owner, agentRegistrationUri: 'https://fizzl.eu/metaplex-agent' }), 'agent identity');
  await send(registerExecutiveV1(umi, { payer: executive, authority: executive }), 'executive profile');
  const executiveProfile = findExecutiveProfileV1Pda(umi, { authority: executive.publicKey });
  await send(delegateExecutionV1(umi, {
    executiveProfile: publicKey(executiveProfile), agentAsset: asset.publicKey,
    agentIdentity: findAgentIdentityV1Pda(umi, { asset: asset.publicKey }), payer: owner, authority: owner,
  }), 'owner delegates execution to the executive');
  const [assetSigner] = findAssetSignerPda(umi, { asset: asset.publicKey });
  await send([assetSigner, ...sellers, stranger].reduce(
    (b, o) => b.add(createAssociatedToken(umi, { mint: mint.publicKey, owner: o })), transactionBuilder()), 'token accounts');
  const [signerAta] = findAssociatedTokenPda(umi, { mint: mint.publicKey, owner: assetSigner });
  // The float: 0.20 in the agent wallet, enough for two days at the 0.10 day limit.
  await send(mintTokensTo(umi, { mint: mint.publicKey, token: signerAta, amount: 200_000n }), 'mint 0.20 to the agent wallet');
  const [delegateRecord] = findExecutionDelegateRecordV1Pda(umi, { executiveProfile: publicKey(executiveProfile), agentAsset: asset.publicKey });
  fs.writeFileSync(stateFile, JSON.stringify({
    feePayer: String(feePayerKp.publicKey), owner: String(ownerKp.publicKey), executive: String(executiveKp.publicKey),
    executiveProfile: String(publicKey(executiveProfile)), delegateRecord: String(delegateRecord), mint: String(mint.publicKey),
    asset: String(asset.publicKey), assetSigner: String(assetSigner), signerAta: String(signerAta),
    sellers: sellers.map(String), stranger: String(stranger),
  }, null, 2));
}
const s = JSON.parse(fs.readFileSync(stateFile));

// The delegation must exist on chain: the record names the executive's profile and the asset.
const record = await fetchExecutionDelegateRecordV1(umi, publicKey(s.delegateRecord));
if (String(record.agentAsset) !== s.asset || String(record.executiveProfile) !== s.executiveProfile) throw new Error('delegate record does not match');

// The owner's limits: 0.02 a payment, 0.10 a UTC day, only the two listed sellers, only the test token.
const policy = createPolicy({ asset: s.mint, maxPerPayment: 20_000, maxPerDay: 100_000, sellers: s.sellers });
const ledgerFile = path.join(DIR, 'spent.json');
const readLedger = () => (fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile)) : {});

const facilitator = createSolanaFacilitator({
  privateKey: sig58(feePayerKp.secretKey), rpcUrl: RPC, network: DEVNET, log: { log() {}, error: console.error },
});

// The payment: ComputeBudget x2, then Core ExecuteV1 around transferChecked from the agent wallet, signed by the
// executive. The delegate record goes first in the inner instruction's accounts: the AgentIdentity plugin checks it,
// and Core strips it before the CPI, so the token program sees a plain transferChecked.
async function buildPayment(requirements, signerKp, withRecord = true) {
  const signer = createSignerFromKeypair(umi, signerKp);
  const asset = await fetchAsset(umi, publicKey(s.asset));
  const [destination] = findAssociatedTokenPda(umi, { mint: publicKey(s.mint), owner: publicKey(requirements.payTo) });
  const [ix] = transferTokensChecked(umi, {
    source: publicKey(s.signerAta), mint: publicKey(s.mint), destination,
    authority: createNoopSigner(publicKey(s.assetSigner)), amount: BigInt(requirements.amount), decimals: 6,
  }).getInstructions();
  const inner = withRecord
    ? { ...ix, keys: [{ pubkey: publicKey(s.delegateRecord), isSigner: false, isWritable: false }, ...ix.keys] }
    : ix;
  const tx = await transactionBuilder()
    .add(setComputeUnitLimit(umi, { units: 80_000 }))
    .add(setComputeUnitPrice(umi, { microLamports: 1 }))
    .add(execute(umi, { asset, instructions: [inner], payer: signer, authority: signer }))
    .setFeePayer(createNoopSigner(publicKey(s.feePayer)))
    .buildAndSign(umi);
  return base64.deserialize(umi.transactions.serialize(tx))[0];
}

const requirementsFor = (payTo, amount) => ({
  scheme: 'exact', network: DEVNET, asset: s.mint, amount: String(amount), payTo, maxTimeoutSeconds: 300, extra: { feePayer: s.feePayer },
});

// One payment by the executive: guard first, then sign, then the facilitator verifies and settles.
async function pay(requirements) {
  const decision = checkPayment(policy, requirements, readLedger());
  if (!decision.ok) return { refusedBy: 'guard', reason: decision.reason };
  const transaction = await buildPayment(requirements, executiveKp);
  // Count the payment as soon as it is signed: from here on it can land whatever the facilitator answers (a
  // timeout or a 429 can hide a payment that went through), so the day limit never undercounts.
  fs.writeFileSync(ledgerFile, JSON.stringify(recordPayment(readLedger(), decision.day, decision.amount), null, 2), { mode: 0o600 });
  const payload = { x402Version: 2, resource: { url: 'https://x402-doctor.fizzl.eu/devnet-test' }, accepted: requirements, payload: { transaction } };
  const verified = await facilitator.verify(payload, requirements);
  if (!verified.isValid) return { refusedBy: 'facilitator', reason: verified.invalidReason, verified };
  return { settled: await facilitator.settle(payload, requirements) };
}

const expectRefusal = (result, by) => {
  console.log(`${mode}: ${JSON.stringify(result, (k, v) => (typeof v === 'bigint' ? String(v) : v))}`);
  if (result.refusedBy !== by) { console.error(`FAIL: expected a refusal by the ${by}`); process.exit(1); }
  console.log(`refused by the ${by}, as it should be`);
  process.exit(0);
};

if (mode === 'server') {
  // The owner signs the policy (as a wallet's signMessage would); the Doctor's signer gets it through env, exactly as
  // it would on the server, with an in-memory day ledger (devnet only; mainnet needs Redis).
  const policyText = JSON.stringify({ version: 1, expires: new Date(Date.now() + 7 * 86400_000).toISOString(), network: DEVNET, asset: s.asset, owner: s.owner, mint: s.mint, decimals: 6, maxPerPayment: '20000', maxPerDay: '100000', sellers: s.sellers });
  const env = {
    EXECUTIVE_ROUTE: 'on', EXECUTIVE_KEY: sig58(executiveKp.secretKey), EXECUTIVE_API_TOKEN: sig58(umi.eddsa.generateKeypair().secretKey),
    EXECUTIVE_POLICY: policyText, EXECUTIVE_POLICY_SIG: sig58(umi.eddsa.sign(new TextEncoder().encode(policyText), ownerKp)), EXECUTIVE_RPC_URL: RPC,
  };
  const signer = createExecutiveSigner({ env, log: { log() {}, warn: console.error, error: console.error } });
  if (!(await signer.ready)) { console.error(`FAIL: signer off: ${(await signer.status()).reason}`); process.exit(1); }
  const st = await signer.status();
  if (st.delegateRecord !== s.delegateRecord || st.agentWallet !== s.assetSigner) { console.error('FAIL: the signer derived other accounts than the setup'); process.exit(1); }
  const requirements = requirementsFor(s.sellers[1], PRICE);
  const signed = await signer.sign(requirements);
  if (!signed.ok) { console.error(`FAIL: ${JSON.stringify(signed)}`); process.exit(1); }
  const payload = { ...signed.payment, resource: { url: 'https://x402-doctor.fizzl.eu/devnet-test' } };
  const verified = await facilitator.verify(payload, requirements);
  console.log(`server: verify ${JSON.stringify(verified)}`);
  if (!verified.isValid) process.exit(1);
  const settled = await facilitator.settle(payload, requirements);
  console.log(`server: settle ${JSON.stringify(settled)}`);
  if (settled.success) console.log(`https://explorer.solana.com/tx/${settled.transaction}?cluster=devnet`);
  const over = await signer.sign(requirementsFor(s.sellers[0], PRICE + 10_000n));
  console.log(`server over the limit: ${JSON.stringify(over)}`);
  process.exit(settled.success && over.reason === 'over_payment_limit' ? 0 : 1);
}

if (mode === 'revoke') {
  umi.use(keypairIdentity(feePayerKp)); // pays the network fees
  const owner = createSignerFromKeypair(umi, ownerKp);
  await send(revokeExecutionV1(umi, { executionDelegateRecord: publicKey(s.delegateRecord), agentAsset: publicKey(s.asset), destination: owner.publicKey, payer: owner, authority: owner }), 'owner revokes the delegation');
  if (await safeFetchExecutionDelegateRecordV1(umi, publicKey(s.delegateRecord))) { console.error('FAIL: the delegate record still exists'); process.exit(1); }
  // The executive tries anyway (the guard would allow it): Core refuses it in the facilitator's simulation.
  const requirements = requirementsFor(s.sellers[0], PRICE);
  const transaction = await buildPayment(requirements, executiveKp);
  const verified = await facilitator.verify({ x402Version: 2, resource: { url: 'https://x402-doctor.fizzl.eu/devnet-test' }, accepted: requirements, payload: { transaction } }, requirements);
  console.log(`revoke: executive pays after the revoke: ${JSON.stringify({ isValid: verified.isValid, invalidReason: verified.invalidReason })}`);
  // Delegate again so the other modes keep working.
  await send(delegateExecutionV1(umi, {
    executiveProfile: publicKey(s.executiveProfile), agentAsset: publicKey(s.asset),
    agentIdentity: findAgentIdentityV1Pda(umi, { asset: publicKey(s.asset) }), payer: owner, authority: owner,
  }), 'owner delegates again');
  if (verified.isValid) { console.error('FAIL: a revoked executive could still pay'); process.exit(1); }
  console.log('refused after the revoke, as it should be');
  process.exit(0);
}

if (mode === 'over-limit') expectRefusal(await pay(requirementsFor(s.sellers[0], PRICE + 10_000n)), 'guard');
if (mode === 'wrong-seller') expectRefusal(await pay(requirementsFor(s.stranger, PRICE)), 'guard');

if (mode === 'stranger') {
  // A key with no delegation signs ExecuteV1 for the agent: Core's AgentIdentity check rejects it in simulation.
  const strangerKp = umi.eddsa.generateKeypair();
  const requirements = requirementsFor(s.sellers[0], PRICE);
  const transaction = await buildPayment(requirements, strangerKp, false);
  const payload = { x402Version: 2, resource: { url: 'https://x402-doctor.fizzl.eu/devnet-test' }, accepted: requirements, payload: { transaction } };
  const verified = await facilitator.verify(payload, requirements);
  expectRefusal({ refusedBy: verified.isValid ? null : 'facilitator', reason: verified.invalidReason }, 'facilitator');
}

if (mode === 'day-limit') {
  for (let i = 1; i <= 6; i++) {
    if (i > 1) await new Promise((done) => setTimeout(done, 3000)); // the public devnet RPC rate-limits
    const r = await pay(requirementsFor(s.sellers[i % 2], PRICE));
    if (r.refusedBy) {
      console.log(`payment ${i}: refused by the ${r.refusedBy} (${r.reason})`);
      if (r.refusedBy !== 'guard' || r.reason !== 'over_day_limit') process.exit(1);
      console.log('day limit reached, as it should be');
      process.exit(0);
    }
    console.log(`payment ${i}: settled ${r.settled.success ? r.settled.transaction : JSON.stringify(r.settled)}`);
    if (!r.settled.success && r.settled.errorReason !== 'settlement_pending') process.exit(1); // pending still counts
  }
  console.error('FAIL: the day limit never stopped a payment');
  process.exit(1);
}

// ok
const r = await pay(requirementsFor(s.sellers[0], PRICE));
console.log(`ok: ${JSON.stringify(r)}`);
if (r.settled?.success) console.log(`https://explorer.solana.com/tx/${r.settled.transaction}?cluster=devnet`);
process.exit(r.settled?.success ? 0 : 1);
