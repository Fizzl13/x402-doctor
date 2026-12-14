// Runs the built fizzl-limits program (`npm test` in this folder; named .spec so the repo's own `node --test` skips it) (../target/deploy/fizzl_limits.so, from `cargo-build-sbf`) in LiteSVM: no
// network, no Core program. Every check that comes before the Core CPI is covered here, plus init, update and close;
// a payment that passes them all is shown to reach the Core CPI. The full payment through Core runs on devnet
// (scripts/metaplex-devnet/limits.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiteSVM } from 'litesvm';
import {
  address, appendTransactionMessageInstructions, createTransactionMessage, generateKeyPairSigner, getAddressEncoder,
  getProgramDerivedAddress, lamports, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, AccountRole,
} from '@solana/kit';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SO = path.join(HERE, '..', 'target', 'deploy', 'fizzl_limits.so');
const PROGRAM = address('HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q');
const CORE = address('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
const TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const SYSTEM = address('11111111111111111111111111111111');
const enc = getAddressEncoder();
const POLICY_LEN = 291;
// The program's error codes (0x4c10 + n), apart from any token program error.
const E = { payment: 0x4c11, day: 0x4c12, seller: 0x4c13, mint: 0x4c14, agent: 0x4c15, owner: 0x4c16, account: 0x4c17, data: 0x4c18 };
const DAY = 86_400n;

const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return [...b]; };
const limitsData = (perPayment, perDay, sellers) => [...u64(perPayment), ...u64(perDay), sellers.length, ...sellers.flatMap((s) => [...enc.encode(s)])];
const ro = (a) => ({ address: a, role: AccountRole.READONLY });
const w = (a) => ({ address: a, role: AccountRole.WRITABLE });
const s = (signer) => ({ address: signer.address, role: AccountRole.READONLY_SIGNER, signer });
const ws = (signer) => ({ address: signer.address, role: AccountRole.WRITABLE_SIGNER, signer });

async function world() {
  const svm = new LiteSVM();
  svm.addProgramFromFile(PROGRAM, SO);
  const payer = await generateKeyPairSigner();
  const owner = await generateKeyPairSigner();
  const agent = await generateKeyPairSigner();
  const stranger = await generateKeyPairSigner();
  for (const k of [payer, owner, agent, stranger]) svm.airdrop(k.address, lamports(1_000_000_000n));
  const asset = (await generateKeyPairSigner()).address;
  const mint = (await generateKeyPairSigner()).address;
  const sellers = [(await generateKeyPairSigner()).address, (await generateKeyPairSigner()).address];
  const notListed = (await generateKeyPairSigner()).address;
  const [assetSigner, record, source] = await Promise.all([1, 2, 3].map(async () => (await generateKeyPairSigner()).address));
  // A Core asset account as Core writes it: Key::AssetV1 (1), then the owner.
  const assetData = new Uint8Array(200); assetData[0] = 1; assetData.set(enc.encode(owner.address), 1);
  svm.setAccount({ address: asset, programAddress: CORE, lamports: lamports(10_000_000n), data: assetData, executable: false, space: 200n });
  // A token mint (82 bytes, decimals at 44 = 6).
  const mintData = new Uint8Array(82); mintData[44] = 6; mintData[45] = 1;
  svm.setAccount({ address: mint, programAddress: TOKEN, lamports: lamports(10_000_000n), data: mintData, executable: false, space: 82n });
  const [policy] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ['policy', enc.encode(asset)] });
  const [executive] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ['executive'] });
  const send = async (accounts, data, feePayer = payer) => {
    const ix = { programAddress: PROGRAM, accounts, data: Uint8Array.from(data) };
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1_000_000n }, m),
      (m) => appendTransactionMessageInstructions([ix], m),
    );
    const tx = await signTransactionMessageWithSigners(msg);
    const r = svm.sendTransaction(tx);
    svm.expireBlockhash(); // a fresh blockhash for the next transaction, so identical ones are not duplicates
    const failed = typeof r.err === 'function';
    const code = failed ? r.err()?.err?.()?.code : undefined;
    const logs = (failed ? r.meta() : r).logs();
    return { ok: !failed, code, logs, text: failed ? r.toString() : '' };
  };
  const init = (signer = owner, perPayment = 20_000, perDay = 60_000, list = sellers, agentKey = agent.address) =>
    send([w(policy), ws(signer), ro(asset), ro(agentKey), ro(mint), ro(SYSTEM)], [1, ...limitsData(perPayment, perDay, list)]);
  const pay = (amount, destination, signer = agent, opts = {}) => send([
    w(policy), s(signer), ro(opts.executive || executive), ro(opts.core || CORE), w(asset), ro(assetSigner),
    ws(payer), ro(SYSTEM), ro(opts.token || TOKEN), ro(record), w(source), ro(opts.mint || mint), w(destination),
  ], opts.proof ? [4, ...u64(amount), opts.proof.length, ...opts.proof.flatMap((x) => [...x])] : [4, ...u64(amount)]);
  const policyAccount = () => svm.getAccount(policy);
  return { svm, payer, owner, agent, stranger, asset, mint, sellers, notListed, policy, executive, send, init, pay, policyAccount };
}

test('init_policy: only the asset owner; writes the policy; a second init is refused', async () => {
  const t = await world();
  assert.equal((await t.init(t.stranger)).code, E.owner, 'a stranger cannot write the policy');
  const r = await t.init();
  assert.ok(r.ok, r.text);
  const acc = t.policyAccount();
  assert.equal(acc.exists, true);
  assert.equal(acc.programAddress, PROGRAM);
  assert.equal(acc.data.length, POLICY_LEN);
  assert.equal(acc.data[0], 1);
  assert.equal((await t.init()).code, E.account, 'exists: use update_policy');
});

test('init_policy works when someone pre-funded the policy address (the old DoS)', async () => {
  const t = await world();
  t.svm.airdrop(t.policy, lamports(1_000n)); // a plain system account now sits at the PDA
  const r = await t.init();
  assert.ok(r.ok, r.text);
  const acc = t.policyAccount();
  assert.equal(acc.programAddress, PROGRAM);
  assert.equal(acc.data.length, POLICY_LEN);
  assert.ok(acc.lamports >= t.svm.minimumBalanceForRentExemption(BigInt(POLICY_LEN)), 'topped up to rent');
});

test('bad limits are refused (no sellers, day below payment, zero)', async () => {
  const t = await world();
  assert.equal((await t.init(t.owner, 20_000, 60_000, [])).code, E.data);
  assert.equal((await t.init(t.owner, 20_000, 10_000)).code, E.data);
  assert.equal((await t.init(t.owner, 0, 10_000)).code, E.data);
});

test('pay: every refusal comes before anything is signed', async () => {
  const t = await world();
  assert.ok((await t.init()).ok);
  assert.equal((await t.pay(30_000, t.sellers[0])).code, E.payment, 'over the per-payment limit');
  assert.equal((await t.pay(0, t.sellers[0])).code, E.payment, 'zero');
  assert.equal((await t.pay(10_000, t.notListed)).code, E.seller, 'seller not on the list');
  assert.equal((await t.pay(10_000, t.sellers[0], t.stranger)).code, E.agent, "a stranger's key");
  const otherMint = (await generateKeyPairSigner()).address;
  const md = new Uint8Array(82); md[44] = 6;
  t.svm.setAccount({ address: otherMint, programAddress: TOKEN, lamports: lamports(10_000_000n), data: md, executable: false, space: 82n });
  assert.equal((await t.pay(10_000, t.sellers[0], t.agent, { mint: otherMint })).code, E.mint, 'another token');
  const fakeExec = (await generateKeyPairSigner()).address;
  assert.equal((await t.pay(10_000, t.sellers[0], t.agent, { executive: fakeExec })).code, E.account, 'not the executive PDA');
  const fakeCore = (await generateKeyPairSigner()).address;
  assert.equal((await t.pay(10_000, t.sellers[0], t.agent, { core: fakeCore })).code, E.account, 'not the Core program');
});

test('pay: a payment inside the policy passes every check and reaches the Core CPI', async () => {
  const t = await world();
  assert.ok((await t.init()).ok);
  const r = await t.pay(20_000, t.sellers[0]);
  // Core is not loaded here, so the CPI itself fails; the program's own checks all passed.
  assert.equal(r.ok, false);
  assert.equal(r.code, undefined, `no fizzl-limits error expected, got ${r.code}: ${r.text}`);
  assert.ok(!r.logs.some((l) => l.includes('fizzl-limits:')), r.logs.join('\n'));
});

test('day limit counts per UTC day and resets the next day', async () => {
  const t = await world();
  assert.ok((await t.init(t.owner, 20_000, 60_000)).ok);
  // Write "spent 0.05 today" straight into the policy (a successful pay needs Core).
  const clock = t.svm.getClock();
  const today = clock.unixTimestamp / DAY;
  const acc = t.policyAccount();
  const d = new Uint8Array(acc.data);
  new DataView(d.buffer).setBigInt64(146, today, true);
  new DataView(d.buffer).setBigUint64(154, 50_000n, true);
  t.svm.setAccount({ ...acc, address: t.policy, data: d });
  assert.equal((await t.pay(20_000, t.sellers[0])).code, E.day, '0.05 + 0.02 > 0.06');
  const ok = await t.pay(10_000, t.sellers[0]);
  assert.equal(ok.code, undefined, '0.05 + 0.01 = 0.06 is allowed');
  clock.unixTimestamp += DAY;
  t.svm.setClock(clock);
  assert.equal((await t.pay(20_000, t.sellers[0])).code, undefined, 'a new day starts from zero');
});

test('update_policy: only the owner; close_policy: only the owner, then every pay is refused', async () => {
  const t = await world();
  assert.ok((await t.init()).ok);
  const update = (signer, perPayment) => t.send([w(t.policy), s(signer), ro(t.agent.address)], [2, ...limitsData(perPayment, 100_000, t.sellers)]);
  assert.equal((await update(t.stranger, 50_000)).code, E.owner);
  assert.ok((await update(t.owner, 50_000)).ok);
  assert.equal((await t.pay(30_000, t.sellers[0])).code, undefined, '0.03 is inside the new limit');
  assert.equal((await t.send([w(t.policy), ws(t.stranger)], [3])).code, E.owner, 'a stranger cannot close it');
  const before = t.svm.getBalance(t.owner.address);
  assert.ok((await t.send([w(t.policy), ws(t.owner)], [3])).ok);
  assert.ok(t.svm.getBalance(t.owner.address) > before, 'rent back to the owner');
  assert.equal((await t.pay(10_000, t.sellers[0])).code, E.account, 'no policy any more');
});

test('register refuses a wrong agent-tools program', async () => {
  const t = await world();
  const fake = (await generateKeyPairSigner()).address;
  const profile = (await generateKeyPairSigner()).address;
  assert.equal((await t.send([ro(t.executive), w(profile), ws(t.payer), ro(fake), ro(SYSTEM)], [0])).code, E.account);
});

// Policy v2: a Merkle root of seller token accounts (any number) instead of a list of four.
import { createHash } from 'node:crypto';
const sha = (...parts) => createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
const leaf = (a) => sha([0], enc.encode(a));
const node = (a, b) => (Buffer.compare(a, b) <= 0 ? sha([1], a, b) : sha([1], b, a));
const up = (l) => Array.from({ length: Math.ceil(l.length / 2) }, (_, i) => (l[2 * i + 1] ? node(l[2 * i], l[2 * i + 1]) : l[2 * i]));
const rootOf = (keys) => { let l = keys.map(leaf); while (l.length > 1) l = up(l); return l[0]; };
const proofOf = (keys, index) => { let l = keys.map(leaf); let i = index; const p = []; while (l.length > 1) { if ((i ^ 1) < l.length) p.push(l[i ^ 1]); l = up(l); i >>= 1; } return p; };
const v2Data = (perPayment, perDay, root, total) => { const t = new Uint8Array(4); new DataView(t.buffer).setUint32(0, total, true); return [...u64(perPayment), ...u64(perDay), ...root, ...t]; };

async function worldV2(count = 300) {
  const t = await world();
  const many = await Promise.all(Array.from({ length: count }, async () => (await generateKeyPairSigner()).address));
  many[3] = t.sellers[0];
  many[250] = t.sellers[1];
  const initV2 = (signer = t.owner, perPayment = 20_000, perDay = 60_000, root = rootOf(many), total = many.length) =>
    t.send([w(t.policy), ws(signer), ro(t.asset), ro(t.agent.address), ro(t.mint), ro(SYSTEM)], [5, ...v2Data(perPayment, perDay, root, total)]);
  return { ...t, many, initV2 };
}

test('v2: the owner writes a 198-byte version-2 policy; a v1 update can\'t touch it', async () => {
  const t = await worldV2();
  assert.equal((await t.initV2(t.stranger)).code, E.owner);
  assert.equal((await t.initV2(t.owner, 20_000, 60_000, new Uint8Array(32), 300)).code, E.data, 'empty root');
  assert.equal((await t.initV2(t.owner, 20_000, 60_000, rootOf(t.many), 0)).code, E.data, 'no sellers');
  const r = await t.initV2();
  assert.ok(r.ok, r.text);
  const acct = t.policyAccount();
  assert.equal(acct.data.length, 198);
  assert.equal(acct.data[0], 2);
  assert.deepEqual([...acct.data.slice(162, 194)], [...rootOf(t.many)]);
  assert.equal(new DataView(acct.data.buffer, acct.data.byteOffset).getUint32(194, true), 300);
  const v1Update = await t.send([w(t.policy), s(t.owner), ro(t.agent.address)], [2, ...limitsData(20_000, 60_000, t.sellers)]);
  assert.equal(v1Update.code, E.account, 'update_policy (v1) refuses a v2 account');
  const v2Update = await t.send([w(t.policy), s(t.owner), ro(t.agent.address)], [6, ...v2Data(10_000, 50_000, rootOf(t.many), 300)]);
  assert.ok(v2Update.ok, v2Update.text);
  const closed = await t.send([w(t.policy), ws(t.owner)], [3]);
  assert.ok(closed.ok, 'close works for v2 too');
  assert.equal(t.policyAccount()?.data?.length ?? 0, 0);
});

test('v2 pay: a listed seller with its proof reaches the Core CPI; a borrowed or missing proof, or over the limit, is refused first', async () => {
  const t = await worldV2();
  assert.ok((await t.initV2()).ok);
  const payProof = (amount, destination, proof, signer = t.agent) => t.pay(amount, destination, signer, { proof });
  const good = await payProof(10_000, t.sellers[1], proofOf(t.many, 250));
  assert.ok(!good.ok, 'no Core program in LiteSVM');
  // Core is not loaded here, so the CPI itself fails (ExecuteV1 is in the inner instructions); every check passed.
  assert.equal(good.code, undefined, `no fizzl-limits error expected, got ${good.code}: ${good.text}`);
  assert.ok(!good.logs.some((l) => l.includes('fizzl-limits:')), good.logs.join('\n'));
  assert.equal((await payProof(10_000, t.notListed, proofOf(t.many, 250))).code, E.seller, 'another seller\'s proof');
  assert.equal((await payProof(10_000, t.sellers[0], proofOf(t.many, 250))).code, E.seller, 'a proof for the wrong position');
  assert.equal((await payProof(30_000, t.sellers[0], proofOf(t.many, 3))).code, E.payment);
  assert.equal((await t.pay(10_000, t.sellers[0])).code, E.data, 'v1-style pay data (no proof) on a v2 policy');
  assert.equal((await payProof(10_000, t.sellers[0], Array(17).fill(new Uint8Array(32)))).code, E.data, 'a proof longer than 16');
});
